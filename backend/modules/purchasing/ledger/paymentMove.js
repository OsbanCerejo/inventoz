"use strict";

// The payment move (Release 2, bundle B1; addendum §24.6, ADR 006, 015, 016). One step, all or nothing:
//
//   1. every invoice gets a payment schedule: the Invoice Tracker's typed due date when it has one (kept as it
//      is, R2-4 proposal), else the vendor's terms on the order date, else one line with no due date;
//   2. what the Invoice Tracker says was paid becomes legacy settlements (legacy.js: one per active
//      partial-payment row, plus the rest of a "paid" invoice dated with its payment date). Never an invented
//      payment;
//   3. payments.record, invoice.due_dates and invoice.payment_status_fields move to Purchasing (stage S3), and
//      the first-record marker makes the move forward only;
//   4. the ledger's projection is written to the Invoice Tracker's four payment fields;
//   5. before committing, the result is checked against the plan: every invoice's fields equal what the plan
//      predicted, the settlements add up, every invoice with a total is scheduled, and the ledger's control
//      checks pass. Any difference rolls everything back.
//
// plan() only reads; it is the dry-run report. apply() runs the move in one transaction. A second apply after a
// successful one changes nothing.

const { Transaction } = require("sequelize");
const { cents, select, byDue, invoiceTotals, keptTotals, loadObligations } = require("./core");
const { deriveLegacy } = require("./legacy");
const termsLib = require("./terms");
const vendorTerms = require("./vendorTerms");
const { projectLegacy, projectInvoices } = require("./projection");
const { todayNY, nyDateOfStored } = require("./dates");
const { httpError, recordEvent } = require("../shared/db");

const MOVED_TYPES = ["payments.record", "invoice.due_dates", "invoice.payment_status_fields"];
const STAGE = "S3";
const FIELDS = ["paymentStatus", "paymentDate", "paymentDueBy", "partialPaymentAmountCents"];
const MOVE_ACTOR = Object.freeze({ id: null, role: "admin", name: "payment move" });

const fieldsOf = (inv) => ({
  paymentStatus: inv.paymentStatus,
  paymentDate: inv.paymentDate || null,
  paymentDueBy: inv.paymentDueBy || null,
  partialPaymentAmountCents: inv.partialPaymentAmount === null || inv.partialPaymentAmount === undefined ? null : cents(inv.partialPaymentAmount),
});
const changedFields = (before, after) => FIELDS.filter((k) => (before[k] ?? null) !== (after[k] ?? null));

/** Applies settlements to schedule lines in due order, as the ledger does (expandAllocations, no holds). */
const settle = (lines, settlements) => {
  const rows = lines.map((l) => ({ ...l })).sort(byDue);
  let overflow = 0;
  settlements.forEach((s) => {
    let left = s.amountCents;
    rows.forEach((r) => {
      const take = Math.min(left, Math.max(0, r.amountCents - r.appliedCents));
      r.appliedCents += take;
      left -= take;
    });
    overflow += left;
  });
  return { rows, overflow };
};

const INVOICE_SQL = `SELECT id, vendorId, vendorName, invoiceNumber, isArchived, paymentStatus, partialPaymentAmount,
        DATE_FORMAT(createdAt, '%Y-%m-%dT%H:%i:%s') AS createdAt,
        DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(receivedDate, '%Y-%m-%d') AS receivedDate,
        DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate
   FROM invoiceTrackerInvoices ORDER BY id`;

/**
 * The dry run: what the move would do to every invoice, without writing. Problems that would make the result
 * wrong are listed as blockers; apply() refuses while there are any.
 */
