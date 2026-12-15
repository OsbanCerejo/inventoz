"use strict";

// Editing a vendor agreement in place (Dec 14, the owner), or deleting it (Dec 15): one transaction for everything the
// change does.
// - The agreement itself (vendors/agreementService.update and remove): its fields, and the end of the agreement before
//   it when its start date moves or it is deleted.
// - Payment terms: invoices still owing that use the vendor's terms follow them (ledger.followVendorTerms; the owner
//   chose "move open invoices"). The credit-limit rule runs after it, like after every ledger command.
// - A credit limit: the credit-limit rule runs for the vendor now (plan rule 10), all or nothing with the change.
// A preview does exactly the same work and rolls it back, so it shows what saving does: the invoices whose open
// lines change (due dates or amounts, before and after) and the ones that keep their dates, with why.

const crypto = require("crypto");
const { withTransaction } = require("../shared/db");
const { select, loadObligations, lockVendor } = require("./core");

class DryRun extends Error {}

const requestIdFor = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;

const byDue = (a, b) => (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31") || a.amountCents - b.amountCents;

const createAgreementEdit = ({ sequelize, ledger, agreements }) => {
  /** The vendor's invoices (not archived) with their open lines: Map invoiceId → { invoiceNumber, orderDate, open }. */
  const snapshot = async (transaction, vendorId) => {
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

  const changedInvoices = (before, after) => {
    const out = [];
    after.forEach((a, invoiceId) => {
      const b = before.get(invoiceId);
      if (b && JSON.stringify(b.open) !== JSON.stringify(a.open)) {
        out.push({ invoiceId, invoiceNumber: a.invoiceNumber, orderDate: a.orderDate, before: b.open, after: a.open });
      }
    });
    return out;
  };

  /** `change(transaction)` changes the agreement and returns { agreement, agreementIds, reason, ...what to report }. */
  const run = async (vendorId, change, actor, { dryRun, deleted = false }) => {
    let result = null;
    try {
      return await withTransaction(sequelize, async (transaction) => {
        await lockVendor(sequelize, transaction, vendorId);
        const before = await snapshot(transaction, vendorId);
        const { agreementIds, reason, ...report } = await change(transaction);
        const { kind } = report.agreement;
        const l = ledger.within(transaction);
        let followed = null;
        let creditLimit = null;
        if (kind === "terms") {
          followed = await l.followVendorTerms({ requestId: requestIdFor("agr-terms"), vendorId, agreementIds, reason, deleted }, actor);
        } else if (kind === "credit_facility") {
          const r = await l.applyCreditRule({ requestId: requestIdFor("agr-credit"), vendorId }, actor);
          creditLimit = { ruleOn: !r.off, limitCents: r.limitCents ?? null, applied: r.applied || [], changed: r.changed || [] };
        }
        const after = await snapshot(transaction, vendorId);
        result = {
          preview: dryRun,
          ...report,
          invoices: changedInvoices(before, after),
          leftAlone: followed ? followed.leftAlone : [],
          termsOnly: followed ? followed.termsOnly : [],
          creditLimit,
        };
        if (dryRun) throw new DryRun("preview");
        return result;
      });
    } catch (error) {
      if (error instanceof DryRun) return result;
      throw error;
    }
  };

  const edit = (vendorId, agreementId, body, actor, dryRun) =>
    run(Number(vendorId), (transaction) => agreements.update(Number(vendorId), Number(agreementId), body || {}, actor, { transaction }), actor, { dryRun });
  const del = (vendorId, agreementId, body, actor, dryRun) =>
    run(Number(vendorId), (transaction) => agreements.remove(Number(vendorId), Number(agreementId), body, actor, { transaction }), actor, { dryRun, deleted: true });

  return {
    /** What saving an edit would do, without changing anything. */
    preview: (vendorId, agreementId, body, actor) => edit(vendorId, agreementId, body, actor, true),
    /** Saves the edit and everything that follows from it, all or nothing. */
    save: (vendorId, agreementId, body, actor) => edit(vendorId, agreementId, body, actor, false),
    /** What deleting the agreement would do, without changing anything (no reason needed yet). */
    previewDelete: (vendorId, agreementId, actor) => del(vendorId, agreementId, { reason: "Preview only" }, actor, true),
    /** Deletes the agreement (body.reason) and everything that follows from it, all or nothing. */
    remove: (vendorId, agreementId, body, actor) => del(vendorId, agreementId, body || {}, actor, false),
  };
};

module.exports = { createAgreementEdit };
