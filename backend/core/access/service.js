"use strict";

// The access review's actions (checkpoint 2): read the comparison, and change the draft (roles, draft roles per person,
// exceptions, decisions). Only the owner reaches these (router.js). Every change runs in one transaction with the
// person (or role) row locked, adds 1 to the draft counter and writes a row to the security history; if the history
// row can't be written, nothing is changed. Nothing here changes what anyone can do today.

const catalog = require("./catalog");
const routePolicies = require("./routePolicies");
const { comparePerson, suggestRole, ROUTES_BY_KEY } = require("./review");

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

const MAX_REASON = 255;
const reasonOf = (value) => {
  const text = String(value || "").trim();
  if (text.length < 3) throw httpError(400, "Write a short reason (at least 3 characters).", "reason_required");
  if (text.length > MAX_REASON) throw httpError(400, `Keep the reason under ${MAX_REASON} characters.`, "reason_too_long");
  return text;
};
const dateOf = (value, label) => {
  if (value === null || value === undefined || value === "") return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw httpError(400, `${label} isn't a valid date.`, "bad_date");
  return new Date(t);
};
const datesOf = (body, now) => {
  const startsAt = dateOf(body.startsAt, "The start date");
  const expiresAt = dateOf(body.expiresAt, "The end date");
  if (expiresAt && expiresAt.getTime() <= now) throw httpError(400, "The end date must be in the future.", "bad_date");
  if (startsAt && expiresAt && expiresAt <= startsAt) throw httpError(400, "The end date must be after the start date.", "bad_date");
  return { startsAt, expiresAt };
};
const idOf = (value, label = "id") => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `Unknown ${label}.`, "bad_id");
  return n;
};

/**
 * deps = { sequelize, store, today (createTodayLoader), audit ({ record }), now: () => ms, onChange: (configVersion) => void }
 */
