"use strict";

// The access review's actions (checkpoint 2): read the comparison, and change the configuration (roles, roles per
// person, exceptions, decisions). Every change runs in one transaction with the person (or role) row locked, adds 1 to
// the configuration counter and writes a row to the security history; if the history row can't be written, nothing is
// changed.
//
// Checkpoint 3 (docs/security/CHECKPOINT3-PLAN.md): the switch (who the new rules decide for), grant authority (which
// roles a person other than the owner may give), previews before saving, retiring roles, the security history page,
// and the containment rule for people managing others on the Users page. Every change that can alter someone's access
// raises their access version in the same transaction, so their next request anywhere uses the new access. For people
// not switched over, the configuration is still a draft: today's checks decide for them.

const catalog = require("./catalog");
const routePolicies = require("./routePolicies");
const { comparePerson, suggestRole, ROUTES_BY_KEY, ALSO_OPENS } = require("./review");
const screens = require("./screens");
const { effectiveAccess } = require("./engine");
const { toDb, iso } = require("./store");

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

/** A role that gives admin-category or owner-controlled permissions can never be in anyone's grant authority. */
const tooPowerful = (keys) => keys.filter((k) => {
  const e = catalog.get(k);
  return e && (e.category === "admin" || e.ownerControlled);
});

/**
 * deps = { sequelize, store, today (createTodayLoader), audit ({ record, verify }), now: () => ms,
 *          onChange: (configVersion) => void, enforcer (enforce.js; refreshed after a change), purchasing ({ evaluate }) }
 */
