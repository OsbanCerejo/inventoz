"use strict";

// The Invoice Tracker as a client of the ledger after the payment move (Release 2, parts 3–4; addendum §24.3).
// Its routes call these inside their own transaction, so the invoice save and the ledger write commit or roll back
// together, and the projection (projection.js) writes the invoice's payment fields before the commit.
//
// Before the move, paymentsMoved() is false and the routes keep their old behaviour; nothing else here is called.
//
// Rules (RELEASE-2.md):
// - "Add Payment" and "Mark paid" post ledger payments to the one invoice. A retry with the same request id
//   replays instead of paying twice.
// - A new invoice entered as paid or partly paid gets its schedule and that payment in the same save.
// - Payment dates can't be after today (a future date would break the as-of reports).
// - Cancelling a payment is done in Purchasing by people with the payments-reverse permission (decision R2-1 B).
// - A vendor change is refused once the invoice has payments: they belong to the old vendor. Without payments,
//   the database moves the schedule to the new vendor itself (ON UPDATE CASCADE, migration 020); due dates stay.
// - The schedule follows the invoice total and its received date.
// - An invoice with no balance ($0 total, nothing paid) keeps the Invoice Tracker's own payment status, set as
//   before the move (the ledger has nothing to say about it).
//
// Lock order is the ledger's (ADR 003): the vendor rows first, then the invoice. lockForEdit() takes them at the
// start of a route, before anything else is written.

const crypto = require("crypto");
const { createLedger } = require("./public");
const { select, cents, invoiceTotals } = require("./core");
const { writeNoBalance, isMoved } = require("./projection");
const { todayNY, isDate } = require("./dates");
const { httpError } = require("../shared/db");
const { toDecimal } = require("../shared/money");

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const LEGACY_ROW = /partial-payment row (\d+)/;
const NOTE_MAX = 500;

