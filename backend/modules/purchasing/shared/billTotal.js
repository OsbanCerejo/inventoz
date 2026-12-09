"use strict";

// Release 5.2 (decisions TT-1 to TT-8, docs/purchasing/build/RELEASE-5.2.md): the bill's total typed on an invoice,
// compared with what its items add up to (items + shipping + miscellaneous).
//
// The state of one invoice:
//   none          no typed total (entered before Release 5.2, or in the Invoice Tracker): its items are its total
//   matches       the items add up to the bill
//   items_to_add  not received and checked yet, the items come to less: "Items still to add: $X" (no alert, TT-2)
//   items_over    not received and checked yet, the items come to more (no alert)
//   to_check      received and checked, and they still differ: the alert (TT-2), until someone fixes it or checks it
//   checked       the same difference was marked "Checked" with a reason (TT-5). A check is for the exact pair of
//                 amounts it was made on: if either changes, the alert opens again.
// "Received and checked": shipment received and the item check Verified or Missing items (the answers that end it).
// The alert never blocks anything (TT-1): it only shows on screen (TT-7).

const RECEIVED_ITEM_CHECKS = ["verified", "missing_items"];

/** SQL: invoice alias `i` is received and its items are checked. */
const receivedSql = (i) => `(${i}.shipmentStatus = 'received' AND ${i}.itemCheckStatus IN ('verified', 'missing_items'))`;

/** SQL: what invoice alias `i`'s items add up to, plus shipping and miscellaneous (a DECIMAL, exact). */
const itemsSql = (i) =>
  `(${i}.shippingAmount + ${i}.miscellaneousAmount + COALESCE((SELECT SUM(tbi.unitPrice * tbi.quantity) FROM invoiceTrackerInvoiceItems tbi WHERE tbi.invoiceId = ${i}.id), 0))`;

/** SQL condition: invoice alias `i` has an open totals alert (live, received and checked, differs, not checked). */
const toCheckSql = (i) =>
  `EXISTS (SELECT 1 FROM invoiceBillTotals tbb
            WHERE tbb.invoiceId = ${i}.id AND ${i}.isArchived = 0 AND ${receivedSql(i)} AND tbb.billTotal <> ${itemsSql(i)}
              AND NOT EXISTS (SELECT 1 FROM invoiceTotalChecks tbc
                               WHERE tbc.invoiceId = ${i}.id AND tbc.billTotal = tbb.billTotal AND tbc.itemsTotal = ${itemsSql(i)}))`;

const centsOf = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 100));
const missingTable = (error) => (error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE";
const jsonOf = (v) => (typeof v === "string" ? JSON.parse(v) : v || {});

const stateOf = ({ billCents, itemsCents, received, checked }) => {
  if (billCents === null || billCents === undefined) return "none";
  if (billCents === itemsCents) return "matches";
  if (!received) return itemsCents < billCents ? "items_to_add" : "items_over";
  return checked ? "checked" : "to_check";
};

const select = (sequelize, sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction, type: "SELECT" });

/**
 * One invoice's bill total and how its items compare, with the checks and the changes of the typed total (newest
 * first). Null when there is no such invoice or before migration 120.
 */
const billTotalView = async (sequelize, invoiceId, { transaction = null } = {}) => {
  const id = Number(invoiceId);
  let row;
  try {
    [row] = await select(
      sequelize,
      `SELECT i.id, i.isArchived, ${receivedSql("i")} AS received, ${itemsSql("i")} AS itemsTotal, b.billTotal
         FROM invoiceTrackerInvoices i LEFT JOIN invoiceBillTotals b ON b.invoiceId = i.id WHERE i.id = :id`,
      { id },
      transaction
    );
  } catch (error) {
    if (missingTable(error)) return null;
    throw error;
  }
  if (!row) return null;
  const billCents = centsOf(row.billTotal);
  const itemsCents = centsOf(row.itemsTotal);
  const received = Boolean(Number(row.received));
  const checks = await select(
    sequelize,
    `SELECT c.billTotal, c.itemsTotal, c.reason, c.checkedAt, COALESCE(u.name, u.username) AS byName
       FROM invoiceTotalChecks c LEFT JOIN Users u ON u.id = c.checkedBy WHERE c.invoiceId = :id ORDER BY c.id DESC`,
    { id },
    transaction
  );
  const match = billCents === null ? null : checks.find((c) => centsOf(c.billTotal) === billCents && centsOf(c.itemsTotal) === itemsCents);
  const events = await select(
    sequelize,
    `SELECT e.action, e.occurredAt, e.beforeJson, e.afterJson, e.reason, COALESCE(u.name, u.username) AS byName
       FROM purchasingEvents e LEFT JOIN Users u ON u.id = e.userId
      WHERE e.invoiceId = :id AND e.action IN ('invoice.bill_total_set', 'invoice.totals_checked') ORDER BY e.id DESC`,
    { id },
    transaction
  );
  return {
    billCents,
    itemsCents,
    differenceCents: billCents === null ? null : itemsCents - billCents,
    received,
    state: stateOf({ billCents, itemsCents, received, checked: Boolean(match) }),
    checked: match ? { reason: match.reason, byName: match.byName || null, at: match.checkedAt } : null,
    history: events.map((e) => {
      const before = jsonOf(e.beforeJson);
      const after = jsonOf(e.afterJson);
      return e.action === "invoice.bill_total_set"
        ? { kind: "set", at: e.occurredAt, byName: e.byName || null, reason: e.reason || null, fromCents: centsOf(before.billTotal), toCents: centsOf(after.billTotal) }
        : { kind: "checked", at: e.occurredAt, byName: e.byName || null, reason: e.reason || null, billCents: centsOf(after.billTotal), itemsCents: centsOf(after.itemsTotal) };
    }),
  };
};

/** How many live invoices have an open totals alert; `extraWhere` narrows it (Release 5.1's old-data scope). */
const countToCheck = async (sequelize, { transaction = null, extraWhere = "", replacements = {} } = {}) => {
  try {
    const [row] = await select(sequelize, `SELECT COUNT(*) AS n FROM invoiceTrackerInvoices i WHERE ${toCheckSql("i")}${extraWhere}`, replacements, transaction);
    return Number(row.n);
  } catch (error) {
    if (missingTable(error)) return 0;
    throw error;
  }
};

module.exports = { RECEIVED_ITEM_CHECKS, receivedSql, itemsSql, toCheckSql, stateOf, billTotalView, countToCheck, centsOf };
