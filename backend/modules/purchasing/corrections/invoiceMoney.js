"use strict";

// What a corrected quantity or price does to the invoice's money (owner, Dec 19). The correction changes what the items
// add up to; this decides what follows, in the same transaction:
// - the invoice has a typed bill total: nothing owed changes, only the comparison with its items does;
// - it isn't paid in full: what is owed follows the new total, as after Edit invoice;
// - it is paid in full: it stays paid and the difference is kept out of what is owed (decision R2-5), unless the admin
//   says a higher total is owed. Payments and credits never move;
// - it was already waiting for someone to decide about a changed total: that question stays open, with the new total.
// Everything goes through the ledger's own commands, so the credit-limit rule and the Invoice Tracker's payment fields
// follow as after any other change.

const crypto = require("crypto");
const { httpError } = require("../shared/db");
const { toDecimal } = require("../shared/money");
const { billTotalView } = require("../shared/billTotal");
const { changedOpenLines } = require("../ledger/public");

const requestIdFor = (what) => `fix-${what}-${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
const dollars = (c) => `$${toDecimal(c)}`;

const createInvoiceMoney = ({ sequelize, ledger }) => {
  if (!ledger) throw new Error("createInvoiceMoney needs the ledger");

  /** The invoice's money as it is now, in the caller's transaction. */
  const read = async (transaction, invoice) => {
    const summary = await ledger.query.invoiceSummary(invoice.id, { transaction });
    const bill = await billTotalView(sequelize, invoice.id, { transaction });
    const scheduled = Boolean(summary.scheduled);
    return {
      totalCents: summary.totalCents,
      itemsCents: bill ? bill.itemsCents : summary.totalCents,
      billCents: bill ? bill.billCents : null,
      billState: bill ? bill.state : "none",
      scheduled,
      undecided: scheduled && summary.needsResync,
      paidCents: scheduled ? summary.appliedCents : 0,
      openCents: scheduled ? summary.openCents : null,
      // For what moves on the vendor's other invoices (the credit-limit rule).
      openLines: scheduled && invoice.vendorId ? await ledger.query.vendorOpenLines(invoice.vendorId, { transaction }) : null,
    };
  };

  const below = (error) => {
    const { appliedCents, totalCents } = error.details || {};
    return httpError(
      409,
      `This invoice has ${dollars(appliedCents)} paid on it, more than its new total ${dollars(totalCents)}. Move or cancel a payment first, then correct the line.`,
      "below_paid",
      error.details
    );
  };

  /**
   * After the invoice's items changed: what follows for what is owed. `owed`: the admin says a higher total on a paid
   * invoice is owed. Returns what the preview and the history show.
   */
  const settle = async (transaction, { invoice, before, owed = false, reason, actor }) => {
    const now = await read(transaction, invoice);
    const difference = now.totalCents - before.totalCents;
    const paidInFull = before.scheduled && before.openCents === 0 && before.paidCents > 0;
    const l = ledger.within(transaction);
    let outcome = "follows";
    if (difference === 0) outcome = "same";
    else if (!before.scheduled) outcome = "no_schedule";
    else if (before.undecided) outcome = "undecided";
    else if (paidInFull && !(owed && difference > 0)) outcome = "kept_paid";

    if (outcome === "kept_paid") {
      await l.keepTotalDifference(
        { requestId: requestIdFor("keep"), invoiceId: invoice.id, expectedTotalCents: now.totalCents, reason: `Correction: ${reason || "preview"}`.slice(0, 500) },
        actor
      );
    } else if (outcome === "follows") {
      try {
        await l.syncInvoiceTotal({ requestId: requestIdFor("total"), invoiceId: invoice.id }, actor);
      } catch (error) {
        throw error.code === "below_applied" ? below(error) : error;
      }
    }

    const after = outcome === "kept_paid" || outcome === "follows" ? await read(transaction, invoice) : now;
    const moved = before.openLines && after.openLines ? changedOpenLines(before.openLines, after.openLines) : [];
    return {
      outcome,
      // Paid in full before: the admin may say that a higher total is owed.
      paidInFull,
      differenceCents: difference,
      paidCents: before.paidCents,
      totalCents: { before: before.totalCents, after: after.totalCents },
      itemsCents: { before: before.itemsCents, after: after.itemsCents },
      openCents: { before: before.openCents, after: after.openCents },
      billCents: after.billCents,
      billState: { before: before.billState, after: after.billState },
      otherInvoices: moved.filter((i) => Number(i.invoiceId) !== Number(invoice.id)),
    };
  };

  return { read, settle };
};

module.exports = { createInvoiceMoney };
