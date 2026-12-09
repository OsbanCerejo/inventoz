"use strict";

// Building blocks shared by the ledger's commands and reads: SQL helpers, the lock protocol, open amounts
// computed from application rows, hold allocation, buckets. Every figure is a sum over rows (addendum §4):
// the maintained counters are only ever recalculated from rows, never trusted for validation.

const { toCents, toDecimal } = require("../shared/money");
const { httpError } = require("../shared/db");
const { daysBetween } = require("./dates");
const { touch } = require("./projection");

/** DECIMAL from the driver (a string such as "123.45") → integer cents. */
const cents = (v) => (v === null || v === undefined ? 0 : toCents(typeof v === "number" ? v : String(v)));
const json = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const sum = (list, f = (x) => x) => list.reduce((s, x) => s + f(x), 0);

const select = async (sequelize, sql, replacements = {}, transaction = null) => {
  const [rows] = await sequelize.query(sql, { replacements, transaction });
  return rows;
};
const exec = (sequelize, sql, replacements = {}, transaction = null) => sequelize.query(sql, { replacements, transaction });

/** Earliest due first; lines without a due date last; then by sequence, then by id (creation order). */
const byDue = (a, b) => {
  if (a.dueDate === b.dueDate) return a.seq - b.seq || a.id - b.id;
  if (!a.dueDate) return 1;
  if (!b.dueDate) return -1;
  return a.dueDate < b.dueDate ? -1 : 1;
};

/**
 * Holds never change what is owed (ADR 012). A hold on one line sits on that line; an invoice-level hold
 * covers the earliest-due open amount first. Held amounts are capped at the open amount.
 * rows: the invoice's active lines with openCents; holds: its active holds in id order.
 */
const holdAllocation = (rows, holds) => {
  const sorted = [...rows].sort(byDue);
  const room = new Map(sorted.map((r) => [r.id, r.openCents]));
  const held = new Map(sorted.map((r) => [r.id, 0]));
  let total = 0;
  holds
    .filter((h) => h.obligationId)
    .forEach((h) => {
      const avail = room.get(h.obligationId) || 0;
      const want = h.amountCents === null ? avail : h.amountCents;
      const take = Math.min(want, avail);
      if (take > 0) {
        room.set(h.obligationId, avail - take);
        held.set(h.obligationId, held.get(h.obligationId) + take);
        total += take;
      }
    });
  holds
    .filter((h) => !h.obligationId)
    .forEach((h) => {
      let want = h.amountCents === null ? Infinity : h.amountCents;
      sorted.forEach((r) => {
        const take = Math.min(want, room.get(r.id));
        if (take > 0) {
          room.set(r.id, room.get(r.id) - take);
          held.set(r.id, held.get(r.id) + take);
          total += take;
          want -= take;
        }
      });
    });
  return { byObligation: held, total };
};

/** Due-date bucket on `today`: overdue, today, d7 (1–7 days), d30 (8–30), later (> 30), nodate. */
const bucketOf = (today, dueDate) => {
  if (!dueDate) return "nodate";
  const d = daysBetween(today, dueDate);
  if (d < 0) return "overdue";
  if (d === 0) return "today";
  if (d <= 7) return "d7";
  if (d <= 30) return "d30";
  return "later";
};
const BUCKETS = ["overdue", "today", "d7", "d30", "later", "nodate"];

/** Aging bucket on `asOf`: current, a30 (1–30 days late), a60, a90, a90p (> 90), nodate. */
const agingOf = (asOf, dueDate) => {
  if (!dueDate) return "nodate";
  const late = daysBetween(dueDate, asOf);
  if (late <= 0) return "current";
  if (late <= 30) return "a30";
  if (late <= 60) return "a60";
  if (late <= 90) return "a90";
  return "a90p";
};
const AGING = ["current", "a30", "a60", "a90", "a90p", "nodate"];

const emptyBuckets = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));

// ---------- invoice totals ----------

/** SQL: what an invoice's items add up to, plus shipping and miscellaneous (alias `it` must be joined with ITEMS_JOIN). */
const ITEMS_SUM = "i.shippingAmount + i.miscellaneousAmount + COALESCE(it.itemsTotal, 0)";
const itemsJoin = (ids) => `LEFT JOIN (SELECT invoiceId, SUM(unitPrice * quantity) AS itemsTotal FROM invoiceTrackerInvoiceItems
                   ${ids ? "WHERE invoiceId IN (:ids)" : ""} GROUP BY invoiceId) it ON it.invoiceId = i.id`;