const plan = async (sequelize, { transaction = null, today = todayNY() } = {}) => {
  const q = (sql, r = {}) => select(sequelize, sql, r, transaction);
  const authority = await q(
    "SELECT writeType, owner, stage, approvalRef, firstNewRecordAt FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType",
    { types: MOVED_TYPES }
  );
  const moved = authority.length === MOVED_TYPES.length && authority.every((a) => a.owner === "service");
  const invoices = await q(INVOICE_SQL);
  const partialRows = await q(
    `SELECT id, invoiceId, amount, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, deletedAt,
            DATE_FORMAT(createdAt, '%Y-%m-%dT%H:%i:%s') AS createdAt
       FROM invoiceTrackerPartialPayments ORDER BY invoiceId, id`
  );
  const totals = await invoiceTotals(sequelize, null, transaction);
  // Differences someone kept out of what is owed (R2-5) need a schedule, so they exist only on scheduled invoices.
  const kept = await keptTotals(sequelize, null, transaction);
  const termRows = await q("SELECT invoiceId, termsJson FROM invoiceTerms");
  const scheduled = new Set(termRows.map((t) => Number(t.invoiceId)));
  const obligations = scheduled.size ? await loadObligations(sequelize, transaction, [...scheduled]) : [];
  const apps = await q(
    `SELECT invoiceId, COUNT(*) AS n, DATE_FORMAT(MAX(appliedOn), '%Y-%m-%d') AS lastOn
       FROM vendorApplications WHERE status = 'active' GROUP BY invoiceId`
  );
  const appsBy = new Map(apps.map((a) => [Number(a.invoiceId), a]));
  const [legacyNow] = await q("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM vendorTransactions WHERE type = 'legacy_settlement' AND status = 'posted'");
  const rowsBy = new Map();
  partialRows.forEach((r) => {
    if (!rowsBy.has(r.invoiceId)) rowsBy.set(r.invoiceId, []);
    rowsBy.get(r.invoiceId).push(r);
  });
  const linesBy = new Map();
  obligations.forEach((o) => {
    if (!linesBy.has(o.invoiceId)) linesBy.set(o.invoiceId, []);
    linesBy.get(o.invoiceId).push({ id: o.id, seq: o.seq, dueDate: o.dueDate, amountCents: o.amountCents, appliedCents: o.appliedCents });
  });

  const items = [];
  for (const inv of invoices) {
    const id = Number(inv.id);
    const totalCents = totals.get(id) || 0;
    const keptCents = kept.get(id) || 0;
    // What is owed on the invoice: its total less any difference kept out of it. A "paid" invoice was paid that.
    const owedCents = totalCents - keptCents;
    const rows = rowsBy.get(id) || [];
    const d = deriveLegacy(inv, owedCents, rows);
    const blockers = [];
    const notes = [];
    // An invoice created as "partial" in the Invoice Tracker gets its first payment row dated with the due date
    // (legacy.js flags it). The payment was made by the day it was entered, so that day is used instead; a
    // payment dated after the due date can't be right, and a future date would break the as-of reports.
    const first = d.flags.includes("first_payment_dated_with_due_date") ? [...rows].sort((a, b) => a.id - b.id)[0] : null;
    const settlements = d.proposedSettlements.map((s, i) => {
      if (first && s.source === `partial-payment row ${first.id}`) {
        // The New York day it was entered: stored at the app's fixed offset, it reads a day late after 11 PM in winter.
        const entered = nyDateOfStored(first.createdAt, sequelize.options.timezone) || String(first.createdAt).slice(0, 10);
        if (entered < s.date) {
          notes.push(`First payment ${s.amountCents / 100} dated ${entered}, the day it was entered, not the due date ${s.date}`);
          return { ...s, date: entered, n: i + 1 };
        }
      }
      return { ...s, date: s.date || today, n: i + 1 };
    });
    settlements
      .filter((s) => s.date > today)
      .forEach((s) => blockers.push(`A payment of ${s.amountCents / 100} is dated ${s.date}, after today. Correct its date in the Invoice Tracker first.`));
    if (!inv.vendorId) blockers.push("The invoice has no vendor. Choose its vendor in the Invoice Tracker first.");
    d.differences.filter((x) => !x.startsWith("status ")).forEach((x) => blockers.push(`The Invoice Tracker's payment record doesn't add up: ${x}. Correct it in the Invoice Tracker first.`));
    const existing = appsBy.get(id);
    if (existing && settlements.length) {
      blockers.push("Payments are recorded for this invoice in both the Invoice Tracker and Purchasing. Remove one of them first.");
    }

    let lines;
    let schedule;
    if (scheduled.has(id)) {
      lines = linesBy.get(id) || [];
      schedule = { source: "existing" };
      const scheduledCents = lines.reduce((s, l) => s + l.amountCents, 0);
      if (scheduledCents !== owedCents) {
        blockers.push(
          `Its payment schedule is for ${scheduledCents / 100} but the invoice total is ${totalCents / 100}${keptCents ? ` (${keptCents / 100} kept out of what is owed)` : ""}. Decide on the changed total on the invoice in Purchasing first.`
        );
      }
    } else {
      let chosen;
      let valid = null;
      let agreementId = null;
      if (inv.vendorId) {
        // eslint-disable-next-line no-await-in-loop
        const vt = await vendorTerms.getEffectiveTerms(sequelize, inv.vendorId, inv.orderDate, { transaction });
        if (vt) {
          try {
            valid = termsLib.validateTerms(vt.terms);
            agreementId = vt.agreementId;
          } catch (error) {
            blockers.push(`The vendor's terms agreement ${vt.agreementId} is invalid: ${error.message}`);
          }
        }
      }
      // Decision R2-4: a typed due date the vendor's terms don't give isn't settled by the move; a person chooses it
      // in Purchasing first ("Set up schedule" on the invoice), and the move then keeps that schedule.
      const conflict = valid ? termsLib.dueDateConflictOf(inv, valid) : null;
      if (conflict) {
        blockers.push(`Its due date needs a choice: ${termsLib.describeConflict(conflict)}. Choose it in Purchasing first (Set up schedule on the invoice).`);
        chosen = { terms: termsLib.legacyTerms(inv.paymentDueBy), source: "legacy_due_date" };
      } else if (valid) {
        chosen = { terms: valid, source: "vendor_default", agreementId };
        notes.push(`Due date from the vendor's terms: ${termsLib.describeTerms(chosen.terms)}`);
      } else if (inv.paymentDueBy) chosen = { terms: termsLib.legacyTerms(inv.paymentDueBy), source: "legacy_due_date" };
      else chosen = { terms: termsLib.NO_TERMS, source: "none" };
      schedule = { source: chosen.source };
      lines = termsLib.generateRows(inv, chosen.terms, totalCents).map((r, i) => ({ id: -(i + 1), seq: i + 1, dueDate: r.dueDate || null, amountCents: r.amountCents, appliedCents: 0 }));
    }

    const { rows: after, overflow } = settle(lines, settlements);
    if (overflow > 0) blockers.push(`The payments recorded in the Invoice Tracker are ${overflow / 100} more than what is open.`);
    const obligationCents = after.reduce((s, l) => s + l.amountCents, 0);
    const appliedCents = after.reduce((s, l) => s + l.appliedCents, 0);
    const open = after.filter((l) => l.amountCents - l.appliedCents > 0);
    const lastDates = [...settlements.map((s) => s.date), existing ? existing.lastOn : null].filter(Boolean).sort();
    const projected = projectLegacy({
      obligationCents,
      appliedCents,
      openCents: obligationCents - appliedCents,
      earliestOpenDue: open.map((l) => l.dueDate).filter(Boolean).sort()[0] || null,
      lastAppliedOn: lastDates.pop() || null,
    });
    const before = fieldsOf(inv);
    const expected = projected
      ? { paymentStatus: projected.paymentStatus, paymentDate: projected.paymentDate, paymentDueBy: projected.paymentDueBy, partialPaymentAmountCents: projected.partialPaymentAmountCents }
      : before;
    items.push({
      invoiceId: id,
      invoiceNumber: inv.invoiceNumber,
      vendorId: inv.vendorId,
      vendorName: inv.vendorName,
      isArchived: Boolean(inv.isArchived),
      totalCents,
      ...(keptCents ? { keptCents } : {}),
      schedule,
      settlements,
      before,
      expected,
      changes: changedFields(before, expected),
      noBalance: !projected,
      blockers,
      notes: [...notes, ...d.flags.map((f) => `flag: ${f}`)],
    });
  }

  const tally = (list, key) => list.reduce((m, i) => ({ ...m, [i[key].paymentStatus]: (m[i[key].paymentStatus] || 0) + 1 }), {});
  const all = items.flatMap((i) => i.settlements);
  return {
    moved,
    authority: authority.map((a) => ({ writeType: a.writeType, owner: a.owner, stage: a.stage, approvalRef: a.approvalRef || null })),
    today,
    invoices: items.length,
    statusBefore: tally(items, "before"),
    statusAfter: tally(items, "expected"),
    toSchedule: items.filter((i) => i.schedule.source !== "existing").length,
    settlements: all.length,
    settlementCents: all.reduce((s, x) => s + x.amountCents, 0),
    existingLegacySettlements: { count: Number(legacyNow.n), cents: cents(legacyNow.total) },
    changed: items.filter((i) => i.changes.length).length,
    blocked: items.filter((i) => i.blockers.length).length,
    items,
  };
};

