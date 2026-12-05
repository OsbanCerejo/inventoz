"use strict";

// The compatibility projection (addendum §24.5, ADR 015): once the payment move has run, the Invoice Tracker's
// legacy payment fields are derived from the ledger and written by the ledger, in the same transaction as the
// ledger write that changed them. Before the move this writes nothing: the Invoice Tracker still owns those
// fields.
//
//   Nothing open                  -> paid     paymentDate = last application date
//   Partly paid or credited       -> partial  partialPaymentAmount = applied total, paymentDueBy = earliest open due
//   Unpaid, has a due date        -> credit   paymentDueBy = earliest open due date
//   Unpaid, no due date           -> unpaid
//   No balance ($0, nothing paid) -> no change: the ledger has nothing to say about an invoice without priced
//                                    lines, so the Invoice Tracker keeps what it shows (the Nov 30 copy has 40 such
//                                    invoices, 20 marked paid and 20 unpaid), and the Invoice Tracker can still set
//                                    them (writeNoBalance). Once its total is above zero the rules above apply.
//
// Every ledger command locks the invoices it changes (core.lockInvoices). Those invoices are remembered per
// transaction here and projected just before the command commits. The write increments paymentProjectionSeq,
// which the database guard (migration 060) requires for any change to these fields.

const { toDecimal } = require("../shared/money");
const { httpError } = require("../shared/db");

const touched = new WeakMap();

/** Remembers invoices a command locked, so they are projected before it commits. */
const touch = (transaction, ids) => {
  if (!transaction || !ids || !ids.length) return;
  if (!touched.has(transaction)) touched.set(transaction, new Set());
  const set = touched.get(transaction);
  ids.forEach((id) => set.add(Number(id)));
};

const touchedIn = (transaction) => [...(touched.get(transaction) || [])].sort((a, b) => a - b);

const cents = (v) => (v === null || v === undefined ? 0 : Math.round(Number(v) * 100));

/** The four legacy fields as the ledger state implies them (pure); null when the ledger has no opinion. */
const projectLegacy = ({ obligationCents, appliedCents, openCents, earliestOpenDue, lastAppliedOn }) => {
  if (obligationCents === 0 && appliedCents === 0) return null;
  if (openCents <= 0) {
    return { paymentStatus: "paid", paymentDate: lastAppliedOn || null, paymentDueBy: null, partialPaymentAmountCents: null };
  }
  if (appliedCents > 0) {
    return { paymentStatus: "partial", paymentDate: null, paymentDueBy: earliestOpenDue || null, partialPaymentAmountCents: appliedCents };
  }
  if (earliestOpenDue) return { paymentStatus: "credit", paymentDate: null, paymentDueBy: earliestOpenDue, partialPaymentAmountCents: null };
  return { paymentStatus: "unpaid", paymentDate: null, paymentDueBy: null, partialPaymentAmountCents: null };
};

const q = async (sequelize, sql, replacements, transaction) => {
  const [rows] = await sequelize.query(sql, { replacements, transaction });
  return rows;
};

/** True once the legacy payment fields belong to the ledger (the payment move ran). */
const isMoved = async (sequelize, transaction) => {
  const rows = await q(
    sequelize,
    "SELECT owner FROM purchasingAuthority WHERE writeType = 'invoice.payment_status_fields'",
    {},
    transaction
  );
  return rows.length > 0 && rows[0].owner === "service";
};

