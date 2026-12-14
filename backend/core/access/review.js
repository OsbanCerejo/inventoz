"use strict";

// The access review (checkpoint 2, docs/permissions/PERMISSIONS-DESIGN.md section 12): for each person, what they can
// do today next to what their draft roles and exceptions would give, route by route, summed up per permission.
//
// Per permission:
//   today      on how many of its routes the person gets in today ("yes", "some", "no")
//   proposed   whether the draft gives it, and from where (roles, "also allow", "never allow")
//   status     same / gain (a route opens that is closed today) / loss (a route closes that is open today) /
//              carriedOver (kept from today by an "also allow" carried over from the old system) / none
//   decision   gains need the owner's approval, losses the owner's "let it go" (or "keep it", which adds a carried-over
//              exception). An explicit exception for that permission counts as the decision. A decision stays valid
//              while what it was based on is unchanged: the permission's definition, its routes today and in the
//              draft, and the roles and exceptions that give or deny it. Otherwise it is shown as outdated.
//
// Suggested roles are only suggestions: nothing is assigned without the owner choosing it. Everything is a draft until
// checkpoint 3.

const crypto = require("crypto");
const catalog = require("./catalog");
const routePolicies = require("./routePolicies");
const { effectiveAccess, decideRoute } = require("./engine");
const { passes } = require("./rules");

const POLICIES = [...routePolicies.POLICIES.values()];
// Routes every signed-in person gets in both systems are left out of the comparison.
const COMPARED = POLICIES.filter((p) => p.kind === "permission" || p.kind === "owner");

/** Routes per permission key: the ones it counts for (need, condition, main key of an any-of). */
const ROUTES_BY_KEY = (() => {
  const map = new Map();
  for (const p of COMPARED) {
    for (const k of routePolicies.ownersOf(p)) {
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p.key);
    }
  }
  return map;
})();

/** Routes a permission also opens as a later key of an any-of (the screen lists of step 1). */
const ALSO_OPENS = (() => {
  const map = new Map();
  for (const p of COMPARED) {
    const owners = routePolicies.ownersOf(p);
    for (const k of routePolicies.keysOf(p)) {
      if (owners.has(k)) continue;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p.key);
    }
  }
  return map;
})();

/**
 * Whether a route opened for this person counts as a gain of `key`: a key it needs, or, for an any-of, the first of its
 * keys the person holds (so one route opened is one gain, on the permission that opened it).
 */
const gainedThrough = (policy, key, allowed) => {
  if (policy.need.includes(key)) return true;
  if (policy.conditions.some((c) => c.need.includes(key))) return true;
  const firstHeld = (list) => list.find((k) => allowed.has(k));
  if (policy.anyOf.length && firstHeld(policy.anyOf) === key) return true;
  return policy.conditions.some((c) => c.anyOf.length && firstHeld(c.anyOf) === key);
};

const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

// A missing any-of ("a|b|c") counts against its main key, the first.
const missingHas = (missing, key) => missing.some((m) => m === key || m.split("|")[0] === key);

/**
 * Route by route for one person: Map routeKey -> { today: bool, proposed: bool, missing: [...] }.
 * switchOpen: Map "area/need" -> boolean.
 */
const routeResults = (person, access, switchOpen) => {
  const who = { signedIn: person.active, isOwner: person.owner, allowed: access.allowed };
  const open = (area, need) => switchOpen.get(`${area}/${need}`) !== false;
  const out = new Map();
  for (const p of COMPARED) {
    const today = passes(p.today, person) && passes(p.todayInline, person);
    const d = person.active ? decideRoute(p, who, { switchOpen: open }) : { allow: false, missing: [] };
    out.set(p.key, { today, proposed: d.allow, missing: d.missing });
  }
  return out;
};

const latestDecisions = (decisions) => {
  const map = new Map();
  for (const d of decisions) map.set(d.key, d); // ordered by id
  return map;
};

/**
 * One person's comparison.
 * person: from today.js; config: { roles, exceptions, assignments, allExceptions } from store.configsFor;
 * decisions: this person's rows; ctx: { ownerUserId, switchOpen, now, versions }.
 */
