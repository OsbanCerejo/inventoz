"use strict";

// Exposure flags: who can see each Purchasing area, and whether it is read-only or writable.
// Runtime settings, reversible at any time, enforced on the server. A flag is not a permission:
// admins do not bypass it. Turning a flag off hides screens and refuses requests; it never removes data.
//
// Environment switches win over the table (for emergencies, no database access needed):
//   PURCHASING_ENABLED=false  the whole section is off
//   PURCHASING_WRITES=false   every Purchasing write is refused, from every screen

const { AREAS, ADMIN_ONLY_AREAS, CAPABILITIES, MODES, MODE_RANK, AUDIENCES } = require("../constants");

const isKnown = (area) => AREAS.includes(area) || CAPABILITIES.includes(area);

const CACHE_TTL_MS = Number(process.env.PURCHASING_FLAG_CACHE_MS || 5000);
const MAX_NAMED_USERS = 200;

const isFalse = (value) => ["false", "off", "0", "no"].includes(String(value || "").trim().toLowerCase());
const environment = () => ({
  enabled: !isFalse(process.env.PURCHASING_ENABLED),
  writes: !isFalse(process.env.PURCHASING_WRITES),
});

const parseIds = (value) => {
  if (value === null || value === undefined) return [];
  const list = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
};

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const createFeatureFlagService = ({ sequelize, now = () => Date.now() }) => {
  let cache = null;

  const load = async () => {
    const [rows] = await sequelize.query(
      "SELECT area, mode, audience, namedUserIds, updatedBy, updatedAt FROM purchasingFeatureFlags"
    );
    const flags = {};
    rows.forEach((row) => {
      flags[row.area] = {
        area: row.area,
        mode: row.mode,
        audience: row.audience,
        namedUserIds: parseIds(row.namedUserIds),
        updatedBy: row.updatedBy,
        updatedAt: row.updatedAt,
      };
    });
    return flags;
  };

  const getFlags = async () => {
    if (cache && cache.expiresAt > now()) return cache.flags;
    const flags = await load();
    cache = { flags, expiresAt: now() + CACHE_TTL_MS };
    return flags;
  };

  const invalidate = () => {
    cache = null;
  };

  const inAudience = (user, flag) => {
    if (!user) return false;
    if (flag.audience === "admins") return user.role === "admin";
    if (flag.audience === "named") return flag.namedUserIds.includes(Number(user.id));
    return flag.audience === "permitted";
  };

  /**
   * Decides whether `user` may use `area` at level `need` ("read" or "write").
   * The caller still checks the user's permission for the specific action.
   */
  const evaluate = async (user, area, need = "read") => {
    if (!isKnown(area)) return { allowed: false, reason: "unknown_area" };
    if (!["read", "write"].includes(need)) return { allowed: false, reason: "unknown_mode" };
    const env = environment();
    if (!env.enabled) return { allowed: false, reason: "disabled_by_environment" };
    if (need === "write" && !env.writes) return { allowed: false, reason: "writes_disabled_by_environment" };
    const flag = (await getFlags())[area] || { mode: "off", audience: "admins", namedUserIds: [] };
    if (MODE_RANK[flag.mode] < MODE_RANK[need]) {
      return { allowed: false, reason: flag.mode === "off" ? "area_off" : "area_read_only" };
    }
    if (!inAudience(user, flag)) return { allowed: false, reason: "not_in_audience" };
    // Release 5.3 (SC-2): an admin-only area stays admin-only whatever its stored audience says.
    if (ADMIN_ONLY_AREAS.includes(area) && user?.role !== "admin") return { allowed: false, reason: "not_in_audience" };
    return { allowed: true, reason: "ok" };
  };

  const MESSAGES = {
    unknown_area: "Unknown Purchasing area.",
    unknown_mode: "Unknown access level.",
    disabled_by_environment: "Purchasing is turned off on this server.",
    writes_disabled_by_environment: "Purchasing changes are paused on this server. Nothing was saved.",
    area_off: "This part of Purchasing is not enabled.",
    area_read_only: "This part of Purchasing is read-only for now. Nothing was saved.",
    not_in_audience: "This part of Purchasing is not enabled for your account.",
  };

  /** Express middleware: refuses the request unless the area is enabled for this user at this level. */
  const requireArea = (area, need = "read") => async (req, res, next) => {
    try {
      const decision = await evaluate(req.user, area, need);
      if (decision.allowed) return next();
      const status = decision.reason === "not_in_audience" || decision.reason === "area_off" ? 404 : 403;
      return res.status(status).json({ error: MESSAGES[decision.reason], code: decision.reason, area });
    } catch (error) {
      return next(error);
    }
  };

  /** What the menu may show this user. Display only; every request is checked again on the server. */
  const describeForUser = async (user) => {
    const areas = {};
    let any = false;
    for (const area of AREAS) {
      // eslint-disable-next-line no-await-in-loop
      const read = (await evaluate(user, area, "read")).allowed;
      // eslint-disable-next-line no-await-in-loop
      const write = read && (await evaluate(user, area, "write")).allowed;
      areas[area] = { read, write };
      any = any || read;
    }
    const capabilities = {};
    for (const cap of CAPABILITIES) {
      // eslint-disable-next-line no-await-in-loop
      const read = (await evaluate(user, cap, "read")).allowed;
      // eslint-disable-next-line no-await-in-loop
      capabilities[cap] = { read, write: read && (await evaluate(user, cap, "write")).allowed };
    }
    return { enabled: any, areas, capabilities, environment: environment() };
  };

  /** Changes one area's flag. Audited in the same transaction. Admin-only at the route. */
  const setFlag = async (area, { mode, audience, namedUserIds, reason } = {}, actor) => {
    if (!isKnown(area)) throw httpError(400, `Unknown area: ${area}`, "unknown_area");
    const text = String(reason || "").trim();
    if (text.length < 5) throw httpError(400, "A reason of at least 5 characters is required.", "reason_required");
    if (text.length > 500) throw httpError(400, "The reason is too long (500 characters at most).", "reason_too_long");
    if (mode !== undefined && !MODES.includes(mode)) throw httpError(400, `Unknown mode: ${mode}`, "bad_mode");
    if (audience !== undefined && !AUDIENCES.includes(audience)) {
      throw httpError(400, `Unknown audience: ${audience}`, "bad_audience");
    }
    let ids;
    if (namedUserIds !== undefined) {
      if (!Array.isArray(namedUserIds)) throw httpError(400, "namedUserIds must be a list of user ids.", "bad_ids");
      ids = [...new Set(namedUserIds.map(Number))];
      if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw httpError(400, "namedUserIds must be positive integers.", "bad_ids");
      if (ids.length > MAX_NAMED_USERS) throw httpError(400, `At most ${MAX_NAMED_USERS} named users.`, "bad_ids");
      ids.sort((a, b) => a - b);
    }

    const result = await sequelize.transaction(async (transaction) => {
      const [rows] = await sequelize.query(
        "SELECT area, mode, audience, namedUserIds FROM purchasingFeatureFlags WHERE area = :area FOR UPDATE",
        { replacements: { area }, transaction }
      );
      if (!rows.length) throw httpError(409, `Flag row for ${area} is missing. Run the migrations.`, "flag_missing");
      const before = { mode: rows[0].mode, audience: rows[0].audience, namedUserIds: parseIds(rows[0].namedUserIds) };
      const after = {
        mode: mode !== undefined ? mode : before.mode,
        audience: audience !== undefined ? audience : before.audience,
        namedUserIds: ids !== undefined ? ids : before.namedUserIds,
      };
      if (ADMIN_ONLY_AREAS.includes(area) && after.audience !== "admins") {
        throw httpError(400, "This area is for admins only; its audience can't change.", "admins_only_area");
      }
      if (after.audience === "named" && after.mode !== "off" && after.namedUserIds.length === 0) {
        throw httpError(400, "A named audience needs at least one user id.", "bad_ids");
      }
      await sequelize.query(
        `UPDATE purchasingFeatureFlags
            SET mode = :mode, audience = :audience, namedUserIds = :ids, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3)
          WHERE area = :area`,
        {
          replacements: {
            area,
            mode: after.mode,
            audience: after.audience,
            ids: JSON.stringify(after.namedUserIds),
            userId: actor?.id || null,
          },
          transaction,
        }
      );
      await sequelize.query(
        `INSERT INTO purchasingSettingsAudit (entityType, entityKey, beforeJson, afterJson, reason, userId)
         VALUES ('flag', :area, :before, :after, :reason, :userId)`,
        {
          replacements: {
            area,
            before: JSON.stringify(before),
            after: JSON.stringify(after),
            reason: text,
            userId: actor?.id || null,
          },
          transaction,
        }
      );
      return { area, before, after };
    });
    invalidate();
    return result;
  };

  return { evaluate, requireArea, describeForUser, setFlag, getFlags, invalidate, environment };
};

module.exports = { createFeatureFlagService, environment };
