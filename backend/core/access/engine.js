"use strict";

// The new access check (checkpoint 2, docs/permissions/PERMISSIONS-DESIGN.md section 2). Pure functions: no database,
// no clock of its own. Nothing here decides a real request until checkpoint 3; shadow mode and the review page use it.
//
// effective = (permissions of active roles + active "also allow" exceptions)
//             minus active "never allow" exceptions
//             minus permissions whose dependencies aren't in effect (a dependency is never added for you)
//             minus owner-controlled permissions not given by the owner
// The owner holds everything. "Never allow" always wins, including over dependencies: if a dependency is denied, the
// permission that needs it is off too, and the conflict is reported.

const catalog = require("./catalog");

const toTime = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const t = typeof value === "number" ? value : value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(t) ? t : null;
};

/** In force at `now`: started, not ended, not taken back. */
const activeAt = (item, now) => {
  const starts = toTime(item.startsAt);
  const ends = toTime(item.expiresAt);
  if (item.removedAt || item.revokedAt) return false;
  if (starts !== null && starts > now) return false;
  if (ends !== null && ends <= now) return false;
  return true;
};

/** The next moment after `now` when an item starts or ends (the result can change then), or null. */
const nextChange = (items, now) => {
  let next = null;
  for (const item of items) {
    if (item.removedAt || item.revokedAt) continue;
    for (const t of [toTime(item.startsAt), toTime(item.expiresAt)]) {
      if (t !== null && t > now && (next === null || t < next)) next = t;
    }
  }
  return next;
};

/**
 * config = { isOwner, ownerUserId, roles: [{ roleId, name, permissions: [{ key, addedBy }], startsAt, expiresAt,
 *   removedAt, assignedBy }], exceptions: [{ id, key, effect: "allow"|"deny", startsAt, expiresAt, revokedAt,
 *   createdBy, carriedOver, reason }] }
 * Returns { owner, allowed: Set, denied: Set, sources: Map key -> { roles: [{roleId,name}], allow: [ids], deny: [ids] },
 *   conflicts: [{ key, kind, needs }], validUntil: ms | null }.
 * Conflict kinds: dependencyDenied, dependencyMissing, unknownPermission, ownerControlled.
 */
const effectiveAccess = (config, now = Date.now()) => {
  const at = toTime(now) ?? Date.now();
  const roles = config.roles || [];
  const exceptions = config.exceptions || [];
  const validUntil = nextChange([...roles, ...exceptions], at);

  if (config.isOwner) {
    const all = new Set(catalog.ALL.map((e) => e.key));
    return { owner: true, allowed: all, denied: new Set(), sources: new Map(), conflicts: [], validUntil };
  }

  const ownerId = config.ownerUserId === null || config.ownerUserId === undefined ? null : Number(config.ownerUserId);
  const byOwner = (id) => ownerId !== null && id !== null && id !== undefined && Number(id) === ownerId;
  const sources = new Map();
  const source = (key) => {
    if (!sources.has(key)) sources.set(key, { roles: [], allow: [], deny: [] });
    return sources.get(key);
  };
  const conflicts = [];
  const conflictSeen = new Set();
  const conflict = (key, kind, needs = []) => {
    const id = `${key}|${kind}|${needs.join(",")}`;
    if (conflictSeen.has(id)) return;
    conflictSeen.add(id);
    conflicts.push({ key, kind, needs });
  };

  const granted = new Set();
  for (const role of roles) {
    if (!activeAt(role, at)) continue;
    for (const perm of role.permissions || []) {
      const key = typeof perm === "string" ? perm : perm.key;
      if (!catalog.has(key)) {
        conflict(key, "unknownPermission");
        continue;
      }
      if (catalog.get(key).ownerControlled && !(byOwner(perm.addedBy) && byOwner(role.assignedBy))) {
        conflict(key, "ownerControlled");
        continue;
      }
      source(key).roles.push({ roleId: role.roleId, name: role.name });
      granted.add(key);
    }
  }
  const denied = new Set();
  for (const ex of exceptions) {
    if (!activeAt(ex, at)) continue;
    if (!catalog.has(ex.key)) {
      conflict(ex.key, "unknownPermission");
      continue;
    }
    if (ex.effect === "deny") {
      denied.add(ex.key);
      source(ex.key).deny.push(ex.id);
    } else if (ex.effect === "allow") {
      if (catalog.get(ex.key).ownerControlled && !byOwner(ex.createdBy)) {
        conflict(ex.key, "ownerControlled");
        continue;
      }
      source(ex.key).allow.push(ex.id);
      granted.add(ex.key);
    }
  }

  const allowed = new Set([...granted].filter((k) => !denied.has(k)));
  // Dependencies: remove until nothing changes (chains such as profit -> costs).
  for (let changed = true; changed; ) {
    changed = false;
    for (const key of [...allowed]) {
      const needs = catalog.get(key).requires;
      const missing = needs.filter((d) => !allowed.has(d));
      if (missing.length === 0) continue;
      allowed.delete(key);
      changed = true;
      const deniedNeeds = missing.filter((d) => denied.has(d));
      if (deniedNeeds.length) conflict(key, "dependencyDenied", deniedNeeds);
      else conflict(key, "dependencyMissing", missing);
    }
  }
  return { owner: false, allowed, denied, sources, conflicts, validUntil };
};

