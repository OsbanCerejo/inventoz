"use strict";

// Checkpoint 3: the switch (docs/security/CHECKPOINT3-PLAN.md sections 1 and 4), against a real test database and an
// app mounted like index.js (every router).
// - after the deploy the switch is Off and today's checks decide for everyone;
// - a person can be switched only when their review is done; switched, their roles and exceptions decide each route,
//   and today's ticks and admins-only gates step aside; switched back, today's checks decide again at once;
// - Everyone (all but the owner) and Off; ACCESS_ENFORCE=off forces everyone back;
// - fail closed: a route with no rule is refused, a check that can't be made answers "try again" (503);
// - every route as a switched No Access person is refused, except the public and signed-in lists;
// - every permission: holding only it (and what it needs) opens its routes, and a sample of others stays closed;
// - changes reach the next request, in two server processes; a temporary exception ends on time under the cache;
// - today's screens (/auth/permissions) and the checks inside actions answer from the new access;
// - shadow mode compares the other way round for switched people.

require("../support/env");
const { legacyRoutes, buildApp } = require("../support/legacyRoutes");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, call } = require("./helpers");
const { currentAccess } = require("../../core/access");
const { createEnforcer, setEnforcer, enforcer } = require("../../core/access/enforce");
const routePolicies = require("../../core/access/routePolicies");
const catalog = require("../../core/access/catalog");
const legacyMap = require("../../core/access/legacyMap");
const { sampleUrl } = require("../../core/access/routeTable");
const { ROUTES_BY_KEY } = require("../../core/access/review");
const PermissionService = require("../../Services/PermissionService");

let db;
let app;
let inner;
let access;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  legacyRoutes();
  inner = buildApp();
  access = currentAccess();
  app = await startApp((a) => {
    a.use(inner);
  });
});
after(async () => {
  if (app) await app.close();
  access.shadow.stop();
  enforcer().stop();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  access.store.resetReady();
  enforcer().resetReady();
  enforcer().refresh();
});

const makeOwner = (user) => db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: user.id } });
const roleId = async (name) => {
  const [[row]] = await db.sequelize.query("SELECT id FROM accessRoles WHERE name = :name", { replacements: { name } });
  return Number(row.id);
};
const as = (who) => ({ token: who.token });

