"use strict";

// What each of a vendor's invoices still owes, line by line, before and after a change made in one transaction: the
// preview of an agreement edit (agreementEdit.js) and of a correction (corrections/) show the invoices a change moves.

const { select, loadObligations } = require("./core");

const byDue = (a, b) => (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31") || a.amountCents - b.amountCents;

/** The vendor's invoices (not archived) with their open lines: Map invoiceId → { invoiceNumber, orderDate, open }. */
const snapshotOpenLines = async (sequelize, transaction, vendorId) => {
  const invoices = await select(
    sequelize,
    "SELECT id, invoiceNumber, DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate FROM invoiceTrackerInvoices WHERE vendorId = :vendorId AND isArchived = 0 ORDER BY id",
    { vendorId },
    transaction
  );
  const out = new Map(invoices.map((i) => [i.id, { invoiceId: i.id, invoiceNumber: i.invoiceNumber, orderDate: i.orderDate, open: [] }]));
  (await loadObligations(sequelize, transaction, invoices.map((i) => i.id))).forEach((l) => {
    if (l.openCents > 0) out.get(l.invoiceId).open.push({ dueDate: l.dueDate, amountCents: l.openCents, overLimit: l.dueDateSource === "credit_limit" });
  });
  out.forEach((i) => i.open.sort(byDue));
  return out;
};

/** The invoices whose open lines (amounts or due dates) differ between two snapshots. */
const changedOpenLines = (before, after) => {
  const out = [];
  after.forEach((a, invoiceId) => {
    const b = before.get(invoiceId);
    if (b && JSON.stringify(b.open) !== JSON.stringify(a.open)) {
      out.push({ invoiceId, invoiceNumber: a.invoiceNumber, orderDate: a.orderDate, before: b.open, after: a.open });
    }
  });
  return out;
};

module.exports = { snapshotOpenLines, changedOpenLines };