const createAccessService = ({ sequelize, store, today, audit, now = () => Date.now(), onChange = () => {}, enforcer = null, purchasing = null }) => {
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

  const summary = (person, result, suggestion, config, switched = false) => ({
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
    switched,
    readyToSwitch: person.owner || (result.complete && result.counts.conflicts === 0),
  });

  /** Who the new rules decide for now: { mode, ids: Set, ownerUserId }. */
  const switchedNow = async (transaction = null) => {
    if (!(await store.cp3Ready())) return { mode: "off", ids: new Set(), all: false };
    const { enforceMode } = await store.settings(transaction);
    const rows = enforceMode === "off" ? [] : await store.switchedRows(transaction);
    return { mode: enforceMode, ids: new Set(rows.map((r) => r.userId)), all: enforceMode === "all" };
  };
  const isSwitched = (sw, person) => sw.mode !== "off" && (sw.ids.has(person.id) || (sw.all && !person.owner));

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
    const sw = await switchedNow();
    list.forEach((p) => {
      p.switched = isSwitched(sw, p);
    });
    return {
      versions: ctx.versions,
      draft: sw.mode === "off",
      enforceMode: sw.mode,
      shadowMode: settings.shadowMode,
      people: list,
      totals: {
        people: list.length,
        active: list.filter((p) => p.active).length,
        configured: list.filter((p) => p.configured).length,
        complete: list.filter((p) => p.complete).length,
        switched: list.filter((p) => p.switched).length,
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
    const sw = await switchedNow();
    const [grants, switchHistory] = await Promise.all([store.grantsFor([userId]), store.switchHistoryFor(userId)]);
    const routeDetail = (keys) =>
      keys.map((k) => {
        const r = result.routes.get(k);
        return { route: k, today: r.today, proposed: r.proposed };
      });
    return {
      versions: ctx.versions,
      draft: !isSwitched(sw, p),
      enforceMode: sw.mode,
      grants,
      switchHistory,
      person: summary(p, result, suggestion, config, isSwitched(sw, p)),
      rows: result.rows.map((row) => ({ ...row, routes: routeDetail([...new Set([...(ROUTES_BY_KEY.get(row.key) || []), ...row.gained])]) })),
      // The screens this person would open once switched over, and the parts of them that stay closed.
      screens: p.active ? screens.screensFor(result.access, { admin: p.admin }) : [],
      assignments: config.assignments,
      exceptions: config.allExceptions,
      decisions: decisions.slice().reverse(),
      history,
      roles: roles.map((r) => ({ id: r.id, name: r.name, assignable: r.assignable && !r.isSystem && !r.retiredAt, version: r.version, retired: !!r.retiredAt, tooPowerful: tooPowerful(r.permissions.map((x) => x.key)).length > 0 })),
    };
  };

  /** What a role gives on its own, as if the owner had given it (owner-only permissions included). */
  const roleAccess = (r) =>
    effectiveAccess(
      { isOwner: false, ownerUserId: -1, roles: [{ id: r.id, assignedBy: -1, permissions: r.permissions.map((x) => ({ key: x.key, addedBy: -1 })) }], exceptions: [] },
      now()
    );

  const roles = async () => {
    const [list, assignments] = await Promise.all([store.listRoles(), store.query("SELECT roleId, COUNT(*) AS n FROM accessUserRoles WHERE removedAt IS NULL GROUP BY roleId")]);
    const used = new Map(assignments.map((a) => [Number(a.roleId), Number(a.n)]));
    const sw = await switchedNow();
    return {
      versions: await versions(),
      draft: sw.mode === "off",
      roles: list.map((r) => ({
        ...r,
        people: used.get(r.id) || 0,
        unknown: r.permissions.filter((p) => !catalog.has(p.key)).map((p) => p.key),
        tooPowerful: tooPowerful(r.permissions.map((p) => p.key)),
        // The screens this role opens on its own, as if the owner gave it (an Administrator's admins-only screens come
        // from their role on the Users page, not from this role).
        screens: screens.screensFor(roleAccess(r)),
      })),
    };
  };

  const catalogView = () => ({
    version: catalog.VERSION,
    policyVersion: routePolicies.VERSION,
    modules: catalog.MODULES,
    permissions: catalog.ALL.map((e) => ({ ...e, routes: ROUTES_BY_KEY.get(e.key) || [], alsoOpens: ALSO_OPENS.get(e.key) || [], screens: screens.usedOn(e.key) })),
    retired: Object.entries(catalog.RETIRED).map(([key, [label, job]]) => ({ key, label, job })),
  });

  // Changes ------------------------------------------------------------------------------------------------------------

  const change = async (actor, fn) => {
    const result = await db().transaction(async (t) => {
      const out = await fn(t);
      const configVersion = await store.bumpConfigVersion(actor.userId, t);
      // Everyone whose access this can alter: their next request (in any process) uses the new access.
      const bump = new Set(out.bump || []);
      if (out.bumpRole) (await store.roleHolders(out.bumpRole, t)).forEach((id) => bump.add(id));
      await store.bumpAccessVersions([...bump], t);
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
    try {
      if (enforcer) enforcer.refresh();
    } catch (error) {
      // the switch re-reads itself within 2 seconds anyway
    }
    return result;
  };

  /** "draft" (not switched) or live, for the history row of a change to one person. */
  const liveness = async (userId, t) => {
    const sw = await switchedNow(t);
    const owner = await today.ownerUserId();
    const switched = isSwitched(sw, { id: userId, owner: owner !== null && owner === userId });
    return { draft: !switched, enforced: switched };
  };

  const lockPerson = async (userId, t) => {
    const [[row]] = await db().query("SELECT id FROM Users WHERE id = :userId FOR UPDATE", { replacements: { userId }, transaction: t });
    if (!row) throw httpError(404, "That person doesn't exist.", "not_found");
    const owner = await today.ownerUserId();
    if (owner !== null && owner === userId) {
      throw httpError(409, "The owner holds everything; there is nothing to give or take away.", "owner_holds_everything");
    }
  };

  // opts.within(t, role): an extra check inside the transaction (the Users page: the containment rule).
  const assignRole = async (actor, userIdValue, body = {}, opts = {}) => {
    const userId = idOf(userIdValue, "person");
    const roleId = idOf(body.roleId, "role");
    const reason = reasonOf(body.reason);
    const { startsAt, expiresAt } = datesOf(body, now());
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const role = await store.lockRole(roleId, t);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (!role.assignable || role.isSystem) throw httpError(409, `${role.name} can't be given to anyone.`, "role_not_assignable");
      if (role.retired) throw httpError(409, `${role.name} is retired. Bring it back on the Roles page first.`, "role_retired");
      if (opts.within) await opts.within(t, role);
      const existing = (await store.assignmentsFor([userId], t)).filter((a) => !a.removedAt && a.roleId === roleId);
      if (existing.length) throw httpError(409, `This person already has ${role.name}.`, "already_assigned");
      const id = await store.addAssignment({ userId, roleId, roleVersion: role.version, reason, startsAt, expiresAt }, actor.userId, t);
      return {
        result: { id },
        bump: [userId],
        audit: { event: "access.role.assigned", target: { type: "user", id: userId }, reason, details: { assignmentId: id, roleId, role: role.name, roleVersion: role.version, startsAt, expiresAt, ...(await liveness(userId, t)) } },
      };
    });
  };

  const removeRole = async (actor, userIdValue, assignmentIdValue, body = {}, opts = {}) => {
    const userId = idOf(userIdValue, "person");
    const assignmentId = idOf(assignmentIdValue, "role");
    const reason = reasonOf(body.reason);
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      const a = await store.lockAssignment(assignmentId, t);
      if (!a || a.userId !== userId) throw httpError(404, "That role isn't on this person.", "not_found");
      if (a.removedAt) throw httpError(409, "That role was already taken back.", "already_removed");
      if (opts.within) await opts.within(t, { id: a.roleId, name: a.roleName });
      await store.removeAssignment(assignmentId, reason, actor.userId, t);
      return {
        result: { id: assignmentId },
        bump: [userId],
        audit: { event: "access.role.removed", target: { type: "user", id: userId }, reason, details: { assignmentId, roleId: a.roleId, role: a.roleName, ...(await liveness(userId, t)) } },
      };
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
      if (same.length) throw httpError(409, "This person already has that exception.", "already_exists");
      const id = await store.addException({ userId, key, effect, reason, carriedOver, startsAt, expiresAt }, actor.userId, t);
      return {
        result: { id },
        bump: [userId],
        audit: { event: "access.exception.added", target: { type: "user", id: userId }, reason, details: { exceptionId: id, permission: key, effect, carriedOver, startsAt, expiresAt, ...(await liveness(userId, t)) } },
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
      return {
        result: { id: exceptionId },
        bump: [userId],
        audit: { event: "access.exception.ended", target: { type: "user", id: userId }, reason, details: { exceptionId, permission: e.key, effect: e.effect, ...(await liveness(userId, t)) } },
      };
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
      return { result: { saved }, audit: { event: "access.decision", target: { type: "user", id: userId }, reason, details: { decisions: saved, ...(await liveness(userId, t)) } } };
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
      return { result: { id }, audit: { event: "access.roleDef.created", target: { type: "role", id }, reason, details: { name, description, permissions, copiedFrom: body.copyFromRoleId ? Number(body.copyFromRoleId) : null } } };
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
      const powerful = tooPowerful(add);
      if (powerful.length && (await store.cp3Ready())) {
        const [[g]] = [await store.query("SELECT COUNT(*) AS n FROM accessGrantAuthority WHERE roleId = :id AND openSlot = 1", { id }, t)];
        if (Number(g && g.n) > 0) {
          throw httpError(
            409,
            `Someone may give ${role.name} to others. A role with ${powerful.join(", ")} can't be given by anyone but you: take ${role.name} out of their grant authority first.`,
            "role_in_grant_authority"
          );
        }
      }
      await store.updateRole(id, { name, description, add, remove }, actor.userId, t);
      return {
        result: { id, version: role.version + 1 },
        bumpRole: id,
        audit: {
          event: "access.roleDef.changed",
          target: { type: "role", id },
          reason,
          details: { name: name || role.name, renamedFrom: name !== undefined && name !== role.name ? role.name : undefined, description, added: add, removed: remove, version: role.version + 1 },
        },
      };
    });
  };

  // Checkpoint 3 -----------------------------------------------------------------------------------------------------

  const needCp3 = async () => {
    if (!(await store.cp3Ready())) {
      throw httpError(503, "Checkpoint 3's database change isn't applied yet. Run the migration (docs/security/CHECKPOINT3-DEPLOY.md).", "access_tables_missing");
    }
  };
  const lockAnyPerson = async (userId, t) => {
    const [[row]] = await db().query("SELECT id FROM Users WHERE id = :userId FOR UPDATE", { replacements: { userId }, transaction: t });
    if (!row) throw httpError(404, "That person doesn't exist.", "not_found");
  };
  const namesOf = async (ids) => {
    const list = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (!list.length) return new Map();
    const rows = await store.query("SELECT id, name, username, email FROM Users WHERE id IN (:list)", { list });
    return new Map(rows.map((r) => [Number(r.id), r.name || r.username || r.email || `#${r.id}`]));
  };
  const entryView = (key) => {
    const e = catalog.get(key);
    // A permission merged into a job on Dec 14 keeps its old name in the history, with the job it is part of now.
    return { key, label: catalog.labelOf(key), module: e ? e.module : null, sensitive: e ? e.sensitive || null : null };
  };
  const accessOf = (config, ownerUserId, at) =>
    effectiveAccess({ isOwner: false, ownerUserId, roles: config.roles, exceptions: config.exceptions }, at);
  const diff = (before, after) => ({
    gains: [...after.allowed].filter((k) => !before.allowed.has(k)).sort().map(entryView),
    losses: [...before.allowed].filter((k) => !after.allowed.has(k)).sort().map(entryView),
  });

  /** A person's review as the switch needs it: every gain approved, every loss decided, nothing outdated, no conflicts. */
  const reviewOf = async (userId, t = null) => {
    const ctx = await context();
    const { person: p, ownerUserId } = await loadPerson(userId);
    const [{ byUser }, decisions] = await Promise.all([store.configsFor([userId], t), store.decisionsFor([userId], t)]);
    const result = comparePerson(p, byUser.get(userId), decisions, { ...ctx, ownerUserId });
    return { person: p, result, done: p.owner || (result.complete && result.counts.conflicts === 0) };
  };
  const notDone = (p, result) => {
    const parts = [];
    if (!result.configured) parts.push("no roles or exceptions yet");
    if (result.counts.pending) parts.push(`${result.counts.pending} to decide`);
    if (result.counts.outdated) parts.push(`${result.counts.outdated} outdated`);
    if (result.counts.conflicts) parts.push(`${result.counts.conflicts} conflict${result.counts.conflicts === 1 ? "" : "s"}`);
    return httpError(409, `${p.name}'s review isn't done (${parts.join(", ")}). Finish it on the Access review page first.`, "review_not_done", {
      person: p.id,
      counts: result.counts,
    });
  };
  const forcedOffError = () =>
    httpError(409, "ACCESS_ENFORCE=off is set on the server, so nobody can be switched over. Remove it and restart the backend first.", "forced_off");

  /** The switch: its position, who is switched over, and how it has been doing (last 24 hours, every process). */
  const enforcementView = async () => {
    const ready = await store.cp3Ready();
    const settings = await store.settings();
    const people = ready ? await store.switchedRows() : [];
    const by = await namesOf(people.map((p) => p.startedBy));
    let health = null;
    if (ready) {
      const from = toDb(now() - 24 * 60 * 60 * 1000).slice(0, 19);
      const [sum] = await store.query(
        `SELECT COALESCE(SUM(allowed), 0) AS allowed, COALESCE(SUM(refused), 0) AS refused, COALESCE(SUM(failures), 0) AS failures,
                COUNT(DISTINCT process) AS processes, ${iso("MAX(lastSeenAt)", "lastSeenAt")}
           FROM accessEnforcementHealth WHERE hour >= :from`,
        { from }
      );
      const errors = await store.query(
        `SELECT process, lastError, ${iso("lastSeenAt")} FROM accessEnforcementHealth WHERE hour >= :from AND lastError IS NOT NULL ORDER BY lastSeenAt DESC LIMIT 5`,
        { from }
      );
      health = {
        allowed: Number(sum.allowed),
        refused: Number(sum.refused),
        failures: Number(sum.failures),
        processes: Number(sum.processes),
        lastSeenAt: sum.lastSeenAt,
        errors,
      };
    }
    return {
      ready,
      mode: settings.enforceMode,
      forcedOff: enforcer ? enforcer.forcedOff() : false,
      people: people.map((p) => ({ ...p, startedByName: by.get(p.startedBy) || null })),
      health,
      here: enforcer ? enforcer.status() : null,
    };
  };

  /** Switches one person over to the new rules. Only when their review is done. */
  const switchOn = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const reason = reasonOf(body.reason);
    await needCp3();
    if (enforcer && enforcer.forcedOff()) throw forcedOffError();
    return change(actor, async (t) => {
      await lockAnyPerson(userId, t);
      if (await store.lockSwitch(userId, t)) throw httpError(409, "This person is already switched over.", "already_switched");
      const { person: p, result, done } = await reviewOf(userId, t);
      if (!done) throw notDone(p, result);
      const { enforceMode } = await store.settings(t);
      await store.startSwitch(userId, reason, actor.userId, t);
      const mode = enforceMode === "off" ? "some" : enforceMode;
      if (enforceMode === "off") await store.setSetting("enforceMode", "some", actor.userId, t);
      return {
        result: { userId, mode },
        bump: [userId],
        audit: { event: "access.switch.on", target: { type: "user", id: userId }, reason, details: { mode, from: enforceMode, routesProposed: result.counts.routesProposed } },
      };
    });
  };

  /** Switches one person back to today's checks. */
  const switchOff = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const reason = reasonOf(body.reason);
    await needCp3();
    return change(actor, async (t) => {
      await lockAnyPerson(userId, t);
      const open = await store.lockSwitch(userId, t);
      const { enforceMode } = await store.settings(t);
      if (!open) {
        if (enforceMode === "all") {
          throw httpError(409, "The switch is on Everyone. Move it to Some people (or Off) to switch one person back.", "switch_is_everyone");
        }
        throw httpError(409, "This person isn't switched over.", "not_switched");
      }
      await store.endSwitch(userId, reason, actor.userId, t);
      let mode = enforceMode;
      if (enforceMode === "some" && (await store.switchedRows(t)).length === 0) {
        await store.setSetting("enforceMode", "off", actor.userId, t);
        mode = "off";
      }
      return {
        result: { userId, mode, stillSwitched: mode === "all" },
        bump: [userId],
        audit: { event: "access.switch.off", target: { type: "user", id: userId }, reason, details: { mode, from: enforceMode } },
      };
    });
  };

  /** Off (everyone back to today's checks), Some people (only those switched one by one) or Everyone. */
  const setMode = async (actor, body = {}) => {
    const mode = String(body.mode || "");
    if (!["off", "some", "all"].includes(mode)) throw httpError(400, "Choose Off, Some people or Everyone.", "bad_mode");
    const reason = reasonOf(body.reason);
    await needCp3();
    if (mode === "all") {
      if (enforcer && enforcer.forcedOff()) throw forcedOffError();
      const view = await overview();
      const waiting = view.people.filter((p) => p.active && !p.owner && !p.readyToSwitch);
      if (waiting.length) {
        throw httpError(409, `Not everyone's review is done: ${waiting.map((p) => p.name).join(", ")}.`, "review_not_done", {
          people: waiting.map((p) => ({ id: p.id, name: p.name })),
        });
      }
    }
    return change(actor, async (t) => {
      const { enforceMode: before } = await store.settings(t);
      if (before === mode) throw httpError(409, "The switch is already there.", "no_change");
      if (mode === "some" && before === "off") {
        throw httpError(409, "Switch people over one by one on their page: the switch moves to Some people by itself.", "switch_people_one_by_one");
      }
      const ended = mode === "off" ? await store.endAllSwitches(reason, actor.userId, t) : [];
      await store.setSetting("enforceMode", mode, actor.userId, t);
      return {
        result: { mode, ended },
        bump: ended,
        audit: { event: "access.switch.mode", target: { type: "setting", id: "enforceMode" }, reason, details: { from: before, to: mode, ended } },
      };
    });
  };

  // Grant authority: the roles a person other than the owner may give (owner only, decision 6).

  const addGrant = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const roleId = idOf(body.roleId, "role");
    const reason = reasonOf(body.reason);
    await needCp3();
    return change(actor, async (t) => {
      await lockPerson(userId, t);
      await store.lockRole(roleId, t);
      const role = (await store.listRoles(t)).find((r) => r.id === roleId);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (!role.assignable || role.isSystem) throw httpError(409, `${role.name} can't be given to anyone.`, "role_not_assignable");
      if (role.retiredAt) throw httpError(409, `${role.name} is retired.`, "role_retired");
      const powerful = tooPowerful(role.permissions.map((p) => p.key));
      if (powerful.length) {
        throw httpError(409, `${role.name} gives ${powerful.join(", ")}, which only you can give. It can't be in anyone's grant authority.`, "role_too_powerful");
      }
      if ((await store.grantsFor([userId], t)).some((g) => g.roleId === roleId)) {
        throw httpError(409, `This person may already give ${role.name}.`, "already_exists");
      }
      const id = await store.addGrant({ userId, roleId, reason }, actor.userId, t);
      return { result: { id }, audit: { event: "access.grant.added", target: { type: "user", id: userId }, reason, details: { grantId: id, roleId, role: role.name } } };
    });
  };

  const revokeGrant = async (actor, userIdValue, grantIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const grantId = idOf(grantIdValue, "grant");
    const reason = reasonOf(body.reason);
    await needCp3();
    return change(actor, async (t) => {
      await lockAnyPerson(userId, t);
      const g = await store.lockGrant(grantId, t);
      if (!g || g.userId !== userId) throw httpError(404, "That isn't in this person's grant authority.", "not_found");
      if (!g.open) throw httpError(409, "That was already taken back.", "already_removed");
      await store.revokeGrant(grantId, reason, actor.userId, t);
      return { result: { id: grantId }, audit: { event: "access.grant.ended", target: { type: "user", id: userId }, reason, details: { grantId, roleId: g.roleId } } };
    });
  };

  // Previews: what a change would do, before it is saved.

  /**
   * One change to one person: { addRole: { roleId, startsAt, expiresAt } } | { removeAssignment: id }
   * | { addException: { key, effect, startsAt, expiresAt } } | { endException: id }. Returns { gains, losses } now.
   */
  const previewPerson = async (actor, userIdValue, body = {}) => {
    const userId = idOf(userIdValue, "person");
    const { person: p, ownerUserId } = await loadPerson(userId);
    if (p.owner) return { person: { id: p.id, name: p.name }, owner: true, gains: [], losses: [] };
    const { roles, byUser } = await store.configsFor([userId]);
    const config = byUser.get(userId);
    const at = now();
    const next = { roles: [...config.roles], exceptions: [...config.exceptions] };
    if (body.addRole) {
      const roleId = Number(body.addRole.roleId);
      const role = roles.find((r) => r.id === roleId);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      const { startsAt, expiresAt } = datesOf(body.addRole, at);
      next.roles.push({ assignmentId: 0, roleId, name: role.name, permissions: role.permissions, startsAt: startsAt && startsAt.toISOString(), expiresAt: expiresAt && expiresAt.toISOString(), assignedBy: actor.userId });
    } else if (body.removeAssignment) {
      next.roles = next.roles.filter((r) => r.assignmentId !== Number(body.removeAssignment));
    } else if (body.addException) {
      const key = String(body.addException.key || "");
      if (!catalog.has(key)) throw httpError(400, "Unknown permission.", "unknown_permission");
      const effect = body.addException.effect === "deny" ? "deny" : "allow";
      const { startsAt, expiresAt } = datesOf(body.addException, at);
      next.exceptions.push({ id: 0, userId, key, effect, startsAt: startsAt && startsAt.toISOString(), expiresAt: expiresAt && expiresAt.toISOString(), carriedOver: false, createdBy: actor.userId });
    } else if (body.endException) {
      next.exceptions = next.exceptions.filter((e) => e.id !== Number(body.endException));
    } else {
      throw httpError(400, "Nothing to preview.", "nothing_to_preview");
    }
    const after = accessOf(next, ownerUserId, at);
    return { person: { id: p.id, name: p.name }, ...diff(accessOf(config, ownerUserId, at), after), conflictsAfter: after.conflicts.length };
  };

  /** A change to a role's permissions: who would gain and who would lose what, now. */
  const previewRole = async (actor, idValue, body = {}) => {
    const id = idOf(idValue, "role");
    const add = keysOf(body.add, "the permissions to add");
    const remove = new Set((Array.isArray(body.remove) ? body.remove : []).map(String));
    const holders = await store.roleHolders(id);
    const { roles, byUser } = await store.configsFor(holders);
    const role = roles.find((r) => r.id === id);
    if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
    const have = new Set(role.permissions.map((p) => p.key));
    const permissions = [...role.permissions.filter((p) => !remove.has(p.key)), ...add.filter((k) => !have.has(k)).map((key) => ({ key, addedBy: actor.userId }))];
    const ownerUserId = await today.ownerUserId();
    const names = await namesOf(holders);
    const at = now();
    const people = [];
    for (const userId of holders) {
      const config = byUser.get(userId);
      const changed = { ...config, roles: config.roles.map((r) => (r.roleId === id ? { ...r, permissions } : r)) };
      const d = diff(accessOf(config, ownerUserId, at), accessOf(changed, ownerUserId, at));
      people.push({ id: userId, name: names.get(userId) || `#${userId}`, ...d });
    }
    return { role: { id, name: role.name }, holders: holders.length, people };
  };

  // Roles: retire one nobody holds, bring it back, its history.

  const retireRole = async (actor, idValue, body = {}) => {
    const id = idOf(idValue, "role");
    const reason = reasonOf(body.reason);
    await needCp3();
    return change(actor, async (t) => {
      const role = await store.lockRole(id, t);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (role.isSystem) throw httpError(409, `${role.name} is built in.`, "role_built_in");
      if (role.retired) throw httpError(409, `${role.name} is already retired.`, "already_retired");
      const holders = await store.roleHolders(id, t);
      if (holders.length) {
        throw httpError(409, `${holders.length} ${holders.length === 1 ? "person still has" : "people still have"} ${role.name}. Take it back from them first.`, "role_in_use", { people: holders.length });
      }
      await store.setRetired(id, true, actor.userId, t);
      const ended = await store.revokeGrantsForRole(id, "The role was retired", actor.userId, t);
      return { result: { id }, audit: { event: "access.roleDef.retired", target: { type: "role", id }, reason, details: { name: role.name, grantAuthorityEnded: ended } } };
    });
  };

  const restoreRole = async (actor, idValue, body = {}) => {
    const id = idOf(idValue, "role");
    const reason = reasonOf(body.reason);
    await needCp3();
    return change(actor, async (t) => {
      const role = await store.lockRole(id, t);
      if (!role) throw httpError(404, "That role doesn't exist.", "not_found");
      if (!role.retired) throw httpError(409, `${role.name} isn't retired.`, "not_retired");
      await store.setRetired(id, false, actor.userId, t);
      return { result: { id }, audit: { event: "access.roleDef.restored", target: { type: "role", id }, reason, details: { name: role.name } } };
    });
  };

  const roleHistory = async (idValue) => {
    const id = idOf(idValue, "role");
    const rows = await store.roleHistory(id);
    const names = await namesOf(rows.map((r) => r.actorUserId));
    return { id, rows: rows.map((r) => ({ ...r, actorName: names.get(r.actorUserId) || null })) };
  };

  // The security history page (owner).

  const history = async (query = {}) => {
    const rows = await store.securityHistory({
      userId: query.userId ? idOf(query.userId, "person") : null,
      event: query.event ? String(query.event).slice(0, 64) : null,
      from: query.from ? dateOf(query.from, "From") : null,
      to: query.to ? dateOf(query.to, "To") : null,
      before: query.before ? idOf(query.before, "page") : null,
      limit: query.limit,
    });
    const ids = [];
    rows.forEach((r) => {
      if (r.actorUserId) ids.push(r.actorUserId);
      if (r.targetType === "user" && r.targetId) ids.push(Number(r.targetId));
    });
    const names = await namesOf(ids);
    return {
      rows: rows.map((r) => ({
        ...r,
        actorName: r.actorUserId ? names.get(r.actorUserId) || null : null,
        targetName: r.targetType === "user" ? names.get(Number(r.targetId)) || null : null,
      })),
      next: rows.length ? rows[rows.length - 1].seq : null,
    };
  };
  const verifyHistory = async () => {
    const started = now();
    const result = await audit.verify();
    return { ...result, checkedAt: new Date(now()).toISOString(), ms: now() - started };
  };

  // The Users page: people managing others (decision 6).

  /**
   * The containment rule: someone other than the owner acts only on accounts whose whole access is within what they
   * may give. Not on themselves, not on the owner, not on an Administrator; the person's roles must all be in their
   * grant authority (or give nothing); no "also allow" exceptions; not on the Operating Expenses list or named in a
   * Purchasing area; and, while the person isn't switched over, no ticks (they decide for them today).
   * t: the caller's transaction, which already holds the person's row.
   */
  const containment = async (actor, targetIdValue, t = null) => {
    if (actor.isOwner) return { ok: true };
    const targetId = idOf(targetIdValue, "person");
    const no = (code, why) => ({ ok: false, code, why });
    if (targetId === Number(actor.userId)) return no("self", "You can't change your own access or account here. Ask the owner.");
    const ownerUserId = await today.ownerUserId();
    if (ownerUserId !== null && ownerUserId === targetId) return no("owner", "Only the owner can change the owner's account.");
    const [[u]] = await db().query("SELECT id, role FROM Users WHERE id = :targetId", { replacements: { targetId }, transaction: t });
    if (!u) throw httpError(404, "That person doesn't exist.", "not_found");
    if (u.role === "admin") return no("admin", "This person is an Administrator. Only the owner can change their account.");
    const at = now();
    const [{ byUser }, grants, ticks, sw] = await Promise.all([
      store.configsFor([targetId], t),
      store.grantsFor([actor.userId], t),
      store.ticksFor([targetId], t),
      switchedNow(t),
    ]);
    const config = byUser.get(targetId);
    const mine = new Set(grants.map((g) => g.roleId));
    const ended = (r) => r.expiresAt && Date.parse(r.expiresAt) <= at;
    const outside = config.roles.filter((r) => !ended(r) && !mine.has(r.roleId) && r.permissions.some((p) => catalog.has(p.key)));
    if (outside.length) return no("roles", `This person has ${outside.map((r) => r.name).join(", ")}, which you may not give.`);
    if (config.exceptions.some((e) => e.effect === "allow" && !ended(e))) {
      return no("exceptions", 'This person has "also allow" exceptions, which only the owner gives.');
    }
    const targetSwitched = isSwitched(sw, { id: targetId, owner: false });
    if (!targetSwitched && (ticks.get(targetId) || []).length) {
      return no("ticks", "This person still has permission ticks, which decide for them until they are switched over. Ask the owner.");
    }
    const { people } = await today.load([targetId]);
    const p = people.get(targetId);
    if (p && p.opexLevel) return no("opex", "This person is on the Operating Expenses list. Ask the owner.");
    if (p && purchasing) {
      for (const [check, allowed] of p.purchasing) {
        if (!allowed) continue;
        const [area, need] = check.split("/");
        // eslint-disable-next-line no-await-in-loop
        const anyone = await purchasing.evaluate({ id: 0, role: "listing" }, area, need).catch(() => ({ allowed: true }));
        if (!anyone.allowed) return no("purchasing", "This person is named in a Purchasing area. Ask the owner.");
      }
    }
    return { ok: true };
  };

  /** Whether the new rules decide for this person now: { mode, switched }. */
  const switchedStateOf = async (userIdValue) => {
    const userId = idOf(userIdValue, "person");
    const sw = await switchedNow();
    const owner = await today.ownerUserId();
    return { mode: sw.mode, switched: isSwitched(sw, { id: userId, owner: owner !== null && owner === userId }) };
  };

  /** Roles a person may give: the owner every role that can be given; others their grant authority. */
  const givableBy = async (actor, roles) => {
    const usable = roles.filter((r) => r.assignable && !r.isSystem && !r.retiredAt);
    if (actor.isOwner) return usable;
    if (!(await store.cp3Ready())) return [];
    const grants = await store.grantsFor([actor.userId]);
    const mine = new Set(grants.map((g) => g.roleId));
    return usable.filter((r) => mine.has(r.id));
  };

  /** The Users page list: roles, exceptions and whether switched, per person. */
  const peopleSummary = async () => {
    const ids = (await store.query("SELECT id FROM Users")).map((r) => Number(r.id));
    const [{ byUser }, sw, ownerUserId] = await Promise.all([store.configsFor(ids), switchedNow(), today.ownerUserId()]);
    return {
      enforceMode: sw.mode,
      people: ids.map((id) => {
        const c = byUser.get(id);
        return {
          id,
          owner: ownerUserId === id,
          roles: c.roles.map((r) => ({ name: r.name, startsAt: r.startsAt, expiresAt: r.expiresAt })),
          exceptions: c.exceptions.length,
          switched: isSwitched(sw, { id, owner: ownerUserId === id }),
        };
      }),
    };
  };

  /** One person on the Users page: roles, exceptions, what they can do (by module), what the viewer may do here. */
  const userAccess = async (viewer, userIdValue) => {
    const userId = idOf(userIdValue, "person");
    const { person: p, ownerUserId } = await loadPerson(userId);
    const [{ roles, byUser }, sw] = await Promise.all([store.configsFor([userId]), switchedNow()]);
    const config = byUser.get(userId);
    const at = now();
    const access = p.owner ? effectiveAccess({ isOwner: true }, at) : accessOf(config, ownerUserId, at);
    const modules = new Map();
    for (const key of [...access.allowed].sort()) {
      const e = catalog.get(key);
      if (!e) continue;
      if (!modules.has(e.module)) modules.set(e.module, []);
      modules.get(e.module).push({ key, label: e.label, category: e.category, sensitive: e.sensitive || null });
    }
    const [givable, manage, grants] = await Promise.all([
      givableBy(viewer, roles),
      containment(viewer, userId),
      viewer.isOwner ? store.grantsFor([userId]) : Promise.resolve([]),
    ]);
    const names = await namesOf([...config.assignments.map((a) => a.assignedBy), ...config.exceptions.map((e) => e.createdBy)]);
    return {
      person: { id: p.id, name: p.name, username: p.username, active: p.active, owner: p.owner, admin: p.admin },
      switched: isSwitched(sw, p),
      enforceMode: sw.mode,
      roles: config.assignments
        .filter((a) => !a.removedAt)
        .map((a) => ({ id: a.id, roleId: a.roleId, name: a.roleName, reason: a.reason, startsAt: a.startsAt, expiresAt: a.expiresAt, assignedAt: a.assignedAt, assignedByName: names.get(a.assignedBy) || null })),
      exceptions: config.exceptions.map((e) => ({ ...e, label: entryView(e.key).label, createdByName: names.get(e.createdBy) || null })),
      canDo: [...modules.entries()].map(([module, permissions]) => ({ module, label: catalog.MODULES[module] || module, permissions })),
      conflicts: access.conflicts,
      validUntil: access.validUntil ? new Date(access.validUntil).toISOString() : null,
      givable: givable.map((r) => ({ id: r.id, name: r.name, description: r.description })),
      youMayManage: manage,
      viewerIsOwner: !!viewer.isOwner,
      grants: viewer.isOwner ? grants : undefined,
    };
  };

  /** Gives a role on the Users page: the owner any role; others a role in their grant authority, within the rule. */
  const manageAssignRole = async (actor, userIdValue, body = {}) => {
    if (actor.isOwner) return assignRole(actor, userIdValue, body);
    await needCp3();
    const userId = idOf(userIdValue, "person");
    return assignRole(actor, userId, body, {
      within: async (t, role) => {
        const grants = await store.grantsFor([actor.userId], t);
        if (!grants.some((g) => g.roleId === role.id)) throw httpError(403, `You may not give ${role.name}. Ask the owner.`, "outside_your_authority");
        const c = await containment(actor, userId, t);
        if (!c.ok) throw httpError(403, c.why, "outside_your_authority", { rule: c.code });
      },
    });
  };
  const manageRemoveRole = async (actor, userIdValue, assignmentIdValue, body = {}) => {
    if (actor.isOwner) return removeRole(actor, userIdValue, assignmentIdValue, body);
    await needCp3();
    const userId = idOf(userIdValue, "person");
    return removeRole(actor, userId, assignmentIdValue, body, {
      within: async (t) => {
        const c = await containment(actor, userId, t);
        if (!c.ok) throw httpError(403, c.why, "outside_your_authority", { rule: c.code });
      },
    });
  };
  /** Previews on the Users page: giving or taking back a role. */
  const managePreview = async (actor, userIdValue, body = {}) => {
    const allowed = body.addRole ? { addRole: body.addRole } : body.removeAssignment ? { removeAssignment: body.removeAssignment } : null;
    if (!allowed) throw httpError(400, "Nothing to preview.", "nothing_to_preview");
    return previewPerson(actor, userIdValue, allowed);
  };

  return {
    overview,
    person,
    roles,
    catalog: catalogView,
    assignRole,
    removeRole,
    addException,
    revokeException,
    decide,
    createRole,
    updateRole,
    versions,
    enforcementView,
    switchOn,
    switchOff,
    setMode,
    addGrant,
    revokeGrant,
    previewPerson,
    previewRole,
    retireRole,
    restoreRole,
    roleHistory,
    history,
    verifyHistory,
    containment,
    switchedStateOf,
    peopleSummary,
    userAccess,
    manageAssignRole,
    manageRemoveRole,
    managePreview,
  };
};

module.exports = { createAccessService, httpError };
