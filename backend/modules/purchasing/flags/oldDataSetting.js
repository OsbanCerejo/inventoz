"use strict";

// "Show old data" (Release 5.1, decisions OD-1 to OD-11): one system-wide setting in Purchasing Settings. Switched
// off, Purchasing's screens, totals, reports and exports leave out what was entered before the cut-off date (Dec 8,
// 2026, New York time): invoices created before it, and what belongs to them. Nothing is deleted or changed; the
// integrity checks, the nightly check, every write and the Invoice Tracker never use it.
//
// scope() is what the reads take: { hideOld, before, beforeSql }. beforeSql is the cut-off instant written as the app
// stores times (the connection's zone), so it compares directly with createdAt and postedAt. A read given no scope
// (SHOW_ALL) shows everything and tags nothing, as before this release.

const { toSqlDateTime } = require("../../../core/cost/sqlTime");

const KEY = "old_data";
const DEFAULT = Object.freeze({ show: true, before: "2026-12-08" });
const CACHE_TTL_MS = Number(process.env.PURCHASING_FLAG_CACHE_MS || 5000);

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** The instant a New York calendar day starts (00:00 there), for any day, summer or winter. */
const nyDayStart = (day) => {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (const offset of [5, 4]) {
    const t = new Date(`${day}T${String(offset).padStart(2, "0")}:00:00Z`);
    if (fmt.format(t) === `${day}, 00:00`) return t;
  }
  throw new Error(`No New York midnight found for ${day}`);
};

/** Everything shown: what the reads use when no scope is given (and the checks always use). */
const SHOW_ALL = Object.freeze({ hideOld: false, before: DEFAULT.before, beforeSql: null });

const parse = (value) => {
  const v = typeof value === "string" ? JSON.parse(value) : value || {};
  return { show: v.show !== false, before: /^\d{4}-\d{2}-\d{2}$/.test(v.before || "") ? v.before : DEFAULT.before };
};

const createOldDataSetting = ({ sequelize, now = () => Date.now() }) => {
  let cache = null;

  const load = async (transaction = null) => {
    const [rows] = await sequelize.query("SELECT valueJson, updatedBy, updatedAt FROM purchasingSettings WHERE settingKey = :key", {
      replacements: { key: KEY },
      transaction,
    });
    // Before migration 110 (an older database): everything shown, as before this release.
    if (!rows.length) return { ...DEFAULT, updatedBy: null, updatedAt: null };
    return { ...parse(rows[0].valueJson), updatedBy: rows[0].updatedBy, updatedAt: rows[0].updatedAt };
  };

  const get = async () => {
    if (cache && cache.expiresAt > now()) return cache.value;
    let value;
    try {
      value = await load();
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) !== "ER_NO_SUCH_TABLE") throw error;
      value = { ...DEFAULT, updatedBy: null, updatedAt: null };
    }
    cache = { value, expiresAt: now() + CACHE_TTL_MS };
    return value;
  };

  const invalidate = () => {
    cache = null;
  };

  /** What a read filters by. The cut-off instant is there either way, for the "Before Dec 8" tags when shown. */
  const scope = async () => {
    const v = await get();
    return { hideOld: !v.show, before: v.before, beforeSql: toSqlDateTime(sequelize, nyDayStart(v.before)) };
  };

  /** Turns it on or off; audited in the same transaction, like a flag. Admin-only at the route. */
  const set = async ({ show, reason } = {}, actor) => {
    if (typeof show !== "boolean") throw httpError(400, "show must be true or false.", "bad_value");
    const text = String(reason || "").trim();
    if (text.length < 5) throw httpError(400, "A reason of at least 5 characters is required.", "reason_required");
    if (text.length > 500) throw httpError(400, "The reason is too long (500 characters at most).", "reason_too_long");
    const result = await sequelize.transaction(async (transaction) => {
      const [rows] = await sequelize.query("SELECT valueJson FROM purchasingSettings WHERE settingKey = :key FOR UPDATE", {
        replacements: { key: KEY },
        transaction,
      });
      if (!rows.length) throw httpError(409, "The old-data setting is missing. Run the migrations.", "setting_missing");
      const before = parse(rows[0].valueJson);
      const after = { ...before, show };
      await sequelize.query(
        "UPDATE purchasingSettings SET valueJson = :value, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3) WHERE settingKey = :key",
        { replacements: { key: KEY, value: JSON.stringify(after), userId: actor?.id || null }, transaction }
      );
      await sequelize.query(
        `INSERT INTO purchasingSettingsAudit (entityType, entityKey, beforeJson, afterJson, reason, userId)
         VALUES ('setting', :key, :before, :after, :reason, :userId)`,
        {
          replacements: { key: KEY, before: JSON.stringify(before), after: JSON.stringify(after), reason: text, userId: actor?.id || null },
          transaction,
        }
      );
      return { before, after };
    });
    invalidate();
    return result;
  };

  /** For the Settings page: the value and its latest change with the reason. */
  const describe = async () => {
    const v = await get();
    const [last] = await sequelize.query(
      `SELECT reason, userId, createdAt FROM purchasingSettingsAudit WHERE entityType = 'setting' AND entityKey = :key ORDER BY id DESC LIMIT 1`,
      { replacements: { key: KEY } }
    );
    const l = last[0];
    return {
      show: v.show,
      before: v.before,
      lastChange: l ? { reason: l.reason, userId: l.userId, at: l.createdAt ? new Date(l.createdAt).toISOString() : null } : null,
    };
  };

  return { get, scope, set, describe, invalidate };
};

/** What every scoped answer carries, so a screen can say what it is showing. */
const describeScope = (scope) => ({ hidden: Boolean(scope && scope.hideOld), before: (scope && scope.before) || DEFAULT.before });

module.exports = { createOldDataSetting, nyDayStart, SHOW_ALL, describeScope, DEFAULT };