const missingTable = (error) => (error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE";

/**
 * What the invoice's items add up to, in cents, exactly as the Invoice Tracker's computeInvoiceGrandTotal:
 * Σ items (unitPrice × quantity) + shipping + miscellaneous. DECIMAL arithmetic in SQL is exact.
 * Returns Map(invoiceId → cents); with ids = null, every invoice.
 */
const itemTotals = async (sequelize, ids, transaction = null) => {
  if (ids && !ids.length) return new Map();
  const rows = await select(
    sequelize,
    `SELECT i.id, ${ITEMS_SUM} AS total FROM invoiceTrackerInvoices i ${itemsJoin(ids)} ${ids ? "WHERE i.id IN (:ids)" : ""}`,
    { ids },
    transaction
  );
  return new Map(rows.map((r) => [r.id, cents(r.total)]));
};

/**
 * The invoice total in cents: what the invoice is for, and so what is owed. Release 5.2 (TT-1): the bill's total
 * typed when the invoice was entered, when there is one; otherwise (every invoice before Release 5.2, and any entered
 * in the Invoice Tracker) what its items add up to (itemTotals). Before migration 120 there are no typed totals.
 * Returns Map(invoiceId → cents); with ids = null, every invoice.
 */
const invoiceTotals = async (sequelize, ids, transaction = null) => {
  if (ids && !ids.length) return new Map();
  try {
    const rows = await select(
      sequelize,
      `SELECT i.id, COALESCE(b.billTotal, ${ITEMS_SUM}) AS total
         FROM invoiceTrackerInvoices i ${itemsJoin(ids)}
         LEFT JOIN invoiceBillTotals b ON b.invoiceId = i.id
        ${ids ? "WHERE i.id IN (:ids)" : ""}`,
      { ids },
      transaction
    );
    return new Map(rows.map((r) => [r.id, cents(r.total)]));
  } catch (error) {
    if (missingTable(error)) return itemTotals(sequelize, ids, transaction);
    throw error;
  }
};

/**
 * Release 5.2: the typed bill totals, Map(invoiceId → cents), for the given invoices (null: all). Empty before
 * migration 120.
 */
const billTotals = async (sequelize, ids, transaction = null) => {
  if (ids && !ids.length) return new Map();
  try {
    const rows = await select(
      sequelize,
      `SELECT invoiceId, billTotal FROM invoiceBillTotals ${ids ? "WHERE invoiceId IN (:ids)" : ""}`,
      { ids },
      transaction
    );
    return new Map(rows.map((r) => [r.invoiceId, cents(r.billTotal)]));
  } catch (error) {
    if (missingTable(error)) return new Map();
    throw error;
  }
};

/**
 * Differences between an invoice's total and its schedule that someone decided to keep out of what is owed
 * (decision R2-5: items added later to a paid invoice, "keep it as paid"). The schedule follows total − kept.
 * Returns Map(invoiceId → cents of active kept differences); with ids = null, every invoice. Before migration 070
 * the table doesn't exist and nothing is kept.
 */
const keptTotals = async (sequelize, ids, transaction = null) => {
  if (ids && !ids.length) return new Map();
  try {
    const rows = await select(
      sequelize,
      `SELECT invoiceId, SUM(amount) AS kept FROM invoiceKeptDifferences
        WHERE status = 'active' ${ids ? "AND invoiceId IN (:ids)" : ""} GROUP BY invoiceId`,
      { ids },
      transaction
    );
    return new Map(rows.map((r) => [r.invoiceId, cents(r.kept)]));
  } catch (error) {
    if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") return new Map();
    throw error;
  }
};

// ---------- the lock protocol (ADR 003): vendor → invoices → obligations → transactions ----------

const lockVendor = async (sequelize, transaction, vendorId) => {
  const id = Number(vendorId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "A vendor is required.", "vendor_required");
  const [vendor] = await select(
    sequelize,
    "SELECT id, name, status, mergedIntoVendorId FROM invoiceTrackerVendors WHERE id = :id FOR UPDATE",
    { id },
    transaction
  );
  if (!vendor) throw httpError(404, "Vendor not found.", "vendor_not_found");
  return vendor;
};

const INVOICE_COLUMNS = `id, vendorId, vendorName, invoiceNumber, isArchived,
  DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(receivedDate, '%Y-%m-%d') AS receivedDate,
  DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy`;

const lockInvoices = async (sequelize, transaction, ids) => {
  const unique = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  if (!unique.length) return new Map();
  // Every invoice a command locks is projected to the Invoice Tracker's payment fields before it commits.
  touch(transaction, unique);
  const rows = await select(
    sequelize,
    `SELECT ${INVOICE_COLUMNS} FROM invoiceTrackerInvoices WHERE id IN (:ids) ORDER BY id FOR UPDATE`,
    { ids: unique },
    transaction
  );
  return new Map(rows.map((r) => [r.id, r]));
};

const OBLIGATION_COLUMNS = `o.id, o.invoiceId, o.vendorId, o.scheduleVersion, o.seq, o.kind,
  DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate, o.dueDateSource, o.amount, o.appliedAmount, o.originalAmount,
  DATE_FORMAT(o.splitOn, '%Y-%m-%d') AS splitOn, o.status`;

const shapeObligation = (r, appliedCents) => ({
  id: r.id,
  invoiceId: r.invoiceId,
  vendorId: r.vendorId,
  scheduleVersion: r.scheduleVersion,
  seq: r.seq,
  kind: r.kind,
  dueDate: r.dueDate,
  dueDateSource: r.dueDateSource,
  status: r.status,
  amountCents: cents(r.amount),
  storedAppliedCents: cents(r.appliedAmount),
  originalAmountCents: r.originalAmount === null ? null : cents(r.originalAmount),
  splitOn: r.splitOn,
  appliedCents: appliedCents || 0,
  openCents: r.status === "active" ? cents(r.amount) - (appliedCents || 0) : 0,
});

/**
 * Obligation lines of the given invoices with applied amounts summed from active application rows.
 * `lock` takes the row locks (after the invoice locks). `all` includes superseded lines.
 */
const loadObligations = async (sequelize, transaction, invoiceIds, { lock = false, all = false } = {}) => {
  if (!invoiceIds.length) return [];
  const rows = await select(
    sequelize,
    `SELECT ${OBLIGATION_COLUMNS} FROM invoiceObligations o
      WHERE o.invoiceId IN (:ids) ${all ? "" : "AND o.status = 'active'"}
      ORDER BY o.id ${lock ? "FOR UPDATE" : ""}`,
    { ids: invoiceIds },
    transaction
  );
  const applied = await select(
    sequelize,
    `SELECT obligationId, SUM(amount) AS applied FROM vendorApplications
      WHERE invoiceId IN (:ids) AND status = 'active' GROUP BY obligationId`,
    { ids: invoiceIds },
    transaction
  );
  const appliedBy = new Map(applied.map((a) => [a.obligationId, cents(a.applied)]));
  return rows.map((r) => shapeObligation(r, appliedBy.get(r.id)));
};

const shapeHold = (h) => ({
  id: h.id,
  invoiceId: h.invoiceId,
  vendorId: h.vendorId,
  obligationId: h.obligationId,
  amountCents: h.amount === null ? null : cents(h.amount),
  reason: h.reason,
  notes: h.notes,
  status: h.status,
  placedOn: h.placedOn,
  releasedOn: h.releasedOn,
  releaseReason: h.releaseReason,
});
const HOLD_COLUMNS = `id, invoiceId, vendorId, obligationId, amount, reason, notes, status,
  DATE_FORMAT(placedOn, '%Y-%m-%d') AS placedOn, DATE_FORMAT(releasedOn, '%Y-%m-%d') AS releasedOn, releaseReason`;

const loadActiveHolds = async (sequelize, transaction, invoiceIds) => {
  if (!invoiceIds.length) return [];
  const rows = await select(
    sequelize,
    `SELECT ${HOLD_COLUMNS} FROM paymentHolds WHERE invoiceId IN (:ids) AND status = 'active' ORDER BY id`,
    { ids: invoiceIds },
    transaction
  );
  return rows.map(shapeHold);
};

const txnColumns = (alias = "") => {
  const p = alias ? `${alias}.` : "";
  return `${p}id, ${p}number, ${p}vendorId, ${p}type, ${p}status, ${p}amount, ${p}appliedAmount, ${p}refundedAmount, ${p}currency,
  DATE_FORMAT(${p}transactionDate, '%Y-%m-%d') AS transactionDate, ${p}method, ${p}reference, ${p}memoNumber, ${p}categoryCode, ${p}reason,
  ${p}refundOfId, ${p}sourceInvoiceId, ${p}isLegacy, DATE_FORMAT(${p}failedOn, '%Y-%m-%d') AS failedOn,
  DATE_FORMAT(${p}reversedOn, '%Y-%m-%d') AS reversedOn, ${p}statusReason, ${p}requestId, ${p}postedAt, ${p}createdBy`;
};
const TXN_COLUMNS = txnColumns();

/** Transactions with applied and refunded amounts summed from rows (not the stored counters). */
const loadTransactions = async (sequelize, transaction, ids, { lock = false } = {}) => {
  const unique = [...new Set(ids.map(Number))].sort((a, b) => a - b);
  if (!unique.length) return new Map();
  const rows = await select(
    sequelize,
    `SELECT ${TXN_COLUMNS} FROM vendorTransactions WHERE id IN (:ids) ORDER BY id ${lock ? "FOR UPDATE" : ""}`,
    { ids: unique },
    transaction
  );
  const applied = await select(
    sequelize,
    "SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE transactionId IN (:ids) AND status = 'active' GROUP BY transactionId",
    { ids: unique },
    transaction
  );
  const refunded = await select(
    sequelize,
    "SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE refundOfId IN (:ids) AND type = 'refund' AND status = 'posted' GROUP BY refundOfId",
    { ids: unique },
    transaction
  );
  const a = new Map(applied.map((r) => [r.transactionId, cents(r.s)]));
  const f = new Map(refunded.map((r) => [r.refundOfId, cents(r.s)]));
  return new Map(rows.map((r) => [r.id, shapeTransaction(r, a.get(r.id) || 0, f.get(r.id) || 0)]));
};

/** What is still free to apply or refund: only posted payments and credits have any. */
const unappliedOf = (t) => {
  if (t.status !== "posted" || (t.type !== "payment" && t.type !== "credit_memo")) return 0;
  return t.amountCents - t.appliedCents - t.refundedCents;
};

const shapeTransaction = (r, appliedCents, refundedCents) => {
  const t = {
    id: r.id,
    number: r.number,
    vendorId: r.vendorId,
    type: r.type,
    status: r.status,
    amountCents: cents(r.amount),
    appliedCents,
    refundedCents,
    date: r.transactionDate,
    method: r.method,
    reference: r.reference,
    memoNumber: r.memoNumber,
    categoryCode: r.categoryCode,
    reason: r.reason,
    refundOfId: r.refundOfId,
    sourceInvoiceId: r.sourceInvoiceId,
    isLegacy: Boolean(r.isLegacy),
    failedOn: r.failedOn,
    reversedOn: r.reversedOn,
    statusReason: r.statusReason,
  };
  t.unappliedCents = unappliedOf(t);
  return t;
};

/** Recalculates appliedAmount of each obligation from its active application rows (SUM), in the transaction. */
const recalcObligations = async (sequelize, transaction, ids) => {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  if (!unique.length) return;
  const sums = await select(
    sequelize,
    "SELECT obligationId, SUM(amount) AS s FROM vendorApplications WHERE obligationId IN (:ids) AND status = 'active' GROUP BY obligationId",
    { ids: unique },
    transaction
  );
  const by = new Map(sums.map((r) => [r.obligationId, cents(r.s)]));
  for (const id of unique) {
    // eslint-disable-next-line no-await-in-loop
    await exec(
      sequelize,
      "UPDATE invoiceObligations SET appliedAmount = :applied, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id",
      { id, applied: toDecimal(by.get(id) || 0) },
      transaction
    );
  }
};

/** Recalculates appliedAmount and refundedAmount of each transaction from rows (SUM), in the transaction. */
const recalcTransactions = async (sequelize, transaction, ids) => {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  if (!unique.length) return;
  const applied = await select(
    sequelize,
    "SELECT transactionId AS id, SUM(amount) AS s FROM vendorApplications WHERE transactionId IN (:ids) AND status = 'active' GROUP BY transactionId",
    { ids: unique },
    transaction
  );
  const refunded = await select(
    sequelize,
    "SELECT refundOfId AS id, SUM(amount) AS s FROM vendorTransactions WHERE refundOfId IN (:ids) AND type = 'refund' AND status = 'posted' GROUP BY refundOfId",
    { ids: unique },
    transaction
  );
  const a = new Map(applied.map((r) => [r.id, cents(r.s)]));
  const f = new Map(refunded.map((r) => [r.id, cents(r.s)]));
  for (const id of unique) {
    // eslint-disable-next-line no-await-in-loop
    await exec(
      sequelize,
      "UPDATE vendorTransactions SET appliedAmount = :applied, refundedAmount = :refunded, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id",
      { id, applied: toDecimal(a.get(id) || 0), refunded: toDecimal(f.get(id) || 0) },
      transaction
    );
  }
};

module.exports = {
  cents,
  json,
  sum,
  select,
  exec,
  byDue,
  holdAllocation,
  bucketOf,
  BUCKETS,
  agingOf,
  AGING,
  emptyBuckets,
  invoiceTotals,
  itemTotals,
  billTotals,
  keptTotals,
  lockVendor,
  lockInvoices,
  INVOICE_COLUMNS,
  OBLIGATION_COLUMNS,
  shapeObligation,
  loadObligations,
  loadActiveHolds,
  HOLD_COLUMNS,
  shapeHold,
  TXN_COLUMNS,
  txnColumns,
  shapeTransaction,
  loadTransactions,
  unappliedOf,
  recalcObligations,
  recalcTransactions,
};
