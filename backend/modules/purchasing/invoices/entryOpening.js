"use strict";

// Opening invoice entry in Purchasing (Release 4, cutover B3, stage S5). One step moves five write types from the
// Invoice Tracker's routes (`legacy_route`) to the services:
//   invoice.header_lines, invoice.shipment_tracking, invoice.archive   → InvoiceService
//   vendor.master                                                      → VendorService
//   documents.proofs_attachments                                       → DocumentService
// Both screens keep working (decision R4-1 A): the Invoice Tracker's routes already save through these services, and
// from the opening on the services apply Release 4's rules (R4-3 archive refusal, R4-4 locks after receiving, the
// vendor duplicate check, files in private storage, the audit trail).
//
// - plan() only reads; it is the dry-run report. Blockers: the payment move hasn't run; a write type is missing or
//   owned by something other than the Invoice Tracker (someone changed it by hand), or only some of the five moved;
//   old files not copied into private storage yet (copy-invoice-files.js, R4-5); a control check fails.
// - apply() needs the owner's approval reference and a reason, refuses while there are blockers, and moves the five
//   in one transaction with audit rows and an event. Forward only: there is no command to close it again. Running it
//   again after it succeeded changes nothing.
// - verify() only reads: the five are owned by the services, no old file lacks its copy, the control checks pass.
//
// Who may add, edit and archive invoices in Purchasing is separate: the permissions purchasingInvoices.create, .edit
// and .archive are granted to nobody, and admins pass every permission check (decision R4-2 A).

const { httpError, recordEvent } = require("../shared/db");
const { pendingCopies, staleCopies, notCopiedRefs } = require("./legacyFiles");

const WRITE_TYPES = Object.freeze([
  "invoice.header_lines",
  "invoice.shipment_tracking",
  "invoice.archive",
  "vendor.master",
  "documents.proofs_attachments",
]);
const PAYMENT_TYPES = ["payments.record", "invoice.due_dates", "invoice.payment_status_fields"];
const STAGE = "S5";
const OPEN_ACTOR = Object.freeze({ id: null, role: "admin", name: "invoice entry opening" });

const select = async (sequelize, sql, replacements, transaction) => (await sequelize.query(sql, { replacements, transaction }))[0];

