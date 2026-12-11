"use strict";

// What the credit-limit rule works from, for the preview (Part A) and the rule itself (Part B) alike, so the preview
// shows exactly what switching on does (docs/purchasing/build/CREDIT-BUCKET-PLAN.md). Reads only.
//
// Per vendor:
// - its invoices that have a schedule and aren't archived (rule 5, R2-3), with their open lines and active holds;
//   those entered from COUNT_FROM (CB-8) take part, older ones are only counted ("not counted");
// - for an invoice the rule moved before (it has a credit_limit line), its whole schedule as its terms give it, so it
//   can go back to its terms dates once it fits (rule 6);
// - money not yet on any invoice: posted payments (advances) and credit memos with something left (CB-3).
// It never takes the "Show old data" scope: CB-8 decides what counts, whatever that switch says.

const { cents, json, select, holdAllocation, loadActiveHolds, loadObligations, sum } = require("./core");
const { nyDateOfStored } = require("./dates");
const terms = require("./terms");
const { nyDayStart } = require("../flags/oldDataSetting");
const { toSqlDateTime } = require("../../../core/cost/sqlTime");
const { COUNT_FROM } = require("./creditBucket");

const groupBy = (list, key) => {
  const m = new Map();
  list.forEach((x) => {
    if (!m.has(x[key])) m.set(x[key], []);
    m.get(x[key]).push(x);
  });
  return m;
};

/** The instant COUNT_FROM starts in New York, written as the app stores times. */
const countFromSql = (sequelize) => toSqlDateTime(sequelize, nyDayStart(COUNT_FROM));

/**
 * Map vendorId → { counted, notCounted: { invoices, openCents }, free }. `counted` invoices are shaped for
 * creditBucket.planVendor, each also carrying `invoice` (the row, as lockInvoices gives it) and `enteredOn`.
 */
const loadCreditLimitData = async (sequelize, transaction, vendorIds) => {
  const out = new Map(vendorIds.map((id) => [id, { counted: [], notCounted: { invoices: 0, openCents: 0 }, free: [] }]));
  if (!vendorIds.length) return out;
  const q = (sql, replacements) => select(sequelize, sql, replacements, transaction);
  const invoices = await q(
    `SELECT i.id, i.vendorId, i.vendorName, i.invoiceNumber, i.isArchived,
            DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate,
            DATE_FORMAT(i.paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            DATE_FORMAT(i.createdAt, '%Y-%m-%d %H:%i:%s') AS createdAt, i.createdAt >= :countFrom AS counted,
            it.termsJson, it.source AS termsSource
       FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
      WHERE i.vendorId IN (:vendorIds) AND i.isArchived = 0
      ORDER BY i.id`,
    { vendorIds, countFrom: countFromSql(sequelize) }
  );
  const invoiceIds = invoices.map((i) => i.id);
  const lines = await loadObligations(sequelize, transaction, invoiceIds);
  const holds = await loadActiveHolds(sequelize, transaction, invoiceIds);
  const free = await q(
    `SELECT t.id, t.vendorId, t.number, t.type, DATE_FORMAT(t.transactionDate, '%Y-%m-%d') AS date,
            t.amount - COALESCE(a.s, 0) - COALESCE(r.s, 0) AS freeAmount
       FROM vendorTransactions t
       LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
       LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) r ON r.refundOfId = t.id
      WHERE t.vendorId IN (:vendorIds) AND t.status = 'posted' AND t.type IN ('payment', 'credit_memo')
        AND t.amount - COALESCE(a.s, 0) - COALESCE(r.s, 0) > 0
      ORDER BY t.transactionDate, t.id`,
    { vendorIds }
  );

  const linesBy = groupBy(lines, "invoiceId");
  const holdsBy = groupBy(holds, "invoiceId");
  const offset = sequelize.options.timezone;

  invoices.forEach((inv) => {
    const all = linesBy.get(inv.id) || [];
    const open = all.filter((l) => l.openCents > 0);
    if (!open.length) return;
    const invHolds = holdsBy.get(inv.id) || [];
    const ha = holdAllocation(open, invHolds);
    const row = {
      id: inv.id,
      vendorId: inv.vendorId,
      vendorName: inv.vendorName,
      invoiceNumber: inv.invoiceNumber,
      isArchived: Boolean(Number(inv.isArchived)),
      orderDate: inv.orderDate,
      receivedDate: inv.receivedDate,
      paymentDueBy: inv.paymentDueBy,
    };
    const shaped = {
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      orderDate: inv.orderDate,
      enteredOn: nyDateOfStored(inv.createdAt, offset),
      invoice: row,
      // CB-6: someone changed the schedule by hand (Change schedule). Plan rule 9: a hold on one specific line.
      handMade: open.some((l) => l.dueDateSource === "extension"),
      lineHold: invHolds.some((h) => h.obligationId),
      scheduledCents: sum(all, (l) => l.amountCents),
      lines: open.map((l) => ({
        lineId: l.id,
        kind: l.kind,
        dueDate: l.dueDate,
        source: l.dueDateSource,
        openCents: l.openCents,
        heldCents: ha.byObligation.get(l.id) || 0,
      })),
    };
    // Rule 6: an invoice the rule moved before goes back to its terms dates once it fits; its terms give them.
    if (open.some((l) => l.dueDateSource === "credit_limit")) {
      shaped.schedule = terms.generateRows(row, json(inv.termsJson), shaped.scheduledCents);
      shaped.naturalSource = inv.termsSource === "legacy_due_date" ? "legacy" : "terms";
    }
    const v = out.get(inv.vendorId);
    if (Number(inv.counted)) v.counted.push(shaped);
    else {
      v.notCounted.invoices += 1;
      v.notCounted.openCents += sum(shaped.lines, (l) => l.openCents);
    }
  });
  free.forEach((t) => {
    out.get(t.vendorId).free.push({ transactionId: t.id, number: t.number, type: t.type, date: t.date, freeCents: cents(t.freeAmount) });
  });
  return out;
};

/** Invoice ids among `ids` entered from COUNT_FROM (CB-8): the ones the rule decides for. */
const countedInvoiceIds = async (sequelize, transaction, ids) => {
  if (!ids.length) return new Set();
  const rows = await select(sequelize, "SELECT id FROM invoiceTrackerInvoices WHERE id IN (:ids) AND createdAt >= :countFrom", { ids, countFrom: countFromSql(sequelize) }, transaction);
  return new Set(rows.map((r) => r.id));
};

module.exports = { loadCreditLimitData, countedInvoiceIds, countFromSql };
