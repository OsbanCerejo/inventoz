"use strict";

// Checkpoint 2: shadow mode, against a real test database and real routers.
// - off until the owner turns it on; turning it off stops it at once in this process (others re-read within 10 s);
// - counts let-in and refused requests alike, refusals by today's checks included (401, 403 from ticks and admins-only
//   routers), and tells apart: matched, today refused / new would let in, today let in / new would refuse;
// - never changes an answer: a failing judgement, missing tables or a database that can't be written leave the request
//   as it was, and are counted and shown;
// - a temporary exception stops counting at its end time even though access is cached;
// - writes counts per day, person, route and outcome with first and last time and versions, and health per hour and
//   process; removes rows past the retention period;
// - the owner's report: status, totals, both mismatch kinds, failures, coverage (routes never used, sensitive ones
//   marked), routes without a policy in the running app, time spent.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createUser } = require("../support/fixtures");
const { grant, call } = require("./helpers");
const { createAccess } = require("../../core/access");
const { createShadow } = require("../../core/access/shadow");
const { createAccessStore } = require("../../core/access/store");

let db;
let access;
let server;
let base;
const clock = { offset: 0 };
const now = () => Date.now() + clock.offset;

const startServer = async (shadowMiddleware, mount) => {
  const app = express();
  app.use(express.json());
  app.use(shadowMiddleware);
  mount(app);
  const s = await new Promise((resolve) => {
    const x = app.listen(0, "127.0.0.1", () => resolve(x));
  });
  return { app, server: s, base: `http://127.0.0.1:${s.address().port}` };
};
const appLike = (b) => ({ base: b });

before(async () => {
  await prepareDatabase();
  db = loadModels();
  const purchasing = require("../../modules/purchasing");
  const opex = require("../../modules/opex");
  access = createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf, now });
  const started = await startServer(access.shadow.middleware, (a) => {
    a.use("/api/access", access.router);
    a.use("/products", require("../../routes/Products"));
    a.use("/logs", require("../../routes/Logs"));
    a.get("/zz/unmapped", (req, res) => res.json({ ok: true }));
  });
  server = started.server;
  base = started.base;
});
after(async () => {
  access.shadow.stop();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  access.store.resetReady();
  clock.offset = 0;
  await access.shadow.applySetting();
  await access.shadow.flush();
});

const app = () => appLike(base);
const makeOwner = (user) => db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: user.id } });
const roleId = async (name) => Number((await db.sequelize.query("SELECT id FROM accessRoles WHERE name = :name", { replacements: { name } }))[0][0].id);
/** Waits until the judgements of finished requests are done (they run after the answer). */
const settle = async () => {
  let last = -1;
  for (let i = 0; i < 40; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 25));
    const s = access.shadow.status().sinceStart;
    const n = s.evaluated + s.notRoute + s.skipped;
    if (n === last) return;
    last = n;
  }
};
const events = async () => {
  const [rows] = await db.sequelize.query("SELECT userId, routeKey, outcome, detail, configured, count, catalogVersion, policyVersion, configVersion FROM accessShadowEvents ORDER BY id");
  return rows.map((r) => ({ ...r, userId: Number(r.userId), count: Number(r.count), configured: Number(r.configured) }));
};

const setup = async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await makeOwner(owner.user);
  const ana = await createUser(db, { role: "listing", name: "Ana Draft" });
  await grant(db, ana.user, ["products.view"]);
  const ben = await createUser(db, { role: "listing", name: "Ben Loses" });
  await grant(db, ben.user, ["products.view", "products.edit"]);
  const turnOn = await call(app(), "PUT", "/api/access/shadow", { token: owner.token, body: { on: true, reason: "Shadow week" } });
  assert.equal(turnOn.status, 200, JSON.stringify(turnOn.body));
  return { owner, ana, ben };
};

test("off until turned on: nothing is judged", async () => {
  const owner = await createUser(db, { role: "admin" });
  const before = access.shadow.status().sinceStart.evaluated;
  assert.equal((await call(app(), "GET", "/products/list", { token: owner.token })).status, 200);
  await settle();
  assert.equal(access.shadow.status().sinceStart.evaluated, before);
  assert.equal(access.shadow.status().on, false);
});