const plan = async (sequelize, { transaction = null, query = null, today = null } = {}) => {
  const rows = await select(
    sequelize,
    "SELECT writeType, owner, stage, approvalRef FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType",
    { types: [...WRITE_TYPES, ...PAYMENT_TYPES] },
    transaction
  );
  const byType = new Map(rows.map((r) => [r.writeType, r]));
  const authority = WRITE_TYPES.map((t) => {
    const r = byType.get(t);
    return { writeType: t, owner: r ? r.owner : null, stage: r ? r.stage : null, approvalRef: r ? r.approvalRef || null : null };
  });
  const opened = authority.every((a) => a.owner === "service");
  const paymentsMoved = PAYMENT_TYPES.every((t) => byType.get(t) && byType.get(t).owner === "service");
  const pending = await pendingCopies(sequelize, { transaction });
  const stale = await staleCopies(sequelize, { transaction });
  const files = {
    pending: pending.length,
    pendingInvoiceFiles: pending.filter((f) => f.kind === "vendor_invoice").length,
    pendingProofs: pending.filter((f) => f.kind === "payment_proof").length,
    stale: stale.length,
    notCopied: (await notCopiedRefs(sequelize, { transaction })).size,
    examples: pending.slice(0, 5).map((f) => f.legacyRef),
  };

  const blockers = [];
  if (!opened) {
    authority.forEach((a) => {
      if (!a.owner) blockers.push(`No write-authority row for ${a.writeType}. Run the migrations.`);
      else if (a.owner === "service") blockers.push(`${a.writeType} already moved to Purchasing on its own. Find out who changed it before opening.`);
      else if (a.owner !== "legacy_route") blockers.push(`${a.writeType} is owned by "${a.owner}", not the Invoice Tracker. Find out who changed it before opening.`);
    });
    if (!paymentsMoved) blockers.push("The payment move hasn't run. Payments must be recorded in Purchasing first.");
    if (files.pending) {
      blockers.push(
        `${files.pending} old file(s) are not copied into private storage yet (${files.pendingInvoiceFiles} invoice file(s), ${files.pendingProofs} payment proof(s)). Run copy-invoice-files.js --apply first.`
      );
    }
    if (files.stale) {
      blockers.push(`${files.stale} copied file(s) were removed or replaced in the Invoice Tracker since. Run copy-invoice-files.js --apply again.`);
    }
  }
  let controls = null;
  if (query) {
    const c = await query.controls({ ...(today ? { today } : {}), transaction });
    controls = { ok: c.ok, failed: c.checks.filter((x) => !x.ok).map((x) => ({ key: x.key, name: x.name, detail: x.detail })), count: c.checks.length };
    if (!opened) controls.failed.forEach((x) => blockers.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return { writeTypes: WRITE_TYPES, stage: STAGE, opened, authority, paymentsMoved, files, controls, blockers };
};

/** After opening (or any time later), read-only: a list of problems, empty when all is well. */
const verify = async (sequelize, { transaction = null, query = null, today = null } = {}) => {
  const problems = [];
  const rows = await select(sequelize, "SELECT writeType, owner FROM purchasingAuthority WHERE writeType IN (:types)", { types: WRITE_TYPES }, transaction);
  const byType = new Map(rows.map((r) => [r.writeType, r.owner]));
  WRITE_TYPES.forEach((t) => {
    if (byType.get(t) !== "service") problems.push(`${t} is not owned by Purchasing`);
  });
  const pending = await pendingCopies(sequelize, { transaction });
  if (pending.length) problems.push(`${pending.length} old file(s) have no copy in private storage (first: ${pending[0].legacyRef})`);
  if (query) {
    const c = await query.controls({ ...(today ? { today } : {}), transaction });
    c.checks.filter((x) => !x.ok).forEach((x) => problems.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return problems;
};

/**
 * Opens invoice entry. `authority` is the write-authority registry; `query` the ledger reads (control checks).
 * Refuses without an approval reference and a reason, and while the plan has blockers.
 */
const apply = async (sequelize, { authority, query = null, approvalRef, reason, actor = OPEN_ACTOR, today = null }) => {
  const ref = String(approvalRef || "").trim();
  if (!ref) throw httpError(400, "Opening invoice entry needs the owner's approval reference.", "approval_required");
  const why = String(reason || "").trim();
  if (why.length < 5) throw httpError(400, "Opening invoice entry needs a reason of at least 5 characters.", "reason_required");

  const first = await plan(sequelize, { today });
  if (first.opened) return { applied: false, alreadyOpen: true, problems: await verify(sequelize, { query, today }) };

  return sequelize.transaction(async (transaction) => {
    // The authority rows are the lock: a second run waits here and then finds them open.
    await select(sequelize, "SELECT writeType FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType FOR UPDATE", { types: WRITE_TYPES }, transaction);
    const p = await plan(sequelize, { transaction, query, today });
    if (p.opened) throw httpError(409, "Invoice entry was opened while this was starting. Nothing was changed.", "already_open");
    if (p.blockers.length) {
      throw httpError(409, `${p.blockers.length} problem(s) must be fixed before opening. Nothing was changed.`, "opening_blocked", p.blockers);
    }
    for (const writeType of WRITE_TYPES) {
      // eslint-disable-next-line no-await-in-loop
      await authority.transfer(writeType, { to: "service", stage: STAGE, approvalRef: ref, reason: why, transaction }, actor);
    }
    const problems = await verify(sequelize, { transaction, query, today });
    if (problems.length) {
      throw httpError(409, `The opening didn't check out (${problems.length} problem(s)). Nothing was changed.`, "opening_verification_failed", problems);
    }
    await recordEvent(sequelize, transaction, {
      userId: actor.id,
      action: "invoice_entry.opened",
      entityType: "authority",
      entityId: "invoice_entry",
      before: Object.fromEntries(p.authority.map((a) => [a.writeType, { owner: a.owner, stage: a.stage }])),
      after: { writeTypes: WRITE_TYPES, owner: "service", stage: STAGE, approvalRef: ref },
      reason: why,
    });
    return { applied: true, alreadyOpen: false, writeTypes: WRITE_TYPES, stage: STAGE, approvalRef: ref };
  });
};

module.exports = { plan, apply, verify, WRITE_TYPES, STAGE };