/** Ledger state per scheduled invoice: totals, earliest open due date and last application date. */
const ledgerStates = async (sequelize, transaction, invoiceIds) => {
  if (!invoiceIds.length) return new Map();
  const lines = await q(
    sequelize,
    `SELECT o.id, o.invoiceId, o.amount, DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate,
            COALESCE((SELECT SUM(a.amount) FROM vendorApplications a WHERE a.obligationId = o.id AND a.status = 'active'), 0) AS applied
       FROM invoiceObligations o JOIN invoiceTerms t ON t.invoiceId = o.invoiceId
      WHERE o.invoiceId IN (:ids) AND o.status = 'active'`,
    { ids: invoiceIds },
    transaction
  );
  const scheduled = await q(sequelize, "SELECT invoiceId FROM invoiceTerms WHERE invoiceId IN (:ids)", { ids: invoiceIds }, transaction);
  const last = await q(
    sequelize,
    `SELECT invoiceId, DATE_FORMAT(MAX(appliedOn), '%Y-%m-%d') AS lastOn FROM vendorApplications
      WHERE invoiceId IN (:ids) AND status = 'active' GROUP BY invoiceId`,
    { ids: invoiceIds },
    transaction
  );
  const lastBy = new Map(last.map((r) => [Number(r.invoiceId), r.lastOn]));
  const states = new Map(
    scheduled.map((s) => [Number(s.invoiceId), { obligationCents: 0, appliedCents: 0, openCents: 0, earliestOpenDue: null, lastAppliedOn: lastBy.get(Number(s.invoiceId)) || null }])
  );
  lines.forEach((l) => {
    const st = states.get(Number(l.invoiceId));
    const amount = cents(l.amount);
    const applied = cents(l.applied);
    st.obligationCents += amount;
    st.appliedCents += applied;
    st.openCents += amount - applied;
    if (amount - applied > 0 && l.dueDate && (!st.earliestOpenDue || l.dueDate < st.earliestOpenDue)) st.earliestOpenDue = l.dueDate;
  });
  return states;
};

const sameMoney = (a, b) => (a === null || a === undefined ? null : cents(a)) === (b === null || b === undefined ? null : b);

/**
 * Writes the projection for the given invoices when the move has run and the fields differ. Returns what was
 * written: [{ invoiceId, before, after }]. Unscheduled invoices are left alone.
 */
const projectInvoices = async (sequelize, transaction, invoiceIds, { now = () => new Date(), force = false } = {}) => {
  const ids = [...new Set(invoiceIds.map(Number))].sort((a, b) => a - b);
  if (!ids.length) return [];
  if (!force && !(await isMoved(sequelize, transaction))) return [];
  const states = await ledgerStates(sequelize, transaction, ids);
  if (!states.size) return [];
  const current = await q(
    sequelize,
    `SELECT id, vendorId, paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate,
            DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy, partialPaymentAmount
       FROM invoiceTrackerInvoices WHERE id IN (:ids) ORDER BY id`,
    { ids: [...states.keys()] },
    transaction
  );
  const written = [];
  for (const inv of current) {
    const p = projectLegacy(states.get(Number(inv.id)));
    if (!p) continue;
    const same =
      inv.paymentStatus === p.paymentStatus &&
      (inv.paymentDate || null) === p.paymentDate &&
      (inv.paymentDueBy || null) === p.paymentDueBy &&
      sameMoney(inv.partialPaymentAmount, p.partialPaymentAmountCents);
    if (same) continue;
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `UPDATE invoiceTrackerInvoices
          SET paymentStatus = :status, paymentDate = :paymentDate, paymentDueBy = :dueBy, partialPaymentAmount = :partial,
              paymentProjectionSeq = paymentProjectionSeq + 1, paymentProjectedAt = CAST(:now AS DATETIME(3)),
              updatedAt = GREATEST(CAST(:now AS DATETIME(3)), updatedAt + INTERVAL 1000 MICROSECOND)
        WHERE id = :id`,
      {
        replacements: {
          id: inv.id,
          status: p.paymentStatus,
          paymentDate: p.paymentDate,
          dueBy: p.paymentDueBy,
          partial: p.partialPaymentAmountCents === null ? null : toDecimal(p.partialPaymentAmountCents),
          now: now(),
        },
        transaction,
      }
    );
    written.push({
      invoiceId: Number(inv.id),
      vendorId: inv.vendorId === null ? null : Number(inv.vendorId),
      before: {
        paymentStatus: inv.paymentStatus,
        paymentDate: inv.paymentDate || null,
        paymentDueBy: inv.paymentDueBy || null,
        partialPaymentAmountCents: inv.partialPaymentAmount === null || inv.partialPaymentAmount === undefined ? null : cents(inv.partialPaymentAmount),
      },
      after: { paymentStatus: p.paymentStatus, paymentDate: p.paymentDate, paymentDueBy: p.paymentDueBy, partialPaymentAmountCents: p.partialPaymentAmountCents },
    });
  }
  return written;
};