test("matched, both kinds of mismatch, today's refusals counted, nothing changed for the request", async () => {
  const { owner, ana, ben } = await setup();
  await call(app(), "POST", `/api/access/people/${ana.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" } });
  await call(app(), "POST", `/api/access/people/${ben.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("No Access"), reason: "Testing a loss" } });
  await access.shadow.flush();
  await db.sequelize.query("DELETE FROM accessShadowEvents");

  assert.equal((await call(app(), "GET", "/products/list", { token: ana.token })).status, 200, "matched: let in");
  const refused = await call(app(), "POST", "/products/", { token: ana.token, body: { sku: "X" } });
  assert.equal(refused.status, 403, "today's check still refuses");
  assert.equal((await call(app(), "GET", "/products/list", { token: ben.token })).status, 200, "today lets Ben in");
  assert.equal((await call(app(), "GET", "/products/list")).status, 401, "signed out");
  assert.equal((await call(app(), "GET", "/logs/sku/ABC", { token: ana.token })).status, 403, "admins-only router refuses");
  assert.equal((await call(app(), "GET", "/zz/unmapped", { token: ana.token })).status, 200);
  assert.equal((await call(app(), "GET", "/no/such/address")).status, 404);
  await settle();
  await access.shadow.flush();

  const rows = await events();
  const find = (userId, routeKey) => rows.find((r) => r.userId === userId && r.routeKey === routeKey) || assert.fail(`no event for ${userId} ${routeKey}: ${JSON.stringify(rows)}`);
  assert.equal(find(ana.user.id, "GET /products/list").outcome, "matchedAllow");
  const gain = find(ana.user.id, "POST /products/");
  assert.equal(gain.outcome, "oldDenyNewAllow");
  assert.equal(gain.configured, 1);
  assert.match(gain.detail, /^refused/);
  const loss = find(ben.user.id, "GET /products/list");
  assert.equal(loss.outcome, "oldAllowNewDeny");
  assert.equal(loss.detail, "needs products.catalog.view");
  assert.equal(find(0, "GET /products/list").outcome, "matchedDeny", "signed out: refused by both");
  assert.equal(find(ana.user.id, "GET /logs/sku/:sku").outcome, "matchedDeny", "admins-only today, history permission in the new rules");
  assert.equal(find(0, "GET /zz/unmapped").outcome, "unmapped", "no sign-in check ran on it, so the person is unknown");
  assert.match(gain.catalogVersion, /^[0-9a-f]{12}$/);
  assert.ok(Number(gain.configVersion) >= 2, "the draft counter at the time is kept");

  const report = (await call(app(), "GET", "/api/access/shadow", { token: owner.token })).body;
  assert.equal(report.shadowMode, "on");
  assert.equal(report.status, "problems", "a route without a policy is a problem to look at");
  assert.ok(report.totals.oldDenyNewAllow >= 1 && report.totals.oldAllowNewDeny >= 1 && report.totals.matchedAllow >= 1 && report.totals.matchedDeny >= 2);
  assert.ok(report.totals.notRoute >= 1);
  assert.deepEqual(report.live.unmapped, ["GET /zz/unmapped"], "the running app is checked for routes without a policy");
  const kinds = new Set(report.discrepancies.map((d) => d.outcome));
  assert.ok(kinds.has("oldDenyNewAllow") && kinds.has("oldAllowNewDeny") && kinds.has("unmapped"));
  const d = report.discrepancies.find((x) => x.outcome === "oldAllowNewDeny");
  assert.equal(d.person.name, "Ben Loses");
  assert.ok(d.firstAt && d.lastAt && d.versions);
  assert.ok(report.coverage.exercised >= 3 && report.coverage.unexercised.length > 300);
  const neverUsed = report.coverage.unexercised.find((u) => u.route === "POST /api/purchasing/payments");
  assert.ok(neverUsed.why.includes("changes data") && neverUsed.why.some((w) => w.startsWith("sensitive")), "sensitive routes never used are marked");
  assert.ok(report.processes.length >= 1 && report.processes[0].reporting);
  assert.ok(report.overhead.requests >= 7);
});