const createAccessService = ({ sequelize, store, today, audit, now = () => Date.now(), onChange = () => {} }) => {
  const db = () => sequelize || require("../../models").sequelize;

  const versions = async () => ({
    catalog: catalog.VERSION,
    policy: routePolicies.VERSION,
    config: (await store.settings()).configVersion,
  });

  const context = async () => {
    const [switchOpen, v] = await Promise.all([today.switches(), versions()]);
    return { switchOpen, versions: v, now: now() };
  };

  const summary = (person, result, suggestion, config) => ({
    id: person.id,
    name: person.name,
    username: person.username,
    oldRole: person.role,
    active: person.active,
    owner: person.owner,
    configured: result.configured,
    complete: result.complete,
    roles: (config.roles || []).map((r) => ({ name: r.name, expiresAt: r.expiresAt, startsAt: r.startsAt })),
    exceptions: (config.exceptions || []).length,
    counts: result.counts,
    suggestion,
  });

  /** Everyone, summed up. */
  const overview = async () => {
    const ctx = await context();
    const { people, ownerUserId } = await today.load();
    const ids = [...people.keys()];
    const [{ roles, byUser }, decisions] = await Promise.all([store.configsFor(ids), store.decisionsFor(ids)]);
    const decisionsBy = new Map();
    for (const d of decisions) {
      if (!decisionsBy.has(d.userId)) decisionsBy.set(d.userId, []);
      decisionsBy.get(d.userId).push(d);
    }
    const list = [];
    for (const person of people.values()) {
      const config = byUser.get(person.id) || { roles: [], exceptions: [] };
      const result = comparePerson(person, config, decisionsBy.get(person.id) || [], { ...ctx, ownerUserId });
      const suggestion = result.configured ? null : suggestRole(person, roles, { ...ctx, ownerUserId });
      list.push(summary(person, result, suggestion, config));
    }
    const settings = await store.settings();
    return {
      versions: ctx.versions,
      draft: true,
      shadowMode: settings.shadowMode,
      people: list,
      totals: {
        people: list.length,
        active: list.filter((p) => p.active).length,
        configured: list.filter((p) => p.configured).length,
        complete: list.filter((p) => p.complete).length,
        pending: list.reduce((n, p) => n + p.counts.pending, 0),
        outdated: list.reduce((n, p) => n + p.counts.outdated, 0),
      },
    };
  };

  const loadPerson = async (userId) => {
    const { people, ownerUserId } = await today.load([userId]);
    const person = people.get(userId);
    if (!person) throw httpError(404, "That person doesn't exist.", "not_found");
    return { person, ownerUserId };
  };

  /** One person in full. */
  const person = async (userIdValue) => {
    const userId = idOf(userIdValue, "person");
    const ctx = await context();
    const { person: p, ownerUserId } = await loadPerson(userId);
    const [{ roles, byUser }, decisions, history] = await Promise.all([store.configsFor([userId]), store.decisionsFor([userId]), store.historyFor(userId)]);
    const config = byUser.get(userId);
    const result = comparePerson(p, config, decisions, { ...ctx, ownerUserId });
    const suggestion = suggestRole(p, roles, { ...ctx, ownerUserId });
    const routeDetail = (keys) =>
      keys.map((k) => {
        const r = result.routes.get(k);
        return { route: k, today: r.today, proposed: r.proposed };
      });
    return {
      versions: ctx.versions,
      draft: true,
      person: summary(p, result, suggestion, config),
      rows: result.rows.map((row) => ({ ...row, routes: routeDetail(ROUTES_BY_KEY.get(row.key) || []) })),
      assignments: config.assignments,
      exceptions: config.allExceptions,
      decisions: decisions.slice().reverse(),
      history,
      roles: roles.map((r) => ({ id: r.id, name: r.name, assignable: r.assignable && !r.isSystem, version: r.version })),
    };
  };

  const roles = async () => {
    const [list, assignments] = await Promise.all([store.listRoles(), store.query("SELECT roleId, COUNT(*) AS n FROM accessUserRoles WHERE removedAt IS NULL GROUP BY roleId")]);
    const used = new Map(assignments.map((a) => [Number(a.roleId), Number(a.n)]));
    return {
      versions: await versions(),
      draft: true,
      roles: list.map((r) => ({
        ...r,
        people: used.get(r.id) || 0,
        unknown: r.permissions.filter((p) => !catalog.has(p.key)).map((p) => p.key),
      })),
    };
  };

  const catalogView = () => ({
    version: catalog.VERSION,
    policyVersion: routePolicies.VERSION,
    modules: catalog.MODULES,
    permissions: catalog.ALL.map((e) => ({ ...e, routes: ROUTES_BY_KEY.get(e.key) || [] })),
  });

  // Changes ------------------------------------------------------------------------------------------------------------

  const change = async (actor, fn) => {
    const result = await db().transaction(async (t) => {
      const out = await fn(t);
      const configVersion = await store.bumpConfigVersion(actor.userId, t);
      if (out.audit) {
        await audit.record(
          {
            event: out.audit.event,
            actor: { userId: actor.userId, sessionId: actor.sessionId },
            target: out.audit.target,
            details: { ...out.audit.details, configVersion, catalogVersion: catalog.VERSION, policyVersion: routePolicies.VERSION },
            reason: out.audit.reason,
            ip: actor.ip,
          },
          { transaction: t }
        );
      }
      return { ...out.result, configVersion };
    });
    try {
      onChange(result.configVersion);
    } catch (error) {
      // shadow cache refresh is best effort
    }
    return result;
  };

  const lockPerson = async (userId, t) => {
    const [[row]] = await db().query("SELECT id FROM Users WHERE id = :userId FOR UPDATE", { replacements: { userId }, transaction: t });
    if (!row) throw httpError(404, "That person doesn't exist.", "not_found");
    const owner = await today.ownerUserId();
    if (owner !== null && owner === userId) {
      throw httpError(409, "The owner holds everything; there is nothing to give or take away.", "owner_holds_everything");
    }
  };

  const assignRole = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const roleId = idOf(body.roleId, "role");
    const reason = reasonOf(body.reason);
    const { startsAt, expiresAt } = datesOf(body, now());
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const role = await store.lockRole(roleId, t);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (!role.assignable || role.isSystem) throw httpError(409, `${role.name} can't be given to anyone.`, "role_not_assignable");
      const existing = (await store.assignmentsFor([userId], t)).filter((a) => !a.removedAt && a.roleId === roleId);
      if (existing.length) throw httpError(409, `This person already has ${role.name} in the draft.`, "already_assigned");
      const id = await store.addAssignment({ userId, roleId, roleVersion: role.version, reason, startsAt, expiresAt }, actor.userId, t);
      return {
        result: { id },
        audit: { event: "access.role.assigned", target: { type: "user", id: userId }, reason, details: { assignmentId: id, roleId, role: role.name, roleVersion: role.version, startsAt, expiresAt, draft: true } },
      };
    });
  };

  const removeRole = async (actor, userIdValue, assignmentIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const assignmentId = idOf(assignmentIdValue, "role");
    const reason = reasonOf(body.reason);
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const a = await store.lockAssignment(assignmentId, t);
      if (!a || a.userId !== userId) throw httpError(404, "That role isn't on this person.", "not_found");
      if (a.removedAt) throw httpError(409, "That role was already taken back.", "already_removed");
      await store.removeAssignment(assignmentId, reason, actor.userId, t);
      return { result: { id: assignmentId }, audit: { event: "access.role.removed", target: { type: "user", id: userId }, reason, details: { assignmentId, roleId: a.roleId, role: a.roleName, draft: true } } };
    });
  };

  const addException = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const key = String(body.key || "");
    if (!catalog.has(key)) throw httpError(400, "Unknown permission.", "unknown_permission");
    const effect = body.effect === "deny" ? "deny" : body.effect === "allow" ? "allow" : null;
    if (!effect) throw httpError(400, "Choose also allow or never allow.", "bad_effect");
    const reason = reasonOf(body.reason);
    const { startsAt, expiresAt } = datesOf(body, now());
    const carriedOver = effect === "allow" && !!body.carriedOver;
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const same = (await store.exceptionsFor([userId], t)).filter((e) => !e.revokedAt && e.key === key && e.effect === effect);
      if (same.length) throw httpError(409, "This person already has that exception in the draft.", "already_exists");
      const id = await store.addException({ userId, key, effect, reason, carriedOver, startsAt, expiresAt }, actor.userId, t);
      return {
        result: { id },
        audit: { event: "access.exception.added", target: { type: "user", id: userId }, reason, details: { exceptionId: id, permission: key, effect, carriedOver, startsAt, expiresAt, draft: true } },
      };
    });
  };

  const revokeException = async (actor, userIdValue, exceptionIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const exceptionId = idOf(exceptionIdValue, "exception");
    const reason = reasonOf(body.reason);
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const e = await store.lockException(exceptionId, t);
      if (!e || e.userId !== userId) throw httpError(404, "That exception isn't on this person.", "not_found");
      if (e.revokedAt) throw httpError(409, "That exception has already ended.", "already_removed");
      await store.revokeException(exceptionId, reason, actor.userId, t);
      return { result: { id: exceptionId }, audit: { event: "access.exception.ended", target: { type: "user", id: userId }, reason, details: { exceptionId, permission: e.key, effect: e.effect, draft: true } } };
    });
  };

  /** items: [{ key, decision: "approve" | "letGo" }]. Each must match the current comparison exactly. */
  const decide = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const reason = reasonOf(body.reason);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 200) throw httpError(400, "Choose what to decide.", "nothing_to_decide");
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const ctx = await context();
      const { person: p, ownerUserId } = await loadPerson(userId);
      const [{ byUser }, decisions] = await Promise.all([store.configsFor([userId], t), store.decisionsFor([userId], t)]);
      const result = comparePerson(p, byUser.get(userId), decisions, { ...ctx, ownerUserId });
      const rowByKey = new Map(result.rows.map((r) => [r.key, r]));
      const saved = [];
      for (const item of items) {
        const row = rowByKey.get(String(item.key));
        const wanted = row && (row.status === "gain" ? "approve" : row.status === "loss" ? "letGo" : null);
        if (!row || !wanted || item.decision !== wanted) {
          throw httpError(409, "This person's access changed since the page was loaded. Reload and decide again.", "changed", { permission: item.key });
        }
        // eslint-disable-next-line no-await-in-loop
        const id = await store.addDecision(
          {
            userId,
            key: row.key,
            kind: row.status,
            decision: wanted,
            reason,
            basis: row.basis,
            catalogVersion: catalog.VERSION,
            policyVersion: routePolicies.VERSION,
            configVersion: ctx.versions.config,
            decidedBy: actor.userId,
          },
          t
        );
        saved.push({ id, key: row.key, kind: row.status, decision: wanted });
      }
      return { result: { saved }, audit: { event: "access.decision", target: { type: "user", id: userId }, reason, details: { decisions: saved, draft: true } } };
    });
  };

  const keysOf = (list, label) => {
    const keys = [...new Set((Array.isArray(list) ? list : []).map(String))];
    const unknown = keys.filter((k) => !catalog.has(k));
    if (unknown.length) throw httpError(400, `Unknown permission in ${label}: ${unknown.join(", ")}`, "unknown_permission");
    return keys;
  };
  const nameOf = (value) => {
    const name = String(value || "").trim();
    if (name.length < 2 || name.length > 80) throw httpError(400, "Give the role a name (2 to 80 characters).", "bad_name");
    return name;
  };

  const createRole = async (actor, body = {}) => {
    const name = nameOf(body.name);
    const description = String(body.description || "").trim().slice(0, 500) || null;
    const reason = reasonOf(body.reason);
    let permissions = keysOf(body.permissions, "the role");
    return change(actor, async (t) => {
      if (body.copyFromRoleId) {
        const from = (await store.listRoles(t)).find((r) => r.id === Number(body.copyFromRoleId));
        if (!from) throw httpError(404, "The role to copy doesn't exist.", "not_found");
        permissions = [...new Set([...permissions, ...from.permissions.map((p) => p.key).filter((k) => catalog.has(k))])];
      }
      const taken = (await store.listRoles(t)).some((r) => r.name.toLowerCase() === name.toLowerCase());
      if (taken) throw httpError(409, "A role with that name already exists.", "name_taken");
      const id = await store.createRole({ name, description, permissions }, actor.userId, t);
      return { result: { id }, audit: { event: "access.roleDef.created", target: { type: "role", id }, reason, details: { name, permissions, draft: true } } };
    });
  };

  const updateRole = async (actor, idValue, body = {}) => {
    const id = idOf(idValue, "role");
    const reason = reasonOf(body.reason);
    const add = keysOf(body.add, "the permissions to add");
    const remove = [...new Set((Array.isArray(body.remove) ? body.remove : []).map(String))];
    const name = body.name === undefined ? undefined : nameOf(body.name);
    const description = body.description === undefined ? undefined : String(body.description || "").trim().slice(0, 500);
    if (!add.length && !remove.length && name === undefined && description === undefined) throw httpError(400, "Nothing to change.", "nothing_to_change");
    return change(actor, async (t) => {
      const role = await store.lockRole(id, t);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (role.isSystem) throw httpError(409, `${role.name} is built in and can't be changed.`, "role_built_in");
      if (Number(body.version) !== role.version) throw httpError(409, "This role changed since the page was loaded. Reload and try again.", "changed");
      if (name !== undefined && name.toLowerCase() !== role.name.toLowerCase()) {
        const taken = (await store.listRoles(t)).some((r) => r.id !== id && r.name.toLowerCase() === name.toLowerCase());
        if (taken) throw httpError(409, "A role with that name already exists.", "name_taken");
      }
      await store.updateRole(id, { name, description, add, remove }, actor.userId, t);
      return {
        result: { id, version: role.version + 1 },
        audit: { event: "access.roleDef.changed", target: { type: "role", id }, reason, details: { name: name || role.name, added: add, removed: remove, version: role.version + 1, draft: true } },
      };
    });
  };

  return { overview, person, roles, catalog: catalogView, assignRole, removeRole, addException, revokeException, decide, createRole, updateRole, versions };
};

module.exports = { createAccessService, httpError };