/** A role with exactly these permissions, made by the owner (so owner-controlled ones count). */
const makeRole = async (owner, name, permissions) => {
  const res = await call(app, "POST", "/api/access/roles", { ...as(owner), body: { name, permissions, reason: "Test role" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.id;
};

/** Gives the role, decides every gain and loss on the review, then switches the person over. */
const reviewAndSwitch = async (owner, person, role) => {
  if (role !== null) {
    const id = typeof role === "number" ? role : await roleId(role);
    const given = await call(app, "POST", `/api/access/people/${person.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Their job" } });
    assert.equal(given.status, 200, JSON.stringify(given.body));
  }
  const detail = (await call(app, "GET", `/api/access/people/${person.user.id}`, as(owner))).body;
  const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
  if (items.length) {
    const decided = await call(app, "POST", `/api/access/people/${person.user.id}/decisions`, { ...as(owner), body: { items, reason: "Agreed" } });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
  }
  const res = await call(app, "POST", `/api/access/enforcement/people/${person.user.id}`, { ...as(owner), body: { reason: "Trying the new rules" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

const setup = async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await makeOwner(owner.user);
  const staff = await createUser(db, { role: "listing", name: "Sam Staff" });
  await grant(db, staff.user, ["products.view", "products.delete"]);
  return { owner, staff };
};

test("after the deploy the switch is Off: nobody is switched and today's ticks decide", async () => {
  const { owner, staff } = await setup();
  const view = await call(app, "GET", "/api/access/enforcement", as(owner));
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.ready, true);
  assert.equal(view.body.mode, "off");
  assert.deepEqual(view.body.people, []);
  assert.equal((await call(app, "GET", "/products/list", as(staff))).status, 200, "today's tick lets Sam in");
  const [[u]] = await db.sequelize.query("SELECT accessVersion FROM Users WHERE id = :id", { replacements: { id: staff.user.id } });
  assert.equal(Number(u.accessVersion), 0);
});

test("a person can be switched only when their review is done", async () => {
  const { owner, staff } = await setup();
  const none = await call(app, "POST", `/api/access/enforcement/people/${staff.user.id}`, { ...as(owner), body: { reason: "Try it" } });
  assert.equal(none.status, 409);
  assert.equal(none.body.code, "review_not_done");
  assert.match(none.body.error, /no roles or exceptions yet/);
  await call(app, "POST", `/api/access/people/${staff.user.id}/roles`, { ...as(owner), body: { roleId: await roleId("Listing Specialist"), reason: "Lists" } });
  const pending = await call(app, "POST", `/api/access/enforcement/people/${staff.user.id}`, { ...as(owner), body: { reason: "Try it" } });
  assert.equal(pending.status, 409);
  assert.match(pending.body.error, /to decide/);
  const noReason = await call(app, "POST", `/api/access/enforcement/people/${staff.user.id}`, { ...as(owner), body: {} });
  assert.equal(noReason.status, 400);
  assert.equal((await access.store.settings()).enforceMode, "off", "nothing switched");
});

test("switched over: roles decide each route; today's ticks and the admins-only gates step aside", async () => {
  const { owner, staff } = await setup();
  const viewer = await makeRole(owner, "Test Viewer", ["products.catalog.view", "operationsCost.records.view", "purchasing.settings.manage"]);
  const out = await reviewAndSwitch(owner, staff, viewer);
  assert.equal(out.mode, "some", "the switch moves to Some people by itself");

  assert.equal((await call(app, "GET", "/products/list", as(staff))).status, 200, "the role gives it");
  const refused = await call(app, "DELETE", "/products/delete/999999", as(staff));
  assert.equal(refused.status, 403, "today's products.delete tick no longer counts");
  assert.equal(refused.body.code, "access_denied");
  assert.equal(refused.body.permission, "products.catalog.delete");
  assert.match(refused.body.error, /Delete and merge \(products\.catalog\.delete\)/);
  // An admins-only router and adminAuth: the route's rule decides for a switched person who isn't an Administrator.
  assert.equal((await call(app, "GET", "/operations-cost/categories", as(staff))).status, 200, "admins-only router steps aside");
  const flags = await call(app, "GET", "/api/purchasing/settings/flags", as(staff));
  assert.notEqual(flags.status, 403, `adminAuth steps aside: ${JSON.stringify(flags.body)}`);

  // A switched Administrator gets only what their roles give.
  const admin = await createUser(db, { role: "admin", name: "Adam Admin" });
  await reviewAndSwitch(owner, admin, "No Access");
  const adminRefused = await call(app, "GET", "/operations-cost/categories", as(admin));
  assert.equal(adminRefused.status, 403);
  assert.equal(adminRefused.body.code, "access_denied");
  assert.equal((await call(app, "GET", "/api/access/overview", as(admin))).body.code, "access_denied", "owner pages stay closed");

  const view = (await call(app, "GET", "/api/access/enforcement", as(owner))).body;
  assert.deepEqual(view.people.map((p) => p.userId).sort(), [staff.user.id, admin.user.id].sort());
  const [[u]] = await db.sequelize.query("SELECT accessVersion FROM Users WHERE id = :id", { replacements: { id: staff.user.id } });
  assert.ok(Number(u.accessVersion) >= 2, "raised by the role and by the switch");
  const [hist] = await db.sequelize.query("SELECT event, reason FROM securityAudit WHERE event = 'access.switch.on' ORDER BY seq");
  assert.equal(hist.length, 2);
  assert.equal(hist[0].reason, "Trying the new rules");
});

test("switching back: today's checks decide again on the next request, and the switch returns to Off", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));
  assert.equal((await call(app, "DELETE", "/products/delete/999999", as(staff))).status, 403);
  const back = await call(app, "POST", `/api/access/enforcement/people/${staff.user.id}/end`, { ...as(owner), body: { reason: "Not yet" } });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.mode, "off", "nobody left: the switch is Off");
  const today = await call(app, "DELETE", "/products/delete/999999", as(staff));
  assert.notEqual(today.status, 403, "today's products.delete tick decides again");
  assert.notEqual(today.body && today.body.code, "access_denied");
  const again = await call(app, "POST", `/api/access/enforcement/people/${staff.user.id}/end`, { ...as(owner), body: { reason: "Twice" } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "not_switched");
});

test("Everyone switches every account but the owner; Off switches everyone back and ends each person's switch", async () => {
  const { owner, staff } = await setup();
  const other = await createUser(db, { role: "listing", name: "Una Unreviewed" });
  await grant(db, other.user, ["products.view"]);
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));

  const blocked = await call(app, "PUT", "/api/access/enforcement", { ...as(owner), body: { mode: "all", reason: "Everyone" } });
  assert.equal(blocked.status, 409, "Una's review isn't done");
  assert.match(blocked.body.error, /Una Unreviewed/);
  await reviewAndSwitch(owner, other, "No Access");
  // switching Una back keeps her review done; Everyone switches her again
  await call(app, "POST", `/api/access/enforcement/people/${other.user.id}/end`, { ...as(owner), body: { reason: "Back" } });
  const all = await call(app, "PUT", "/api/access/enforcement", { ...as(owner), body: { mode: "all", reason: "Everyone" } });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal((await call(app, "GET", "/products/list", as(other))).status, 403, "Una: No Access");
  assert.equal((await call(app, "GET", "/api/access/overview", as(owner))).status, 200, "the owner holds everything");
  const one = await call(app, "POST", `/api/access/enforcement/people/${other.user.id}/end`, { ...as(owner), body: { reason: "Back" } });
  assert.equal(one.body.code, "switch_is_everyone");

  const off = await call(app, "PUT", "/api/access/enforcement", { ...as(owner), body: { mode: "off", reason: "Back to today" } });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.deepEqual(off.body.ended, [staff.user.id], "Sam's own switch ended too");
  assert.equal((await call(app, "GET", "/products/list", as(other))).status, 200, "today's tick decides for Una again");
  const [rows] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessEnforcement WHERE openSlot = 1");
  assert.equal(Number(rows[0].n), 0);
  const some = await call(app, "PUT", "/api/access/enforcement", { ...as(owner), body: { mode: "some", reason: "x y z" } });
  assert.equal(some.body.code, "switch_people_one_by_one");
});

test("ACCESS_ENFORCE=off forces everyone back to today's checks, whatever the page says", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));
  assert.equal((await call(app, "DELETE", "/products/delete/999999", as(staff))).status, 403);
  const normal = enforcer();
  const forced = createEnforcer({ store: access.store, env: { ACCESS_ENFORCE: "off" } });
  setEnforcer(forced);
  try {
    assert.notEqual((await call(app, "DELETE", "/products/delete/999999", as(staff))).status, 403, "today's tick decides");
  } finally {
    setEnforcer(normal);
  }
  assert.equal((await call(app, "DELETE", "/products/delete/999999", as(staff))).status, 403);
});

test("fail closed: a route with no rule is refused, and a check that can't be made answers try again", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));
  const { auth } = require("../../middleware/auth");
  const extra = await startApp((a) => {
    a.get("/zz/no-rule", auth, (req, res) => res.json({ ran: true }));
  });
  try {
    const res = await call(extra, "GET", "/zz/no-rule", as(staff));
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.code, "access_denied");
    assert.equal((await call(extra, "GET", "/zz/no-rule", as(owner))).status, 200, "not switched: today's checks");
  } finally {
    await extra.close();
  }
  const normal = enforcer();
  const broken = createEnforcer({
    store: { ...access.store, configsFor: async () => { throw new Error("database gone"); } },
  });
  setEnforcer(broken);
  try {
    const res = await call(app, "GET", "/products/list", as(staff));
    assert.equal(res.status, 503);
    assert.equal(res.body.code, "access_check_failed");
    assert.equal(broken.status().sinceStart.failures, 1);
    assert.match(broken.status().lastError, /database gone/);
    assert.equal((await call(app, "GET", "/api/access/overview", as(owner))).status, 200, "people not switched are not affected");
  } finally {
    setEnforcer(normal);
    broken.stop();
  }
});

test("every route as a switched No Access person is refused, except the public and signed-in lists", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, "No Access");
  const routes = legacyRoutes();
  const wrong = [];
  let tried = 0;
  for (const r of routes) {
    const policy = routePolicies.get(r.key);
    if (!policy || policy.kind === "public" || policy.kind === "service" || policy.kind === "signedIn") continue;
    tried += 1;
    const method = r.method === "ALL" ? "GET" : r.method;
    const headers = { authorization: `Bearer ${staff.token}` };
    if (method !== "GET") headers["content-type"] = "application/json";
    let status;
    let body = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(app.base + sampleUrl(r.path), { method, headers, body: method === "GET" ? undefined : "{}", signal: AbortSignal.timeout(5000) });
      status = res.status;
      // eslint-disable-next-line no-await-in-loop
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch (error) {
        body = text;
      }
    } catch (error) {
      status = "no answer in 5 s";
    }
    if (status !== 403 || !body || body.code !== "access_denied") wrong.push(`${r.key}: ${status} ${JSON.stringify(body).slice(0, 80)}`);
  }
  assert.ok(tried > 400, `only ${tried} routes tried`);
  assert.deepEqual(wrong, [], `not refused by the switch:\n${wrong.join("\n")}`);
  const signedIn = [...routePolicies.POLICIES.values()].filter((p) => p.kind === "signedIn").map((p) => p.key);
  assert.ok(signedIn.length < 25, "the signed-in list stays short");
});

test("every permission: holding only it (and what it needs) opens its routes; a sample of others stays closed", async () => {
  const { owner, staff } = await setup();
  const id = await makeRole(owner, "Test Single", ["products.catalog.view"]);
  await reviewAndSwitch(owner, staff, id);
  const sw = createEnforcer({ store: access.store });
  const reqFor = (key) => {
    const [method, path] = key.split(" ");
    return { user: { id: staff.user.id }, method, originalUrl: sampleUrl(path), app: inner, body: {}, query: {}, params: {} };
  };
  const closure = (key, seen = new Set()) => {
    if (seen.has(key)) return seen;
    seen.add(key);
    (catalog.get(key).requires || []).forEach((k) => closure(k, seen));
    return seen;
  };
  const all = [...routePolicies.POLICIES.values()].filter((p) => p.kind === "permission");
  const problems = [];
  let version = 1;
  for (const entry of catalog.ALL) {
    const keys = [...closure(entry.key)];
    // eslint-disable-next-line no-await-in-loop
    const role = (await access.store.listRoles()).find((r) => r.id === id);
    const add = keys.filter((k) => !role.permissions.some((p) => p.key === k));
    const remove = role.permissions.map((p) => p.key).filter((k) => !keys.includes(k));
    if (add.length || remove.length) {
      // eslint-disable-next-line no-await-in-loop
      await access.service.updateRole({ userId: owner.user.id }, id, { version: role.version, add, remove, reason: `Only ${entry.key}` });
    }
    version += 1;
    const held = new Set(keys);
    const own = ROUTES_BY_KEY.get(entry.key) || [];
    for (const routeKey of own) {
      const p = routePolicies.get(routeKey);
      if (p.kind !== "permission" || p.conditions.some((c) => c.when)) continue;
      const satisfiable = p.need.every((k) => held.has(k)) && (p.anyOf.length === 0 || p.anyOf.some((k) => held.has(k)));
      // eslint-disable-next-line no-await-in-loop
      const d = await sw.check(reqFor(routeKey));
      if (d.allow !== satisfiable) problems.push(`${entry.key}: ${routeKey} allow=${d.allow}, expected ${satisfiable}`);
    }
    // A sample of routes that need something this person doesn't hold.
    const others = all.filter((p) => !p.conditions.some((c) => c.when) && (p.need.some((k) => !held.has(k)) || (p.anyOf.length && !p.anyOf.some((k) => held.has(k)))));
    for (let i = 0; i < 5 && others.length; i += 1) {
      const p = others[(entry.key.length * 7 + i * 31) % others.length];
      // eslint-disable-next-line no-await-in-loop
      const d = await sw.check(reqFor(p.key));
      if (d.allow) problems.push(`${entry.key}: ${p.key} should stay closed`);
    }
  }
  sw.stop();
  assert.equal(version, catalog.ALL.length + 1, "every permission was tried");
  assert.deepEqual(problems, []);
});

test("changes reach the next request, in two server processes; a temporary exception ends on time under the cache", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));
  const req = { user: { id: staff.user.id }, method: "DELETE", originalUrl: "/products/delete/1", app: inner, body: {} };
  let clock = Date.now();
  const a = createEnforcer({ store: access.store, now: () => clock });
  const b = createEnforcer({ store: access.store, now: () => clock });
  assert.equal((await a.check(req)).allow, false);
  assert.equal((await b.check(req)).allow, false, "both processes have Sam's access cached");
  const expiresAt = new Date(Date.now() + 60 * 1000).toISOString();
  const added = await call(app, "POST", `/api/access/people/${staff.user.id}/exceptions`, {
    ...as(owner),
    body: { key: "products.catalog.delete", effect: "allow", reason: "Clearing old stock", expiresAt },
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal((await a.check(req)).allow, true, "process A: next request");
  assert.equal((await b.check(req)).allow, true, "process B: next request");
  assert.notEqual((await call(app, "DELETE", "/products/delete/999999", as(staff))).status, 403, "and over HTTP, with no sign-out");
  clock = Date.now() + 61 * 1000;
  assert.equal((await a.check(req)).allow, false, "the exception ended at its time, cached or not");
  assert.equal((await b.check(req)).allow, false);
  a.stop();
  b.stop();
});

test("today's screens and the checks inside actions answer from the new access", async () => {
  const { owner, staff } = await setup();
  const before = (await call(app, "GET", "/auth/permissions", as(staff))).body;
  assert.equal(before.newRules, false);
  assert.ok(before.permissions.products.includes("delete"), "today: the tick");
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view", "shows.live.run"]));
  const after = (await call(app, "GET", "/auth/permissions", as(staff))).body;
  assert.equal(after.newRules, true);
  assert.deepEqual(after.permissions.products, ["view"], "only what the role gives");
  assert.ok(after.permissions.whatnot.includes("view"));
  assert.ok(after.menu.includes("products") && after.menu.includes("whatnot"));
  assert.ok(!after.menu.includes("users"));
  const user = await db.User.findByPk(staff.user.id);
  user.accessEnforced = { enforced: true, isOwner: false, access: { allowed: new Set(["products.catalog.view"]) } };
  assert.equal(await PermissionService.hasResourceAction(user, "products", "view"), true);
  assert.equal(await PermissionService.hasResourceAction(user, "products", "delete"), false);
  assert.equal(await PermissionService.hasMenuAccess(user, "products"), true);
});

test("the tick and menu map covers every tick and menu item, and names only real permissions", async () => {
  const [rows] = await db.sequelize.query("SELECT `key` AS k FROM Permissions");
  const missing = rows.map((r) => r.k).filter((k) => (k.startsWith("menu.") ? !legacyMap.MENU[k.slice(5)] : !legacyMap.TICKS[k]));
  assert.deepEqual(missing, []);
  assert.deepEqual(legacyMap.unknownKeys(), []);
});

test("shadow mode compares the other way round for switched people", async () => {
  const { owner, staff } = await setup();
  await reviewAndSwitch(owner, staff, await makeRole(owner, "Test Viewer", ["products.catalog.view"]));
  const turned = await call(app, "PUT", "/api/access/shadow", { ...as(owner), body: { on: true, reason: "Compare" } });
  assert.equal(turned.status, 200, JSON.stringify(turned.body));
  // Mounted directly (as index.js does), so the route finder sees the routes.
  const watched = await startApp((a) => {
    a.use(access.shadow.middleware);
    a.use("/products", require("../../routes/Products"));
  });
  try {
    assert.equal((await call(watched, "DELETE", "/products/delete/999999", as(staff))).status, 403);
    await new Promise((r) => setTimeout(r, 200));
    await access.shadow.flush();
    const [events] = await db.sequelize.query("SELECT outcome, detail FROM accessShadowEvents WHERE userId = :id AND routeKey = 'DELETE /products/delete/:id'", { replacements: { id: staff.user.id } });
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.equal(events[0].outcome, "oldAllowNewDeny", "today's tick would have let Sam in");
    assert.match(events[0].detail, /^switched over; needs products\.catalog\.delete/);
  } finally {
    await watched.close();
    await call(app, "PUT", "/api/access/shadow", { ...as(owner), body: { on: false } });
  }
});