const createInvoiceTrackerAdapter = ({ sequelize, authority, today = () => todayNY(), clock = null }) => {
  const ledger = createLedger({ sequelize, authority, today, ...(clock ? { clock } : {}) });
  const now = clock || (() => new Date());
  const q = (sql, replacements, transaction) => select(sequelize, sql, replacements, transaction);
  const dollars = (c) => `$${toDecimal(c)}`;

  /**
   * True once the payment move has run. The same signal as the projection and the database guard on the payment
   * fields (`invoice.payment_status_fields` owned by Purchasing; only the move transfers it, together with
   * `payments.record`), so the Invoice Tracker, the projection and the guard always agree. Exact (no cache): read in
   * the caller's transaction when given.
   */
  const paymentsMoved = async (transaction = null) => {
    try {
      return await isMoved(sequelize, transaction);
    } catch (error) {
      const code = error?.parent?.code || error?.original?.code;
      if (code === "ER_NO_SUCH_TABLE") return false; // Purchasing migrations not applied: the old behaviour applies.
      throw error;
    }
  };

  const requestIdOf = (value, prefix) => {
    const v = value === undefined || value === null ? "" : String(value).trim();
    if (v && !REQUEST_ID.test(v)) throw httpError(400, "The request id must be 8–64 letters, digits, - or _.", "bad_request_id");
    return v || `${prefix}-${crypto.randomUUID()}`;
  };

  const paymentDateOf = (value, { required = true } = {}) => {
    const v = value === undefined || value === null ? "" : String(value).trim();
    if (!v) {
      if (required) throw httpError(400, "Payment date is required and must be in YYYY-MM-DD format", "payment_date_required");
      return today();
    }
    if (!isDate(v)) throw httpError(400, "Payment date is required and must be in YYYY-MM-DD format", "bad_date");
    if (v > today()) throw httpError(400, "A payment can't be dated after today.", "future_date");
    return v;
  };

  const noteOf = (value) => {
    const v = value === undefined || value === null ? "" : String(value).trim();
    return v ? v.slice(0, NOTE_MAX) : null;
  };

  const invoiceRow = async (invoiceId, transaction) => {
    const [row] = await q("SELECT id, vendorId, invoiceNumber FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId }, transaction);
    if (!row) throw httpError(404, "Invoice not found", "invoice_not_found");
    return row;
  };

  /**
   * Locks in the ledger's order: the invoice's vendor (and any other vendor the edit names), then the invoice.
   * Call first in a route's transaction. Returns the invoice's vendor id, or null when the invoice doesn't exist.
   */
  const lockForEdit = async ({ invoiceId, vendorIds = [] }, transaction) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const [peek] = await q("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId }, transaction);
      if (!peek) return null;
      const ids = [...new Set([peek.vendorId, ...vendorIds].filter((v) => Number.isInteger(Number(v)) && Number(v) > 0).map(Number))].sort((a, b) => a - b);
      // eslint-disable-next-line no-await-in-loop
      if (ids.length) await q("SELECT id FROM invoiceTrackerVendors WHERE id IN (:ids) ORDER BY id FOR UPDATE", { ids }, transaction);
      // eslint-disable-next-line no-await-in-loop
      const [locked] = await q("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id FOR UPDATE", { id: invoiceId }, transaction);
      if (!locked) return null;
      if (Number(locked.vendorId) === Number(peek.vendorId)) return locked.vendorId;
    }
    throw httpError(409, "The invoice changed while this was saving. Try again.", "invoice_changed");
  };

  const isScheduled = async (invoiceId, transaction) =>
    (await q("SELECT invoiceId FROM invoiceTerms WHERE invoiceId = :id", { id: invoiceId }, transaction)).length > 0;

  /**
   * Gives the invoice its schedule if it has none (an invoice saved by an older build after the move). A typed due
   * date that the vendor's terms don't give needs the person's choice (R2-4): refused with due_date_choice_needed
   * until the save sends `dueDateChoice`.
   */
  const ensureScheduled = async (l, invoiceId, actor, transaction, dueDateChoice = null) => {
    if (await isScheduled(invoiceId, transaction)) return false;
    await l.captureTerms({ requestId: requestIdOf(null, `it-${invoiceId}-terms`), invoiceId, dueDateChoice }, actor);
    return true;
  };

  /**
   * Due dates out of step with the invoice's dates: worked out from an order or received date the invoice no longer has
   * (changed before Dec 11, when a changed date didn't move them), or a deposit, a prepaid amount or a part over the credit
   * limit not on the order date. Saving the invoice then puts them in step (ledger syncBasisDate).
   */
  const datesBehind = async (invoiceId, transaction) => {
    const [row] = await q(
      `SELECT DATE_FORMAT(t.basisDate, '%Y-%m-%d') AS basisDate,
              JSON_UNQUOTE(JSON_EXTRACT(t.termsJson, '$.type')) AS type, JSON_UNQUOTE(JSON_EXTRACT(t.termsJson, '$.basis')) AS basis,
              DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate,
              (SELECT COUNT(*) FROM invoiceObligations o
                WHERE o.invoiceId = t.invoiceId AND o.status = 'active' AND o.dueDate IS NOT NULL AND o.dueDate <> i.orderDate
                  AND o.amount > COALESCE((SELECT SUM(a.amount) FROM vendorApplications a WHERE a.obligationId = o.id AND a.status = 'active'), 0)
                  AND (o.dueDateSource = 'credit_limit'
                       OR (o.dueDateSource = 'terms' AND (o.kind = 'deposit' OR JSON_UNQUOTE(JSON_EXTRACT(t.termsJson, '$.type')) = 'prepaid')))) AS offOrderDate
         FROM invoiceTerms t JOIN invoiceTrackerInvoices i ON i.id = t.invoiceId WHERE t.invoiceId = :id`,
      { id: invoiceId },
      transaction
    );
    if (!row) return false;
    if (Number(row.offOrderDate) > 0) return true;
    if (!["net", "due_on_receipt", "installments", "deposit_balance"].includes(row.type) || !row.basisDate) return false;
    const now = row.basis === "received_date" ? row.receivedDate : row.basis === "ship_date" ? null : row.orderDate;
    return Boolean(now && now !== row.basisDate);
  };

  const summaryOf = async (invoiceId, transaction) => {
    const s = await ledger.query.invoiceSummary(invoiceId, { transaction });
    return s && s.scheduled ? s : null;
  };

  const totalCentsOf = async (invoiceId, transaction) => (await invoiceTotals(sequelize, [invoiceId], transaction)).get(Number(invoiceId)) || 0;

  // Credit-limit plan rule 4: a payment entered in the Invoice Tracker is for that invoice by nature, so it stays there
  // even for a vendor whose money otherwise goes oldest first (the ledger keeps the reason only while that rule is on).
  const pay = async (l, { invoiceId, vendorId, amountCents, date, note, requestId, markedPaid = false }, actor) =>
    l.recordPayment(
      {
        requestId,
        vendorId,
        amountCents,
        date,
        reference: "Invoice Tracker",
        ...(note ? { note } : {}),
        allocations: [{ invoiceId, amountCents }],
        thisInvoiceOnly: true,
        pinReason: markedPaid ? "Marked paid in the Invoice Tracker" : "Entered in the Invoice Tracker",
      },
      actor
    );

  /** "Add Payment": one payment for this invoice. The messages are the Invoice Tracker's own. */
  const recordPayment = async ({ invoiceId, amountCents, date, note, requestId }, actor, transaction) => {
    const inv = await invoiceRow(invoiceId, transaction);
    const id = requestIdOf(requestId, "it-pay");
    const paymentDate = paymentDateOf(date);
    const l = ledger.within(transaction);
    await ensureScheduled(l, invoiceId, actor, transaction);
    const s = await summaryOf(invoiceId, transaction);
    const replay = (await q("SELECT requestId FROM purchasingRequests WHERE requestId = :id", { id }, transaction)).length > 0;
    if (!replay) {
      // A retry with the same request id replays the first answer below, even though nothing is open any more.
      if (!s || s.openCents <= 0) throw httpError(400, "Cannot add payments to an already paid invoice", "nothing_open");
      if (amountCents > s.openCents) {
        throw httpError(
          400,
          `Payment would exceed invoice total. Paid so far: ${dollars(s.appliedCents)}, invoice total: ${dollars(s.scheduledCents)}`,
          "exceeds_open"
        );
      }
    }
    return pay(l, { invoiceId, vendorId: inv.vendorId, amountCents, date: paymentDate, note: noteOf(note), requestId: id }, actor);
  };

  /** "Mark paid": pays what is open on the invoice, on the given date. */
  const markPaid = async ({ invoiceId, date, requestId }, actor, transaction) => {
    const inv = await invoiceRow(invoiceId, transaction);
    const id = requestIdOf(requestId, "it-paid");
    const paymentDate = paymentDateOf(date);
    const l = ledger.within(transaction);
    // A retry of a finished "Mark paid" returns its first answer. (Calling the ledger again would send a different
    // amount, the open amount being zero now, which the ledger refuses as a reused request id.)
    const [done] = await q("SELECT command, resultJson FROM purchasingRequests WHERE requestId = :id AND status = 'succeeded'", { id }, transaction);
    if (done) {
      if (done.command !== "ledger.recordPayment") throw httpError(409, "This request id was already used for a different action.", "request_id_reused");
      return { ...(typeof done.resultJson === "string" ? JSON.parse(done.resultJson) : done.resultJson), replayed: true };
    }
    await ensureScheduled(l, invoiceId, actor, transaction);
    const s = await summaryOf(invoiceId, transaction);
    const open = s ? s.openCents : 0;
    if (open <= 0) throw httpError(409, "Nothing is open on this invoice.", "nothing_open");
    return pay(l, { invoiceId, vendorId: inv.vendorId, amountCents: open, date: paymentDate, note: "Marked paid in the Invoice Tracker", requestId: id, markedPaid: true }, actor);
  };

  /** The four fields for an invoice with no balance, as the Invoice Tracker set them before the move. */
  const noBalanceFields = ({ paymentStatus, paymentDate, paymentDueBy, partialAmountCents }) => ({
    paymentStatus,
    paymentDueBy: paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy || null : null,
    paymentDate: paymentStatus === "paid" ? paymentDate || null : null,
    partialPaymentAmountCents: paymentStatus === "partial" ? partialAmountCents || 0 : null,
  });

  /**
   * A new invoice: its schedule, then the payment it was entered with (paid in full, or a first part). The route
   * inserts it as "credit" (typed due date) or "unpaid": the guard refuses a new invoice that is already paid.
   */
  const onCreated = async ({ invoiceId, paymentStatus, paymentDate, paymentDueBy, partialAmountCents, dueDateChoice = null }, actor, transaction) => {
    const inv = await invoiceRow(invoiceId, transaction);
    const l = ledger.within(transaction);
    // A typed due date the vendor's terms don't give: the person chooses (R2-4); without a choice the whole save is
    // refused (due_date_choice_needed, both dates in its details) and the screen asks.
    await l.captureTerms({ requestId: `it-${invoiceId}-terms`, invoiceId, dueDateChoice }, actor);
    const s = await summaryOf(invoiceId, transaction);
    if (!s || (s.scheduledCents === 0 && s.appliedCents === 0)) {
      // No balance: kept as entered, like before the move.
      await writeNoBalance(sequelize, transaction, invoiceId, noBalanceFields({ paymentStatus, paymentDate, paymentDueBy, partialAmountCents }), { now });
      return;
    }
    if (paymentStatus === "paid") {
      const date = paymentDateOf(paymentDate);
      await pay(l, { invoiceId, vendorId: inv.vendorId, amountCents: s.openCents, date, note: "Entered as paid in the Invoice Tracker", requestId: `it-${invoiceId}-paid` }, actor);
    } else if (paymentStatus === "partial" && partialAmountCents > 0) {
      // The first payment is dated with the date given for it, else the day it is entered (not the due date).
      const date = paymentDateOf(paymentDate, { required: false });
      await pay(l, { invoiceId, vendorId: inv.vendorId, amountCents: partialAmountCents, date, note: "First payment entered with the invoice", requestId: `it-${invoiceId}-first` }, actor);
    }
  };

  /**
   * Before an edit is written. A vendor change is refused once the invoice has payments; changed payment fields
   * are refused unless the invoice has no balance and keeps none (`newTotalCents` is the total after the edit).
   */
  const beforeEdit = async ({ invoiceId, vendorId, paymentChange = false, newTotalCents = null }, transaction) => {
    const inv = await invoiceRow(invoiceId, transaction);
    const [apps] = await q("SELECT COUNT(*) AS n FROM vendorApplications WHERE invoiceId = :id", { id: invoiceId }, transaction);
    const hasApplications = Number(apps.n) > 0;
    if (vendorId && Number(vendorId) !== Number(inv.vendorId) && hasApplications) {
      throw httpError(
        409,
        "This invoice has payments recorded under its vendor, so the vendor can't change. Ask someone with Purchasing access to cancel them first.",
        "vendor_has_payments"
      );
    }
    if (paymentChange) {
      const total = newTotalCents === null ? await totalCentsOf(invoiceId, transaction) : newTotalCents;
      if (total !== 0 || hasApplications) {
        const e = httpError(
          409,
          "Payments are recorded in Purchasing now. Use Add Payment or Mark paid here; due dates and cancelled payments are changed in Purchasing.",
          "payments_in_purchasing"
        );
        e.details = { purchasingInvoiceUrl: `/purchasing/invoices/${invoiceId}` };
        throw e;
      }
    }
  };

  /**
   * After an edit is written: the schedule follows the invoice's total and its received date (its vendor it follows
   * in the database); then an invoice with no balance gets the payment fields the edit asked for (`noBalance`).
   */
  const afterEdit = async ({ invoiceId, receivedDateChanged = false, noBalance = null, dueDateChoice = null }, actor, transaction) => {
    const l = ledger.within(transaction);
    if (!(await ensureScheduled(l, invoiceId, actor, transaction, dueDateChoice))) {
      const s = await ledger.query.invoiceSummary(invoiceId, { transaction });
      if (s && s.needsResync) {
        try {
          await l.syncInvoiceTotal({ requestId: requestIdOf(null, "it-total"), invoiceId }, actor);
        } catch (error) {
          if (error.code !== "below_applied") throw error;
          const e = httpError(
            409,
            `This invoice has ${dollars(error.details.appliedCents)} in payments, more than its new total ${dollars(error.details.totalCents)}. Ask someone with Purchasing access to cancel or move a payment first.`,
            "below_paid"
          );
          e.details = { ...error.details, purchasingInvoiceUrl: `/purchasing/invoices/${invoiceId}` };
          throw e;
        }
      }
      if (receivedDateChanged || (await datesBehind(invoiceId, transaction))) {
        await l.syncBasisDate({ requestId: requestIdOf(null, "it-basis"), invoiceId }, actor);
      }
    }
    if (noBalance) {
      if ((await totalCentsOf(invoiceId, transaction)) !== 0) {
        throw httpError(409, "Payments are recorded in Purchasing now.", "payments_in_purchasing");
      }
      await writeNoBalance(sequelize, transaction, invoiceId, noBalanceFields(noBalance), { now });
    }
  };

  /** An edit of the payment fields alone (an invoice past "pending"): allowed only for an invoice with no balance. */
  const setNoBalanceStatus = async ({ invoiceId, fields }, transaction) => {
    await beforeEdit({ invoiceId, paymentChange: true }, transaction);
    await writeNoBalance(sequelize, transaction, invoiceId, noBalanceFields(fields), { now });
  };

  /** Notes, author and entry time of the old payment-log rows the move brought over (legacy settlements). */
  const legacyRows = async (rows, transaction) => {
    const ids = [...new Set(rows.map((r) => (LEGACY_ROW.exec(r.note || "") || [])[1]).filter(Boolean).map(Number))];
    if (!ids.length) return new Map();
    const old = await q(
      `SELECT p.id, p.notes, p.createdBy, p.createdAt, u.name AS creatorName, u.username AS creatorUsername
         FROM invoiceTrackerPartialPayments p LEFT JOIN Users u ON u.id = p.createdBy WHERE p.id IN (:ids)`,
      { ids },
      transaction
    );
    return new Map(old.map((o) => [Number(o.id), o]));
  };

  /**
   * For the Invoice Tracker's invoice responses after the move: the payments from the ledger (with the old
   * payment log's notes for payments brought over), what was paid and what is open, whether the payment fields
   * can still be set here (no balance), and the link to the invoice in Purchasing. Null before the move.
   */
  const forInvoice = async (invoiceId, { transaction = null } = {}) => {
    if (!(await paymentsMoved(transaction))) return null;
    const rows = await q(
      `SELECT a.id, a.transactionId, a.amount, DATE_FORMAT(a.appliedOn, '%Y-%m-%d') AS appliedOn, a.status,
              DATE_FORMAT(a.reversedOn, '%Y-%m-%d') AS reversedOn, a.reversalReason, a.createdBy, a.createdAt,
              t.number, t.type, t.reason AS note, t.reference, u.name AS creatorName, u.username AS creatorUsername
         FROM vendorApplications a
         JOIN vendorTransactions t ON t.id = a.transactionId
         LEFT JOIN Users u ON u.id = a.createdBy
        WHERE a.invoiceId = :id
        ORDER BY a.appliedOn, a.id`,
      { id: invoiceId },
      transaction
    );
    const old = await legacyRows(rows.filter((r) => r.type === "legacy_settlement"), transaction);
    const s = await summaryOf(invoiceId, transaction);
    const totalCents = await totalCentsOf(invoiceId, transaction);
    const noBalance = totalCents === 0 && (!s || (s.scheduledCents === 0 && s.appliedCents === 0));
    return {
      scheduled: Boolean(s),
      noBalance,
      totalPaidCents: s ? s.appliedCents : 0,
      openCents: s ? s.openCents : totalCents,
      // Release 5.2: what the invoice is for (its typed bill total when there is one).
      totalCents,
      // Decision R2-5: a total that changed without the schedule (items added later) waits for someone in
      // Purchasing to decide; a difference they kept out of what is owed is shown, with nothing else changing.
      totalChangeCents: s && s.needsResync ? totalCents - s.keptCents - s.scheduledCents : null,
      keptCents: s ? s.keptCents : 0,
      // Release 3. Decision R3-1 B: a vendor credit counts toward the paid amount (so what is owed stays right) and
      // the invoice says how much of it is credit. Decision R3-2 B: what is on hold, and what can be paid now.
      creditCents: s ? s.appliedByType.creditCents : 0,
      heldCents: s ? s.heldCents : 0,
      payableNowCents: s ? s.payableNowCents : null,
      holdReasons: s ? [...new Set(s.holds.map((h) => h.reason))] : [],
      purchasingInvoiceUrl: `/purchasing/invoices/${invoiceId}`,
      payments: rows.map((r) => {
        const from = r.type === "legacy_settlement" ? old.get(Number((LEGACY_ROW.exec(r.note || "") || [])[1])) : null;
        return {
          id: r.id,
          transactionId: r.transactionId,
          number: r.number,
          type: r.type,
          amountCents: cents(r.amount),
          paymentDate: r.appliedOn,
          status: r.status,
          reversedOn: r.reversedOn,
          reversalReason: r.reversalReason,
          note: from ? from.notes || null : r.note || null,
          createdBy: from ? from.createdBy : r.createdBy,
          createdAt: from ? from.createdAt : r.createdAt,
          creatorName: from ? from.creatorName || from.creatorUsername || null : r.creatorName || r.creatorUsername || null,
          fromInvoiceTracker: r.type === "legacy_settlement",
          purchasingUrl: `/purchasing/payments/${r.transactionId}`,
        };
      }),
    };
  };

  return {
    paymentsMoved,
    lockForEdit,
    recordPayment,
    markPaid,
    onCreated,
    beforeEdit,
    afterEdit,
    setNoBalanceStatus,
    forInvoice,
  };
};

module.exports = { createInvoiceTrackerAdapter };