/**
 * Whether a route lets a person in, by its policy (routePolicies.js). Route level only: record rules and conditions
 * decided inside the action are returned as `inAction`, not judged.
 * who = { signedIn, isOwner, allowed: Set }, switchOpen(area, need) -> boolean, req (for conditions with `when`).
 * Returns { allow, reason, missing: [...], inAction: [...] }.
 */
const decideRoute = (policy, who, { switchOpen = () => true, req = null } = {}) => {
  if (!policy) return { allow: false, reason: "noPolicy", missing: [], inAction: [] };
  if (policy.kind === "public" || policy.kind === "service") return { allow: true, reason: "public", missing: [], inAction: [] };
  if (!who || !who.signedIn) return { allow: false, reason: "notSignedIn", missing: [], inAction: [] };
  if (policy.kind === "signedIn") return { allow: true, reason: "signedIn", missing: [], inAction: [] };
  if (policy.kind === "owner") {
    return who.isOwner
      ? { allow: true, reason: "owner", missing: [], inAction: [] }
      : { allow: false, reason: "ownerOnly", missing: ["owner"], inAction: [] };
  }
  for (const s of policy.switches) {
    if (!switchOpen(s.area, s.need)) return { allow: false, reason: "switchClosed", missing: [`switch:${s.area}/${s.need}`], inAction: [] };
  }
  const inAction = [];
  if (policy.resource) inAction.push(policy.resource.rule);
  if (who.isOwner) {
    return { allow: true, reason: "owner", missing: [], inAction };
  }
  const has = (k) => who.allowed.has(k);
  const missing = policy.need.filter((k) => !has(k));
  if (policy.anyOf.length && !policy.anyOf.some(has)) missing.push(policy.anyOf.join("|"));
  for (const c of policy.conditions) {
    if (!c.when) {
      inAction.push(c.id);
      continue;
    }
    let applies = false;
    try {
      applies = !!(req && c.when(req));
    } catch (error) {
      applies = false;
    }
    if (!applies) continue;
    c.need.filter((k) => !has(k)).forEach((k) => missing.push(k));
    if (c.anyOf.length && !c.anyOf.some(has)) missing.push(c.anyOf.join("|"));
  }
  return missing.length
    ? { allow: false, reason: "missingPermission", missing, inAction }
    : { allow: true, reason: "permission", missing: [], inAction };
};

module.exports = { effectiveAccess, decideRoute, activeAt, nextChange, toTime };
