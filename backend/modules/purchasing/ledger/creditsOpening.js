"use strict";

// Opening credits, refunds and holds in Purchasing (Release 3, roadmap R2.3, stage S4; ADR 016). One step:
// the write type `credits.refunds_holds` moves from `none` (nothing may write it) to the ledger service. Until then
// the routes answer "Credits, refunds and holds are not open in Purchasing yet. Nothing was saved."
//
// Unlike the payment move nothing is converted: the Invoice Tracker never recorded credits, refunds or holds, so
// there is no old data to bring over and no Invoice Tracker field changes. The step only checks and opens:
//
// - plan() only reads; it is the dry-run report. Blockers: the payment move hasn't run (credits are applied to
//   invoices through the same ledger, so payments must be recorded there first); the write type isn't `none`
//   (someone changed it by hand); credits, refunds or holds already exist although nothing could write them; a
//   control check fails.
// - apply() needs the owner's approval reference and a reason, refuses while there are blockers, and moves the write
//   type to the service in one transaction with an audit row and an event. Forward only: there is no command to
//   close it again (ADR 016). Running it again after it succeeded changes nothing.
// - verify() only reads: the write type is owned by Purchasing and the control checks pass.
//
// Who may then record them is a separate matter: the permissions credits.record and holds.manage are granted to
// nobody, and admins pass every permission check (decision R3-3 A: admins only at first).

const { select } = require("./core");
const { todayNY } = require("./dates");
const { httpError, recordEvent } = require("../shared/db");

const WRITE_TYPE = "credits.refunds_holds";
const PAYMENT_TYPES = ["payments.record", "invoice.due_dates", "invoice.payment_status_fields"];
const STAGE = "S4";
const OPEN_ACTOR = Object.freeze({ id: null, role: "admin", name: "credits opening" });

const plan = async (sequelize, { transaction = null, query = null, today = todayNY() } = {}) => {
  const q = (sql, r = {}) => select(sequelize, sql, r, transaction);
  const rows = await q("SELECT writeType, owner, stage, approvalRef FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType", {
    types: [WRITE_TYPE, ...PAYMENT_TYPES],
  });
  const row = rows.find((r) => r.writeType === WRITE_TYPE) || null;
  const paymentsMoved = PAYMENT_TYPES.every((t) => rows.find((r) => r.writeType === t && r.owner === "service"));
  const opened = Boolean(row && row.owner === "service");
  const [counts] = await q(
    `SELECT (SELECT COUNT(*) FROM vendorTransactions WHERE type = 'credit_memo') AS credits,
            (SELECT COUNT(*) FROM vendorTransactions WHERE type = 'refund') AS refunds,
            (SELECT COUNT(*) FROM paymentHolds) AS holds`
  );
  const existing = { credits: Number(counts.credits), refunds: Number(counts.refunds), holds: Number(counts.holds) };
  const blockers = [];
  if (!opened) {
    if (!row) blockers.push(`No write-authority row for ${WRITE_TYPE}. Run the migrations.`);
    else if (row.owner !== "none") blockers.push(`${WRITE_TYPE} is owned by "${row.owner}", not "none". Find out who changed it before opening.`);
    if (!paymentsMoved) blockers.push("The payment move hasn't run. Payments must be recorded in Purchasing first.");
    const found = existing.credits + existing.refunds + existing.holds;
    if (found > 0) {
      blockers.push(
        `${existing.credits} credit(s), ${existing.refunds} refund(s) and ${existing.holds} hold(s) already exist although nothing could record them. Find out how before opening.`
      );
    }
  }
  let controls = null;
  if (query) {
    const c = await query.controls({ today, transaction });
    controls = { ok: c.ok, failed: c.checks.filter((x) => !x.ok).map((x) => ({ key: x.key, name: x.name, detail: x.detail })), count: c.checks.length };
    if (!opened) controls.failed.forEach((x) => blockers.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return {
    writeType: WRITE_TYPE,
    stage: STAGE,
    opened,
    authority: row ? { owner: row.owner, stage: row.stage, approvalRef: row.approvalRef || null } : null,
    paymentsMoved,
    existing,
    controls,
    blockers,
  };
};

/** After opening (or any time later), read-only: a list of problems, empty when all is well. */
const verify = async (sequelize, { transaction = null, query = null, today = todayNY() } = {}) => {
  const problems = [];
  const [row] = await select(sequelize, "SELECT owner, stage FROM purchasingAuthority WHERE writeType = :t", { t: WRITE_TYPE }, transaction);
  if (!row || row.owner !== "service") problems.push(`${WRITE_TYPE} is not owned by Purchasing`);
  if (query) {
    const c = await query.controls({ today, transaction });
    c.checks.filter((x) => !x.ok).forEach((x) => problems.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return problems;
};

/**
 * Opens credits, refunds and holds. `authority` is the write-authority registry; `query` the ledger reads (control
 * checks). Refuses without an approval reference and a reason, and while the plan has blockers.
 */
const apply = async (sequelize, { authority, query, approvalRef, reason, actor = OPEN_ACTOR, today = todayNY() }) => {
  const ref = String(approvalRef || "").trim();
  if (!ref) throw httpError(400, "Opening credits, refunds and holds needs the owner's approval reference.", "approval_required");
  const why = String(reason || "").trim();
  if (why.length < 5) throw httpError(400, "Opening credits, refunds and holds needs a reason of at least 5 characters.", "reason_required");

  const first = await plan(sequelize, { today });
  if (first.opened) return { applied: false, alreadyOpen: true, problems: await verify(sequelize, { query, today }) };

  return sequelize.transaction(async (transaction) => {
    // The authority row is the lock: a second run waits here and then finds it open.
    await select(sequelize, "SELECT writeType FROM purchasingAuthority WHERE writeType = :t FOR UPDATE", { t: WRITE_TYPE }, transaction);
    const p = await plan(sequelize, { transaction, query, today });
    if (p.opened) throw httpError(409, "Credits, refunds and holds were opened while this was starting. Nothing was changed.", "already_open");
    if (p.blockers.length) {
      throw httpError(409, `${p.blockers.length} problem(s) must be fixed before opening. Nothing was changed.`, "opening_blocked", p.blockers);
    }
    await authority.transfer(WRITE_TYPE, { to: "service", stage: STAGE, approvalRef: ref, reason: why, transaction }, actor);
    const problems = await verify(sequelize, { transaction, query, today });
    if (problems.length) {
      throw httpError(409, `The opening didn't check out (${problems.length} problem(s)). Nothing was changed.`, "opening_verification_failed", problems);
    }
    await recordEvent(sequelize, transaction, {
      userId: actor.id,
      action: "credits.opened",
      entityType: "authority",
      entityId: "credits",
      before: { owner: p.authority.owner, stage: p.authority.stage },
      after: { writeType: WRITE_TYPE, owner: "service", stage: STAGE, approvalRef: ref },
      reason: why,
    });
    return { applied: true, alreadyOpen: false, writeType: WRITE_TYPE, stage: STAGE, approvalRef: ref };
  });
};

module.exports = { plan, apply, verify, WRITE_TYPE, STAGE };