test("a temporary exception stops counting at its end, even with access cached", async () => {
  const { owner, ana } = await setup();
  const ends = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const res = await call(app(), "POST", `/api/access/people/${ana.user.id}/exceptions`, { token: owner.token, body: { key: "products.catalog.view", effect: "allow", reason: "Five minutes", expiresAt: ends } });
  assert.equal(res.status, 200);
  await access.shadow.flush();
  await db.sequelize.query("DELETE FROM accessShadowEvents");
  await call(app(), "GET", "/products/list", { token: ana.token });
  await settle();
  clock.offset = 6 * 60 * 1000; // six minutes later; the cached access was valid for up to 60 s, but only until the end date
  await call(app(), "GET", "/products/list", { token: ana.token });
  await settle();
  await access.shadow.flush();
  const outcomes = (await events()).filter((r) => r.userId === ana.user.id).map((r) => r.outcome).sort();
  assert.deepEqual(outcomes, ["matchedAllow", "oldAllowNewDeny"]);
});

test("turning it off stops it at once", async () => {
  const { owner, ana } = await setup();
  const off = await call(app(), "PUT", "/api/access/shadow", { token: owner.token, body: { on: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.here.on, false);
  const before = access.shadow.status().sinceStart.evaluated;
  await call(app(), "GET", "/products/list", { token: ana.token });
  await settle();
  assert.equal(access.shadow.status().sinceStart.evaluated, before);
  const report = (await call(app(), "GET", "/api/access/shadow", { token: owner.token })).body;
  assert.equal(report.status, "off");
});

test("failures never touch the request and are visible: judging errors, missing tables, a database that can't be written", async () => {
  const owner = await createUser(db, { role: "admin" });
  await makeOwner(owner.user);
  const realStore = createAccessStore({ sequelize: db.sequelize });
  await realStore.setSetting("shadowMode", "on", null, null);
  let failWrites = false;
  const store = {
    ...realStore,
    configsFor: async () => {
      throw new Error("draft unreadable");
    },
    query: async (sql, replacements) => {
      if (failWrites && /^\s*INSERT INTO accessShadow/.test(sql)) throw new Error("disk full");
      return realStore.query(sql, replacements);
    },
  };
  const purchasing = require("../../modules/purchasing");
  const shadow = createShadow({ store, purchasing: purchasing.featureFlags, log: { error: () => {} } });
  await shadow.applySetting();
  assert.equal(shadow.status().on, true);
  const staff = await createUser(db, { role: "listing" });
  await grant(db, staff.user, ["products.view"]);
  const s = await startServer(shadow.middleware, (a) => a.use("/products", require("../../routes/Products")));
  try {
    assert.equal((await call(appLike(s.base), "GET", "/products/list", { token: staff.token })).status, 200, "the request is answered as usual");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(shadow.status().sinceStart.errors, 1, "the judging error is counted");
    assert.match(shadow.status().lastError, /draft unreadable/);
    failWrites = true;
    await shadow.flush();
    assert.equal(shadow.status().sinceStart.flushFailures, 1);
    assert.equal(shadow.status().pendingEvents, 1, "kept for the next try");
    failWrites = false;
    await shadow.flush();
    const [[health]] = await db.sequelize.query("SELECT SUM(errors) AS errors, SUM(flushFailures) AS failures FROM accessShadowHealth");
    assert.equal(Number(health.errors), 1);
    assert.equal(Number(health.failures), 1, "the failed write is reported once it can be");
    const [[event]] = await db.sequelize.query("SELECT outcome, detail FROM accessShadowEvents WHERE outcome = 'error'");
    assert.match(event.detail, /draft unreadable/);
  } finally {
    shadow.stop();
    s.server.closeAllConnections();
    await new Promise((r) => s.server.close(r));
  }

  // Missing tables: off, requests untouched, the report says so.
  const noTables = { ...realStore, tablesReady: async () => false };
  const blind = createShadow({ store: noTables, purchasing: purchasing.featureFlags });
  await blind.applySetting();
  assert.equal(blind.status().on, false);
  assert.equal(blind.status().tablesReady, false);
  const s2 = await startServer(blind.middleware, (a) => a.use("/products", require("../../routes/Products")));
  try {
    assert.equal((await call(appLike(s2.base), "GET", "/products/list", { token: staff.token })).status, 200);
  } finally {
    blind.stop();
    s2.server.closeAllConnections();
    await new Promise((r) => s2.server.close(r));
  }
  const { createShadowReport } = require("../../core/access/shadowReport");
  const r = await createShadowReport({ store: noTables, shadow: blind }).report({});
  assert.equal(r.status, "tablesMissing");

  // The environment switch keeps it off whatever the setting says.
  const forced = createShadow({ store: realStore, purchasing: purchasing.featureFlags, env: { ACCESS_SHADOW: "off" } });
  await forced.applySetting();
  assert.equal(forced.status().on, false);
  assert.equal(forced.status().forcedOff, true);
  forced.stop();
});

test("starting, then not reporting: on, but no process has written for minutes", async () => {
  const { owner } = await setup();
  const right = (await call(app(), "GET", "/api/access/shadow", { token: owner.token })).body;
  // ("problems", not "healthy", only because this test app has a route without a rule on purpose.)
  assert.equal(right.status, "problems", JSON.stringify({ status: right.status, live: right.live }));
  assert.deepEqual(right.live.unmapped, ["GET /zz/unmapped"]);
  assert.equal(right.processes[0].reporting, true, "turning it on saves this process's first report at once");
  await db.sequelize.query("DELETE FROM accessShadowHealth");
  const starting = (await call(app(), "GET", "/api/access/shadow", { token: owner.token })).body;
  assert.equal(starting.status, "starting", "just turned on, no report yet: starting, not an alarm");
  await access.shadow.flush();
  clock.offset = 10 * 60 * 1000;
  const report = (await call(app(), "GET", "/api/access/shadow", { token: owner.token })).body;
  assert.equal(report.status, "notReporting");
});

test("old rows are removed after the retention period", async () => {
  await setup();
  await db.sequelize.query(
    `INSERT INTO accessShadowEvents (eventKey, day, userId, routeKey, outcome, configured, count, firstAt, lastAt)
     VALUES ('old1', '2020-01-01', 1, 'GET /x', 'matchedAllow', 0, 3, '2020-01-01 00:00:00', '2020-01-01 00:00:00')`
  );
  await db.sequelize.query(
    "INSERT INTO accessShadowHealth (hour, process, lastSeenAt) VALUES ('2020-01-01 00:00:00', 'old', '2020-01-01 00:00:00')"
  );
  const purchasing = require("../../modules/purchasing");
  const fresh = createShadow({ store: createAccessStore({ sequelize: db.sequelize }), purchasing: purchasing.featureFlags });
  await fresh.applySetting();
  await fresh.flush();
  fresh.stop();
  const [[e]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessShadowEvents WHERE eventKey = 'old1'");
  const [[h]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessShadowHealth WHERE process = 'old'");
  assert.equal(Number(e.n), 0);
  assert.equal(Number(h.n), 0);
});

test("time it costs: measured per request, small next to the request itself", async () => {
  const { owner, ana } = await setup();
  await call(app(), "POST", `/api/access/people/${ana.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" } });
  const timeRequests = async (n) => {
    const started = process.hrtime.bigint();
    for (let i = 0; i < n; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await call(app(), "GET", "/products/checklist", { token: ana.token });
    }
    return Number(process.hrtime.bigint() - started) / 1000 / n;
  };
  await timeRequests(20); // warm up
  const before = access.shadow.status().sinceStart;
  const withShadow = await timeRequests(150);
  await settle();
  const afterOn = access.shadow.status().sinceStart;
  await call(app(), "PUT", "/api/access/shadow", { token: owner.token, body: { on: false } });
  const without = await timeRequests(150);
  const judged = afterOn.evaluated - before.evaluated;
  const beforeAnswer = (afterOn.pathMicros - before.pathMicros) / judged;
  const afterAnswer = (afterOn.evalMicros - before.evalMicros) / judged;
  console.log(
    `Shadow mode cost: ${beforeAnswer.toFixed(1)} µs before the answer, ${afterAnswer.toFixed(1)} µs after it, per request; ` +
      `request round trip ${withShadow.toFixed(0)} µs with shadow mode, ${without.toFixed(0)} µs without (${judged} judged)`
  );
  assert.ok(judged >= 150);
  assert.ok(beforeAnswer < 200, `before the answer: ${beforeAnswer} µs`);
  assert.ok(afterAnswer < 2000, `after the answer: ${afterAnswer} µs`);
});