/** Projects every invoice the transaction's commands locked. */
const projectTouched = async (sequelize, transaction, options) => {
  const ids = touchedIn(transaction);
  touched.delete(transaction);
  return projectInvoices(sequelize, transaction, ids, options);
};

/**
 * An invoice with no balance ($0 total, nothing paid): the ledger has nothing to say about it (the rule above),
 * so after the move the Invoice Tracker still sets its four fields as before, through here so the guard's
 * sequence rule holds. The caller holds the invoice's lock and has checked its total is $0; this refuses if the
 * ledger has anything on it. Returns { before, after }, or null when nothing changed.
 */
const writeNoBalance = async (sequelize, transaction, invoiceId, fields, { now = () => new Date() } = {}) => {
  const id = Number(invoiceId);
  const state = (await ledgerStates(sequelize, transaction, [id])).get(id);
  if (state && (state.obligationCents !== 0 || state.appliedCents !== 0)) {
    throw httpError(409, "This invoice has a balance in Purchasing, so its payment status follows its payments there.", "has_balance");
  }
  const [inv] = await q(
    sequelize,
    `SELECT id, paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate,
            DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy, partialPaymentAmount
       FROM invoiceTrackerInvoices WHERE id = :id`,
    { id },
    transaction
  );
  if (!inv) throw httpError(404, "Invoice not found", "invoice_not_found");
  const after = {
    paymentStatus: fields.paymentStatus,
    paymentDate: fields.paymentDate || null,
    paymentDueBy: fields.paymentDueBy || null,
    partialPaymentAmountCents: fields.partialPaymentAmountCents === null || fields.partialPaymentAmountCents === undefined ? null : fields.partialPaymentAmountCents,
  };
  const before = {
    paymentStatus: inv.paymentStatus,
    paymentDate: inv.paymentDate || null,
    paymentDueBy: inv.paymentDueBy || null,
    partialPaymentAmountCents: inv.partialPaymentAmount === null || inv.partialPaymentAmount === undefined ? null : cents(inv.partialPaymentAmount),
  };
  if (
    before.paymentStatus === after.paymentStatus &&
    before.paymentDate === after.paymentDate &&
    before.paymentDueBy === after.paymentDueBy &&
    before.partialPaymentAmountCents === after.partialPaymentAmountCents
  ) {
    return null;
  }
  await sequelize.query(
    `UPDATE invoiceTrackerInvoices
        SET paymentStatus = :status, paymentDate = :paymentDate, paymentDueBy = :dueBy, partialPaymentAmount = :partial,
            paymentProjectionSeq = paymentProjectionSeq + 1, paymentProjectedAt = CAST(:now AS DATETIME(3)),
            updatedAt = GREATEST(CAST(:now AS DATETIME(3)), updatedAt + INTERVAL 1000 MICROSECOND)
      WHERE id = :id`,
    {
      replacements: {
        id,
        status: after.paymentStatus,
        paymentDate: after.paymentDate,
        dueBy: after.paymentDueBy,
        partial: after.partialPaymentAmountCents === null ? null : toDecimal(after.partialPaymentAmountCents),
        now: now(),
      },
      transaction,
    }
  );
  return { before, after };
};

module.exports = { touch, touchedIn, projectLegacy, projectInvoices, projectTouched, isMoved, ledgerStates, writeNoBalance };
