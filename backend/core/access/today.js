"use strict";

// What each person can do today, in the old system's own terms (checkpoint 2). Read-only: role, active, permission
// ticks, the owner marker, the Operating Expenses level, and which Purchasing areas are open to them (area switch and
// audience, asked of the Purchasing module itself). The review page turns this into "today" per route with rules.js.

const routePolicies = require("./routePolicies");
const { purchasingChecks } = require("./rules");

/** Every Purchasing area check any `today` rule or switch makes: ["vendors/read", ...]. */
const PURCHASING_CHECKS = (() => {
  const set = new Set();
  for (const p of routePolicies.POLICIES.values()) {
    const texts = [p.today, p.todayInline, ...p.conditions.map((c) => c.today), ...p.fields.map((f) => f.today)];
    texts.forEach((t) => purchasingChecks(t).forEach((c) => set.add(`${c.area}/${c.need}`)));
    p.switches.forEach((s) => set.add(`${s.area}/${s.need}`));
  }
  return [...set].sort();
})();

/**
 * deps = { sequelize, purchasing: { evaluate(user, area, need) }, opexLevelOf(userId) }
 */
const createTodayLoader = ({ sequelize, purchasing, opexLevelOf }) => {
  const db = () => sequelize || require("../../models").sequelize;
  const q = async (sql, replacements = {}) => {
    const [rows] = await db().query(sql, { replacements });
    return rows;
  };

  const ownerUserId = async () => {
    try {
      const rows = await q("SELECT userId FROM userSecurity WHERE ownerSlot = 1");
      return rows.length === 1 ? Number(rows[0].userId) : null;
    } catch (error) {
      return null;
    }
  };

  /** Whether each Purchasing area switch is open at all (whoever asks): Map "area/need" -> boolean. */
  const switches = async () => {
    const out = new Map();
    const anyone = { id: 0, role: "admin" };
    for (const check of PURCHASING_CHECKS) {
      const [area, need] = check.split("/");
      // eslint-disable-next-line no-await-in-loop
      const d = await purchasing.evaluate(anyone, area, need);
      out.set(check, d.allowed || d.reason === "not_in_audience");
    }
    return out;
  };

  /** People (all, or the ids given) with everything rules.passes needs. Map id -> person. */
  const load = async (ids = null) => {
    const where = ids ? "WHERE id IN (:ids)" : "";
    const users = ids && !ids.length ? [] : await q(`SELECT id, name, username, email, role, isActive FROM Users ${where} ORDER BY name, id`, { ids });
    const userIds = users.map((u) => Number(u.id));
    const ticks = userIds.length
      ? await q(
          `SELECT up.userId, p.\`key\` AS k FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId
            WHERE up.allowed = 1 AND up.userId IN (:userIds)`,
          { userIds }
        )
      : [];
    const tickMap = new Map(userIds.map((id) => [id, new Set()]));
    for (const t of ticks) tickMap.get(Number(t.userId))?.add(t.k);
    const owner = await ownerUserId();
    const people = new Map();
    for (const u of users) {
      const id = Number(u.id);
      const person = {
        id,
        name: u.name || u.username || u.email || `#${id}`,
        username: u.username || null,
        email: u.email || null,
        role: u.role,
        active: Number(u.isActive) === 1 || u.isActive === true,
        admin: u.role === "admin",
        owner: owner !== null && owner === id,
        ticks: tickMap.get(id) || new Set(),
        opexLevel: null,
        purchasing: new Map(),
      };
      // eslint-disable-next-line no-await-in-loop
      person.opexLevel = (await opexLevelOf(id).catch(() => null)) || null;
      for (const check of PURCHASING_CHECKS) {
        const [area, need] = check.split("/");
        // eslint-disable-next-line no-await-in-loop
        const d = await purchasing.evaluate({ id, role: u.role }, area, need).catch(() => ({ allowed: false }));
        person.purchasing.set(check, !!d.allowed);
      }
      people.set(id, person);
    }
    return { people, ownerUserId: owner };
  };

  return { load, switches, ownerUserId };
};

module.exports = { createTodayLoader, PURCHASING_CHECKS };