/** Checks after the move, inside its transaction (or later, read-only): returns a list of problems. */
const verify = async (sequelize, { transaction = null, expected = null, query = null, today = todayNY() } = {}) => {
  const q = (sql, r = {}) => select(sequelize, sql, r, transaction);
  const problems = [];
  const authority = await q("SELECT writeType, owner, stage FROM purchasingAuthority WHERE writeType IN (:types)", { types: MOVED_TYPES });
  MOVED_TYPES.forEach((t) => {
    const a = authority.find((x) => x.writeType === t);
    if (!a || a.owner !== "service") problems.push(`${t} is not owned by Purchasing`);
  });
  const totals = await invoiceTotals(sequelize, null, transaction);
  const unscheduled = await q("SELECT i.id, i.invoiceNumber FROM invoiceTrackerInvoices i LEFT JOIN invoiceTerms t ON t.invoiceId = i.id WHERE t.invoiceId IS NULL");
  unscheduled.filter((i) => (totals.get(Number(i.id)) || 0) > 0).forEach((i) => problems.push(`${i.invoiceNumber} has no payment schedule`));
  if (expected) {
    const now = await q(INVOICE_SQL);
    const byId = new Map(now.map((i) => [Number(i.id), fieldsOf(i)]));
    expected.items.forEach((item) => {
      const actual = byId.get(item.invoiceId);
      const diff = actual ? changedFields(item.expected, actual) : ["missing"];
      if (diff.length) {
        problems.push(
          `${item.invoiceNumber}: ${diff.map((k) => `${k} is ${JSON.stringify(actual ? actual[k] : null)}, planned ${JSON.stringify(item.expected[k])}`).join("; ")}`
        );
      }
    });
    const [s] = await q("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM vendorTransactions WHERE type = 'legacy_settlement' AND status = 'posted'");
    const wantN = expected.existingLegacySettlements.count + expected.settlements;
    const wantCents = expected.existingLegacySettlements.cents + expected.settlementCents;
    if (Number(s.n) !== wantN || cents(s.total) !== wantCents) {
      problems.push(`legacy settlements: ${s.n} for ${cents(s.total)} cents, planned ${wantN} for ${wantCents} cents`);
    }
  }
  if (query) {
    const c = await query.controls({ today, transaction });
    c.checks.filter((x) => !x.ok).forEach((x) => problems.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return problems;
};

/**
 * Runs the move. `ledger` is a ledger service (createLedgerService); `authority` the write-authority registry;
 * `query` the ledger reads (for the control checks). Refuses without an approval reference and a reason, while
 * the plan has blockers, and when the move has already run (then it only verifies).
 */
const apply = async (sequelize, { ledger, authority, query, approvalRef, reason, actor = MOVE_ACTOR, today = todayNY(), clock = () => new Date() }) => {
  const ref = String(approvalRef || "").trim();
  if (!ref) throw httpError(400, "The payment move needs the owner's approval reference.", "approval_required");
  const why = String(reason || "").trim();
  if (why.length < 5) throw httpError(400, "The payment move needs a reason of at least 5 characters.", "reason_required");

  const before = await plan(sequelize, { today });
  if (before.moved) {
    const problems = await verify(sequelize, { query, today });
    return { applied: false, alreadyMoved: true, problems };
  }

  return sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, async (transaction) => {
    // Lock protocol: vendors, then invoices, each in id order. Nothing else can change a payment meanwhile.
    await select(sequelize, "SELECT id FROM invoiceTrackerVendors ORDER BY id FOR UPDATE", {}, transaction);
    await select(sequelize, "SELECT id FROM invoiceTrackerInvoices ORDER BY id FOR UPDATE", {}, transaction);
    const p = await plan(sequelize, { transaction, today });
    if (p.moved) throw httpError(409, "The payment move ran while this was starting. Nothing was changed.", "already_moved");
    const blocked = p.items.filter((i) => i.blockers.length);
    if (blocked.length) {
      throw httpError(
        409,
        `${blocked.length} invoice(s) must be corrected before the payment move. Nothing was changed.`,
        "move_blocked",
        blocked.map((i) => ({ invoiceId: i.invoiceId, invoiceNumber: i.invoiceNumber, blockers: i.blockers }))
      );
    }

    const l = ledger.within(transaction);
    for (const item of p.items) {
      if (item.schedule.source !== "existing" && item.vendorId) {
        // eslint-disable-next-line no-await-in-loop
        await l.captureTerms({ requestId: `paymove-${item.invoiceId}-terms`, invoiceId: item.invoiceId }, actor);
      }
      for (const s of item.settlements) {
        // eslint-disable-next-line no-await-in-loop
        await l.recordLegacySettlement(
          {
            requestId: `paymove-${item.invoiceId}-s${s.n}`,
            invoiceId: item.invoiceId,
            amountCents: s.amountCents,
            date: s.date,
            originalStatus: item.before.paymentStatus,
            note: `${s.source}; approval ${ref}`,
          },
          actor
        );
      }
    }

    for (const writeType of MOVED_TYPES) {
      // eslint-disable-next-line no-await-in-loop
      await authority.transfer(writeType, { to: "service", stage: STAGE, approvalRef: ref, reason: why, transaction }, actor);
    }
    await authority.recordFirstNewRecord("payments.record", transaction);

    const projected = await projectInvoices(sequelize, transaction, p.items.map((i) => i.invoiceId), { now: clock });
    for (const x of projected) {
      // eslint-disable-next-line no-await-in-loop
      await recordEvent(sequelize, transaction, {
        userId: actor.id,
        action: "invoice.payment_fields_projected",
        entityType: "invoice",
        entityId: x.invoiceId,
        vendorId: x.vendorId,
        invoiceId: x.invoiceId,
        before: x.before,
        after: x.after,
        reason: `Payment move (approval ${ref})`,
      });
    }

    const problems = await verify(sequelize, { transaction, expected: p, query, today });
    if (problems.length) {
      throw httpError(409, `The payment move didn't match its plan (${problems.length} problem(s)). Nothing was changed.`, "move_verification_failed", problems);
    }
    const summary = {
      invoices: p.invoices,
      scheduled: p.toSchedule,
      settlements: p.settlements,
      settlementCents: p.settlementCents,
      fieldsChanged: projected.length,
      statusBefore: p.statusBefore,
      statusAfter: p.statusAfter,
    };
    await recordEvent(sequelize, transaction, {
      userId: actor.id,
      action: "payments.moved",
      entityType: "authority",
      entityId: "payments",
      after: { ...summary, writeTypes: MOVED_TYPES, stage: STAGE, approvalRef: ref },
      reason: why,
    });
    return { applied: true, alreadyMoved: false, summary, changes: projected };
  });
};

module.exports = { plan, apply, verify, MOVED_TYPES, STAGE };
