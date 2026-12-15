"use strict";

// Editing a vendor agreement in place (Dec 14, the owner): one transaction for everything the edit changes.
// - The agreement itself (vendors/agreementService.update): its fields, and the end of the agreement before it when
//   its start date moves.
// - Payment terms: invoices still owing that use the vendor's terms follow them (ledger.followVendorTerms; the owner
//   chose "move open invoices"). The credit-limit rule runs after it, like after every ledger command.
// - A credit limit: the credit-limit rule runs for the vendor now (plan rule 10), all or nothing with the edit.
// The preview does exactly the same work and rolls it back, so it shows what saving does: the invoices whose open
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

  const run = async (vendorId, agreementId, body, actor, dryRun) => {
    let result = null;
    try {
      return await withTransaction(sequelize, async (transaction) => {
        await lockVendor(sequelize, transaction, vendorId);
        const before = await snapshot(transaction, vendorId);
        const edit = await agreements.update(vendorId, agreementId, body, actor, { transaction });
        const l = ledger.within(transaction);
        let followed = null;
        let creditLimit = null;
        if (edit.agreement.kind === "terms") {
          followed = await l.followVendorTerms({ requestId: requestIdFor("agr-terms"), vendorId, agreementIds: edit.agreementIds, reason: edit.reason }, actor);
        } else if (edit.agreement.kind === "credit_facility") {
          const r = await l.applyCreditRule({ requestId: requestIdFor("agr-credit"), vendorId }, actor);
          creditLimit = { ruleOn: !r.off, limitCents: r.limitCents ?? null, applied: r.applied || [], changed: r.changed || [] };
        }
        const after = await snapshot(transaction, vendorId);
        result = {
          preview: dryRun,
          agreement: edit.agreement,
          before: edit.before,
          changes: edit.changes,
          previousMoved: edit.previousMoved,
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

  return {
    /** What saving would do, without changing anything. */
    preview: (vendorId, agreementId, body, actor) => run(Number(vendorId), Number(agreementId), body || {}, actor, true),
    /** Saves the edit and everything that follows from it, all or nothing. */
    save: (vendorId, agreementId, body, actor) => run(Number(vendorId), Number(agreementId), body || {}, actor, false),
  };
};

module.exports = { createAgreementEdit };
