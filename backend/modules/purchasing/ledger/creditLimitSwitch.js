"use strict";

// The switch "Credit limit decides what is due" in Purchasing Settings (CREDIT-BUCKET-PLAN.md, Part B, CB-5). One
// system-wide setting (purchasingSettings 'credit_limit_rule', migration 150), admin only, with a reason, in the
// settings history.
// - Switching on runs the rule for every vendor with a credit limit in one go, in the same transaction as the switch:
//   all of it is saved, or none of it.
// - Switching off stops new payments going oldest first. Dates already changed stay as they are until someone changes
//   them, like any schedule change.
// - runAll() is the nightly run: it catches up what only the calendar changes (a credit limit that starts or expires
//   today, plan rule 10) and anything an edit outside the ledger changed (an invoice archived or its order date moved).

const { RULE_KEY } = require("./ledgerService");
const vendorTerms = require("./vendorTerms");
const { todayNY } = require("./dates");

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });
const parse = (value) => {
  const v = typeof value === "string" ? JSON.parse(value) : value || {};
  return { on: v.on === true };
};
let counter = 0;
const requestIdOf = (prefix, vendorId) => {
  counter = (counter + 1) % 1e6;
  return `${prefix}-${Date.now().toString(36)}-${counter}-${vendorId}`.slice(0, 64);
};

const createCreditLimitSwitch = ({ sequelize, ledger, today = () => todayNY(), log = console }) => {
  const query = async (sql, replacements = {}, transaction = null) => (await sequelize.query(sql, { replacements, transaction }))[0];

  /** Vendors the rule works for: a credit limit in force today, or lines it moved before (to put back, rule 10). */
  const vendorIdsToRun = async (transaction = null) => {
    const facilities = await vendorTerms.getCreditFacilities(sequelize, today(), { transaction });
    const ids = new Set([...facilities].filter(([, f]) => f.creditLimitCents !== null).map(([id]) => Number(id)));
    const moved = await query("SELECT DISTINCT vendorId FROM invoiceObligations WHERE status = 'active' AND dueDateSource = 'credit_limit'", {}, transaction);
    moved.forEach((r) => ids.add(Number(r.vendorId)));
    return [...ids].sort((a, b) => a - b);
  };

  const read = async (transaction = null, { lock = false } = {}) => {
    const rows = await query(`SELECT valueJson FROM purchasingSettings WHERE settingKey = :key${lock ? " FOR UPDATE" : ""}`, { key: RULE_KEY }, transaction);
    return rows.length ? parse(rows[0].valueJson) : null;
  };

  /** For the Settings page: on or off, and its latest change with the reason. */
  const describe = async () => {
    const value = await read();
    const [last] = await query(
      "SELECT reason, userId, createdAt FROM purchasingSettingsAudit WHERE entityType = 'setting' AND entityKey = :key ORDER BY id DESC LIMIT 1",
      { key: RULE_KEY }
    );
    return {
      installed: value !== null,
      on: Boolean(value && value.on),
      lastChange: last ? { reason: last.reason, userId: last.userId, at: last.createdAt ? new Date(last.createdAt).toISOString() : null } : null,
    };
  };

  /** Switches the rule on or off with a reason. On: the rule runs for every vendor it covers, in the same transaction. */
  const set = async ({ on, reason } = {}, actor) => {
    if (typeof on !== "boolean") throw httpError(400, "on must be true or false.", "bad_value");
    const text = String(reason || "").trim();
    if (text.length < 5) throw httpError(400, "A reason of at least 5 characters is required.", "reason_required");
    if (text.length > 500) throw httpError(400, "The reason is too long (500 characters at most).", "reason_too_long");
    return sequelize.transaction(async (transaction) => {
      const before = await read(transaction, { lock: true });
      if (!before) throw httpError(409, "The credit-limit setting is missing. Run the migrations.", "setting_missing");
      const after = { ...before, on };
      await query(
        "UPDATE purchasingSettings SET valueJson = :value, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3) WHERE settingKey = :key",
        { key: RULE_KEY, value: JSON.stringify(after), userId: actor?.id || null },
        transaction
      );
      await query(
        `INSERT INTO purchasingSettingsAudit (entityType, entityKey, beforeJson, afterJson, reason, userId)
         VALUES ('setting', :key, :before, :after, :reason, :userId)`,
        { key: RULE_KEY, before: JSON.stringify(before), after: JSON.stringify(after), reason: text, userId: actor?.id || null },
        transaction
      );
      const vendors = [];
      if (on && !before.on) {
        const l = ledger.within(transaction);
        for (const vendorId of await vendorIdsToRun(transaction)) {
          // eslint-disable-next-line no-await-in-loop
          const r = await l.applyCreditRule({ requestId: requestIdOf("credit-on", vendorId), vendorId }, actor);
          vendors.push({ vendorId, applied: r.applied || [], changed: r.changed || [] });
        }
      }
      return { before, after, vendors };
    });
  };

  /**
   * The nightly run: the rule for every vendor it covers, each in its own transaction (one vendor's problem doesn't
   * stop the others; it is logged). Nothing while the switch is off.
   */
  const runAll = async (actor = null) => {
    const value = await read();
    if (!value || !value.on) return { off: true, vendors: [] };
    const vendors = [];
    for (const vendorId of await vendorIdsToRun()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await ledger.applyCreditRule({ requestId: requestIdOf("credit-nightly", vendorId), vendorId }, actor);
        vendors.push({ vendorId, applied: (r.applied || []).length, changed: (r.changed || []).length });
      } catch (error) {
        log.error(`Credit-limit rule failed for vendor ${vendorId}:`, error.message);
        vendors.push({ vendorId, error: error.message });
      }
    }
    return { off: false, vendors };
  };

  /** After a credit limit is added, changed or cancelled (plan rule 10): the rule for that vendor, now. */
  const afterFacilityChange = async (vendorId, actor) => {
    const value = await read();
    if (!value || !value.on) return null;
    return ledger.applyCreditRule({ requestId: requestIdOf("credit-limit", vendorId), vendorId }, actor);
  };

  return { describe, set, runAll, afterFacilityChange, vendorIdsToRun };
};

module.exports = { createCreditLimitSwitch };