const comparePerson = (person, config, decisions, ctx) => {
  const access = effectiveAccess(
    { isOwner: person.owner, ownerUserId: ctx.ownerUserId, roles: config.roles, exceptions: config.exceptions },
    ctx.now
  );
  const routes = routeResults(person, access, ctx.switchOpen);
  const latest = latestDecisions(decisions);
  const exceptionById = new Map((config.exceptions || []).map((e) => [e.id, e]));
  const conflictsByKey = new Map();
  for (const c of access.conflicts) {
    if (!conflictsByKey.has(c.key)) conflictsByKey.set(c.key, []);
    conflictsByKey.get(c.key).push(c);
  }

  const rows = [];
  for (const entry of catalog.ALL) {
    const key = entry.key;
    const src = access.sources.get(key) || { roles: [], allow: [], deny: [] };
    const proposed = access.allowed.has(key);
    const conflicts = conflictsByKey.get(key) || [];
    const routeKeys = ROUTES_BY_KEY.get(key) || [];
    let todayCount = 0;
    const lost = [];
    const gained = [];
    for (const rk of routeKeys) {
      const r = routes.get(rk);
      if (r.today) todayCount += 1;
      if (r.today && !r.proposed && missingHas(r.missing, key)) lost.push(rk);
      if (!r.today && r.proposed && proposed && gainedThrough(routePolicies.get(rk), key, access.allowed)) gained.push(rk);
    }
    for (const rk of ALSO_OPENS.get(key) || []) {
      const r = routes.get(rk);
      if (!r.today && r.proposed && proposed && gainedThrough(routePolicies.get(rk), key, access.allowed)) gained.push(rk);
    }
    const today = catalog.isDataPermission(key) ? "later" : routeKeys.length === 0 ? "none" : todayCount === routeKeys.length ? "yes" : todayCount > 0 ? "some" : "no";
    const allowExceptions = src.allow.map((id) => exceptionById.get(id)).filter(Boolean);
    const denyExceptions = src.deny.map((id) => exceptionById.get(id)).filter(Boolean);
    const onlyCarried = proposed && src.roles.length === 0 && allowExceptions.length > 0 && allowExceptions.every((e) => e.carriedOver);
    let status = "none";
    if (catalog.isDataPermission(key)) status = proposed ? "later" : "none";
    else if (person.owner) status = "same";
    else if (lost.length) status = "loss";
    else if (gained.length) status = "gain";
    else if (onlyCarried && todayCount > 0) status = "carriedOver";
    else if (proposed || todayCount > 0) status = "same";

    const basis = hash({
      def: catalog.entryFingerprint(key),
      lost: [...lost].sort(),
      gained: [...gained].sort(),
      today: todayCount,
      of: routeKeys.length,
      proposed,
      roles: src.roles.map((r) => r.roleId).sort((a, b) => a - b),
      allow: [...src.allow].sort((a, b) => a - b),
      deny: [...src.deny].sort((a, b) => a - b),
      conflicts: conflicts.map((c) => `${c.kind}:${c.needs.join(",")}`).sort(),
    });

    const wanted = status === "gain" ? "approve" : status === "loss" ? "letGo" : null;
    const explicit = status === "gain" ? allowExceptions.length > 0 : status === "loss" ? denyExceptions.length > 0 : false;
    const last = latest.get(key) || null;
    let decision = null;
    if (last) {
      const valid = wanted !== null && last.decision === wanted && last.basis === basis;
      decision = { ...last, outdated: wanted !== null && !valid, stale: wanted === null };
    }
    const needsDecision = wanted !== null && !explicit && !(decision && !decision.outdated);
    rows.push({
      key,
      module: entry.module,
      label: entry.label,
      category: entry.category,
      sensitive: entry.sensitive,
      ownerControlled: entry.ownerControlled,
      requires: entry.requires,
      today,
      todayRoutes: { allowed: todayCount, total: routeKeys.length },
      proposed,
      sources: {
        roles: src.roles.map((r) => r.name),
        allow: allowExceptions.map((e) => ({ id: e.id, reason: e.reason, carriedOver: e.carriedOver, expiresAt: e.expiresAt, startsAt: e.startsAt })),
        deny: denyExceptions.map((e) => ({ id: e.id, reason: e.reason, expiresAt: e.expiresAt, startsAt: e.startsAt })),
      },
      conflicts,
      status,
      lost,
      gained,
      basis,
      decidedByException: explicit,
      decision,
      needsDecision,
    });
  }

  const configured = (config.roles || []).length > 0 || (config.exceptions || []).length > 0;
  const counts = {
    gains: rows.filter((r) => r.status === "gain").length,
    losses: rows.filter((r) => r.status === "loss").length,
    carriedOver: rows.filter((r) => r.status === "carriedOver").length,
    pending: rows.filter((r) => r.needsDecision && !(r.decision && r.decision.outdated)).length,
    outdated: rows.filter((r) => r.needsDecision && r.decision && r.decision.outdated).length,
    conflicts: access.conflicts.length,
    routesToday: [...routes.values()].filter((r) => r.today).length,
    routesProposed: [...routes.values()].filter((r) => r.proposed).length,
  };
  const complete = person.owner || (configured && counts.pending === 0 && counts.outdated === 0);
  return { access, routes, rows, counts, configured, complete };
};

/** The assignable role whose draft access is closest to today's (more of today's routes, fewer new ones). Only a suggestion. */
const suggestRole = (person, roles, ctx) => {
  if (person.owner || !person.active) return null;
  const base = routeResults(person, { allowed: new Set() }, ctx.switchOpen);
  const todaySet = new Set([...base.entries()].filter(([, r]) => r.today).map(([k]) => k));
  if (todaySet.size === 0) return null;
  let best = null;
  for (const role of roles) {
    if (!role.assignable || role.isSystem) continue;
    const access = effectiveAccess({ isOwner: false, ownerUserId: ctx.ownerUserId, roles: [{ roleId: role.id, name: role.name, permissions: role.permissions }] }, ctx.now);
    const results = routeResults(person, access, ctx.switchOpen);
    let covers = 0;
    let adds = 0;
    for (const [k, r] of results) {
      if (r.proposed && todaySet.has(k)) covers += 1;
      else if (r.proposed) adds += 1;
    }
    const score = covers - adds;
    if (covers > 0 && (!best || score > best.score || (score === best.score && adds < best.adds))) {
      best = { roleId: role.id, name: role.name, covers, of: todaySet.size, adds, score };
    }
  }
  return best;
};

module.exports = { comparePerson, suggestRole, routeResults, ROUTES_BY_KEY, ALSO_OPENS, COMPARED };
