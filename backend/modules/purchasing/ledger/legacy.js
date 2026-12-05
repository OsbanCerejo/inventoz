"use strict";

// Legacy settlements (ADR 006): how the Invoice Tracker's payment fields and partial-payment rows would enter
// the ledger at the payment cutover, as a read-only reconciliation. Nothing here writes.
//
// - "paid": one legacy settlement per active partial-payment row (its own amount and date), plus one for the
//   rest of the total dated with paymentDate. Never an invented payment.
// - "partial", "credit", "unpaid": one legacy settlement per active partial-payment row. ("credit" in the
//   Invoice Tracker means bought on terms, due later; it is not a vendor credit.)
// - The derived status is the projection rule of addendum §24.5 applied to the result.

const { cents, select, invoiceTotals } = require("./core");
const { projectLegacy } = require("./projection");

// Timestamps are compared as the database stores them (text, no time-zone conversion in JavaScript).
const FIRST_ROW_SECONDS = 5;

const derive = (inv, totalCents, partialRows) => {
  const active = partialRows.filter((r) => !r.deletedAt);
  const rowSum = active.reduce((s, r) => s + cents(r.amount), 0);
  const settlements = active.map((r) => ({ source: `partial-payment row ${r.id}`, amountCents: cents(r.amount), date: r.paymentDate }));
  const flags = [];
  const differences = [];

  if (inv.paymentStatus === "paid") {
    const rest = totalCents - rowSum;
    if (rest > 0) {
      settlements.push({ source: "paid status", amountCents: rest, date: inv.paymentDate || inv.orderDate });
    }
    if (!inv.paymentDate) flags.push("paid_without_payment_date");
  }
  if (rowSum > totalCents) differences.push(`partial-payment rows total ${rowSum} cents, more than the invoice total ${totalCents}`);
  if (inv.paymentStatus === "partial") {
    const field = inv.partialPaymentAmount === null || inv.partialPaymentAmount === undefined ? null : cents(inv.partialPaymentAmount);
    if (field !== rowSum) differences.push(`partialPaymentAmount ${field} cents differs from the active rows' ${rowSum}`);
  }

  // Invoices created as "partial" seed their first payment row dated with the due date (known legacy issue).
  const first = [...partialRows].sort((a, b) => a.id - b.id)[0];
  if (
    first &&
    inv.paymentDueBy &&
    first.paymentDate === inv.paymentDueBy &&
    Math.abs(Date.parse(`${first.createdAt}Z`) - Date.parse(`${inv.createdAt}Z`)) <= FIRST_ROW_SECONDS * 1000
  ) {
    flags.push("first_payment_dated_with_due_date");
  }

  const applied = Math.min(totalCents, settlements.reduce((s, x) => s + x.amountCents, 0));
  const open = totalCents - applied;
  // The same rule the ledger writes after the move (projection.js). With the Invoice Tracker's due date kept as
  // the schedule's due date, the earliest open due date is that date. No balance: the status stays as it is.
  const lastDate = settlements.map((x) => x.date).filter(Boolean).sort().pop() || null;
  const projected = projectLegacy({
    obligationCents: totalCents,
    appliedCents: applied,
    openCents: open,
    earliestOpenDue: open > 0 ? inv.paymentDueBy || null : null,
    lastAppliedOn: lastDate,
  });
  const derivedStatus = projected ? projected.paymentStatus : inv.paymentStatus;
  if (derivedStatus !== inv.paymentStatus) differences.push(`status ${inv.paymentStatus} becomes ${derivedStatus}`);

  return {
    invoiceId: inv.id,
    invoiceNumber: inv.invoiceNumber,
    vendorId: inv.vendorId,
    vendorName: inv.vendorName,
    isArchived: Boolean(inv.isArchived),
    originalStatus: inv.paymentStatus,
    derivedStatus,
    projected,
    totalCents,
    appliedCents: applied,
    openCents: open,
    paymentDueBy: inv.paymentDueBy,
    proposedSettlements: settlements,
    differences,
    flags,
  };
};

/** Reads the Invoice Tracker's payment fields and partial-payment rows; returns the reconciliation report. */
const buildLegacyReport = async (sequelize) => {
  const invoices = await select(
    sequelize,
    `SELECT id, vendorId, vendorName, invoiceNumber, isArchived, paymentStatus, partialPaymentAmount,
            DATE_FORMAT(createdAt, '%Y-%m-%dT%H:%i:%s') AS createdAt,
            DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate
       FROM invoiceTrackerInvoices ORDER BY id`
  );
  const rows = await select(
    sequelize,
    `SELECT id, invoiceId, amount, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, deletedAt,
            DATE_FORMAT(createdAt, '%Y-%m-%dT%H:%i:%s') AS createdAt
       FROM invoiceTrackerPartialPayments ORDER BY invoiceId, id`
  );
  const totals = await invoiceTotals(sequelize, null);
  const rowsBy = new Map();
  rows.forEach((r) => {
    if (!rowsBy.has(r.invoiceId)) rowsBy.set(r.invoiceId, []);
    rowsBy.get(r.invoiceId).push(r);
  });
  const items = invoices.map((inv) => derive(inv, totals.get(inv.id) || 0, rowsBy.get(inv.id) || []));
  const count = (f) => items.filter(f).length;
  const tally = (key) => items.reduce((m, i) => ({ ...m, [i[key]]: (m[i[key]] || 0) + 1 }), {});
  const settlements = items.flatMap((i) => i.proposedSettlements);
  return {
    invoices: items.length,
    byOriginalStatus: tally("originalStatus"),
    byDerivedStatus: tally("derivedStatus"),
    withDifferences: count((i) => i.differences.length > 0),
    flagged: count((i) => i.flags.length > 0),
    proposedSettlements: settlements.length,
    proposedSettlementCents: settlements.reduce((s, x) => s + x.amountCents, 0),
    items,
  };
};

module.exports = { buildLegacyReport, deriveLegacy: derive };
