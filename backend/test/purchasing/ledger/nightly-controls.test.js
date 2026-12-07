"use strict";

// Release 2, part 8: the nightly integrity check. The ledger's 13 control checks run once a night (cron
// purchasingControls.js) and the result is saved, one row per New York date, so a failure is seen even when nobody
// opens Reports. Checks: nothing runs or is saved while the ledger is empty; a run reads only (its transaction is
// rolled back); one row per night, also when two servers run it at once; a failure is saved with its detail and
// Reports says since when; invoices waiting for a decision are counted, not failures; a crash is saved as "error"
// with its message only; a job that stopped running shows as stale; the route and its permission; the schedule.
// Invoices go through the real Invoice Tracker routes, then the payment move runs. Every name is invented.

require("../../support/env");
const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createControlRuns, createLedger } = require("../../../modules/purchasing/ledger/public");
const { todayNY, addDays } = require("../../../modules/purchasing/ledger/dates");
const { one, count, rowsOf, replaceItems, ledgerSnapshot } = require("./support/fixtures");

const VENDOR = "Nightly Check Supply";
const BASE = todayNY();
const night = (k) => addDays(BASE, k); // the checks are run "as of" nights after today: no record is dated later

let db;
let sequelize;
let it;
let api;
let world;
let viewer; // sees payments (and so Reports)
let outsider; // no Purchasing permission
const ids = {};
const quiet = { log: () => {}, error: () => {} };
const logged = [];
const capture = { log: (m) => logged.push(["log", m]), error: (m) => logged.push(["error", m]) };

const runsOn = (day, extra = {}) => createControlRuns({ sequelize, today: () => day, log: quiet, ...extra });
const itCall = (method, p, body) => it.request(method, `/invoice-tracker${p}`, { token: world.admin.token, body });
const call = (who, p) => api.request("GET", `/api/purchasing${p}`, { token: who.token });
const runRows = () => rowsOf(sequelize, "SELECT DATE_FORMAT(runDate, '%Y-%m-%d') AS runDate, result, failedKeys, waitingCount FROM purchasingControlRuns ORDER BY runDate");
const breakFields = (id, status) =>
  // Simulates a bug that bypassed the projection (the guard only lets a write through with a new sequence number).
  sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = :status, paymentProjectionSeq = paymentProjectionSeq + 1 WHERE id = :id", {
    replacements: { id, status },
  });
const grant = async (user, keys) => {
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: user.user.id, keys } }
  );
  PermissionService.clearUserCache(user.user.id);
};
const create = async (form) => {
  const res = await itCall("POST", "", baseInvoice({ vendorName: VENDOR, orderDate: "2026-11-02", ...form }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  viewer = await createUser(db, { role: "listing" });
  outsider = await createUser(db, { role: "listing" });
  await grant(viewer, ["payments.view"]);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'reports')");
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("before any invoice has a payment schedule there is nothing to check: nothing runs, nothing is saved", async () => {
  const r = await runsOn(night(0)).runNightly();
  assert.deepEqual(r, { runDate: night(0), skipped: "not_in_use" });
  assert.equal(await count(sequelize, "purchasingControlRuns"), 0);
  const list = await runsOn(night(0)).list();
  assert.deepEqual({ latest: list.latest, failingSince: list.failingSince, stale: list.stale, runs: list.runs }, { latest: null, failingSince: null, stale: false, runs: [] });
});

test("after the move: the checks pass and the night is saved with every check; the run reads only", async () => {
  ids.credit = await create({ invoiceNumber: "NC-9001", items: [{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 100 }], paymentStatus: "credit", paymentDueBy: "2026-12-20" });
  ids.partial = await create({
    invoiceNumber: "NC-9002",
    items: [{ sku: "TST-CEDAR-50", quantity: 3, unitPrice: 100 }],
    paymentStatus: "partial",
    paymentDueBy: "2026-12-28",
    partialPaymentAmount: 100,
  });
  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-8", reason: "nightly check tests" });
  assert.equal(move.applied, true, JSON.stringify(move));

  const before = await ledgerSnapshot(sequelize);
  const fieldsBefore = await rowsOf(sequelize, "SELECT id, paymentStatus, paymentProjectionSeq FROM invoiceTrackerInvoices ORDER BY id");
  logged.length = 0;
  const r = await createControlRuns({ sequelize, today: () => night(1), log: capture }).runNightly();
  assert.equal(r.result, "passed", JSON.stringify(r));
  assert.deepEqual(r.failedKeys, []);
  assert.equal(r.waitingCount, 0);
  assert.ok(Number.isInteger(r.durationMs) && r.durationMs >= 0);
  assert.deepEqual(await ledgerSnapshot(sequelize), before, "the checks wrote nothing to the ledger");
  assert.deepEqual(await rowsOf(sequelize, "SELECT id, paymentStatus, paymentProjectionSeq FROM invoiceTrackerInvoices ORDER BY id"), fieldsBefore);
  assert.deepEqual(logged, [["log", `Purchasing nightly checks ${night(1)}: passed (13 checks, 0 invoice(s) waiting for a decision, ${r.durationMs} ms)`]]);

  const { latest } = await runsOn(night(1)).list();
  assert.equal(latest.runDate, night(1));
  assert.equal(latest.result, "passed");
  assert.deepEqual(
    latest.checks.map((c) => [c.key, c.ok]),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((k) => [k, true])
  );
  assert.equal(latest.checks.find((c) => c.key === 12).detail, "2 invoices");
  assert.equal(latest.errorMessage, null);
  assert.ok(!Number.isNaN(new Date(latest.ranAt).getTime()));
});

test("one saved result per night: a second run, or two servers at once, adds nothing", async () => {
  const again = await runsOn(night(1)).runNightly();
  assert.equal(again.skipped, "already_ran");
  assert.equal(again.result, "passed");

  const both = await Promise.all([runsOn(night(2)).runNightly(), runsOn(night(2)).runNightly()]);
  assert.equal(both.filter((r) => r.result && !r.skipped).length, 1, JSON.stringify(both));
  assert.equal(both.filter((r) => r.skipped === "already_ran").length, 1, JSON.stringify(both));
  assert.deepEqual(
    (await runRows()).map((r) => [r.runDate, r.result]),
    [
      [night(1), "passed"],
      [night(2), "passed"],
    ]
  );
});

test("a failing check is saved with its detail; Reports says since when; once fixed the next night passes", async () => {
  await breakFields(ids.credit, "unpaid");
  logged.length = 0;
  const r3 = await createControlRuns({ sequelize, today: () => night(3), log: capture }).runNightly();
  assert.equal(r3.result, "failed");
  assert.deepEqual(r3.failedKeys, [12]);
  assert.deepEqual(logged, [["error", `Purchasing nightly checks ${night(3)}: FAILED, check(s) 12. See Purchasing > Reports.`]]);
  assert.equal((await runsOn(night(4)).runNightly()).result, "failed");

  const list = await runsOn(night(4)).list();
  assert.equal(list.latest.result, "failed");
  assert.equal(list.failingSince, night(3));
  assert.equal(list.stale, false);
  const twelve = list.latest.checks.find((c) => c.key === 12);
  assert.equal(twelve.ok, false);
  assert.equal(twelve.detail, "NC-9001 (paymentStatus)");
  assert.deepEqual(
    list.latest.checks.filter((c) => !c.ok).map((c) => c.key),
    [12]
  );

  await breakFields(ids.credit, "credit");
  assert.equal((await runsOn(night(5)).runNightly()).result, "passed");
  const fixed = await runsOn(night(5)).list();
  assert.equal(fixed.latest.result, "passed");
  assert.equal(fixed.failingSince, null);
  assert.deepEqual(
    fixed.runs.map((r) => [r.runDate, r.result]),
    [
      [night(5), "passed"],
      [night(4), "failed"],
      [night(3), "failed"],
      [night(2), "passed"],
      [night(1), "passed"],
    ]
  );
});

test("an invoice whose total changed and waits for a decision is counted, not a failure", async () => {
  // An item added that the schedule doesn't have yet (+$20).
  await replaceItems(sequelize, ids.credit, [
    { sku: "TST-ROSE-100", unitPriceCents: 10000, quantity: 5 },
    { sku: "TST-CEDAR-50", unitPriceCents: 2000, quantity: 1 },
  ]);
  const r = await runsOn(night(6)).runNightly();
  assert.equal(r.result, "passed", JSON.stringify(r));
  assert.equal(r.waitingCount, 1);
  const { latest } = await runsOn(night(6)).list();
  assert.deepEqual(latest.waiting, [{ invoiceId: ids.credit, invoiceNumber: "NC-9001", differenceCents: 2000 }]);
  await replaceItems(sequelize, ids.credit, [{ sku: "TST-ROSE-100", unitPriceCents: 10000, quantity: 5 }]);
});

test("checks that can't run are saved as an error with the message only; the transaction is rolled back either way", async () => {
  const qty = async () => Number((await one(sequelize, "SELECT quantity FROM Products WHERE sku = 'TST-ROSE-100'")).quantity);
  const stock = await qty();
  const real = createLedger({ sequelize }).query;
  // Whatever happens inside the checks' transaction is not kept (a check never writes; this one pretends to).
  const writes = {
    controls: async ({ today, transaction }) => {
      await sequelize.query("UPDATE Products SET quantity = quantity + 1000 WHERE sku = 'TST-ROSE-100'", { transaction });
      return real.controls({ today, transaction });
    },
  };
  assert.equal((await runsOn(night(7), { query: writes }).runNightly()).result, "passed");
  assert.equal(await qty(), stock, "rolled back");

  const crashes = {
    controls: async ({ transaction }) => {
      await sequelize.query("UPDATE Products SET quantity = quantity + 1000 WHERE sku = 'TST-ROSE-100'", { transaction });
      throw Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), { sql: "SELECT secret FROM somewhere" });
    },
  };
  logged.length = 0;
  const r = await createControlRuns({ sequelize, today: () => night(8), query: crashes, log: capture }).runNightly();
  assert.equal(r.result, "error");
  assert.equal(await qty(), stock, "rolled back");
  assert.deepEqual(logged, [["error", `Purchasing nightly checks ${night(8)}: could not run (Lock wait timeout exceeded; try restarting transaction)`]]);
  const { latest, failingSince } = await runsOn(night(8)).list();
  assert.deepEqual(
    { result: latest.result, errorMessage: latest.errorMessage, checks: latest.checks, failedKeys: latest.failedKeys },
    { result: "error", errorMessage: "Lock wait timeout exceeded; try restarting transaction", checks: [], failedKeys: [] }
  );
  assert.equal(failingSince, night(8));
  const raw = await one(sequelize, "SELECT * FROM purchasingControlRuns WHERE runDate = :d", { d: night(8) });
  assert.ok(!JSON.stringify(raw).includes("SELECT secret"), "the SQL is not saved");
});

test("a job that stopped running shows as stale two days after its last run", async () => {
  assert.equal((await runsOn(night(9)).list()).stale, false);
  const two = await runsOn(night(10)).list();
  assert.equal(two.stale, true);
  assert.equal(two.daysSinceLatest, 2);
  assert.equal(two.latest.runDate, night(8));
});

test("the Reports route lists the nights, newest first, for people who see payments only", async () => {
  const res = await call(viewer, "/reports/controls/nightly?limit=3");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(
    res.body.runs.map((r) => [r.runDate, r.result]),
    [
      [night(8), "error"],
      [night(7), "passed"],
      [night(6), "passed"],
    ]
  );
  assert.equal(res.body.latest.runDate, night(8));
  assert.equal(res.body.today, todayNY());
  assert.equal((await call(world.admin, "/reports/controls/nightly")).body.runs.length, 8);
  const denied = await call(outsider, "/reports/controls/nightly");
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test("the job: scheduled at 3:45 AM New York time unless turned off; skips while migrations are pending; runs for today", async () => {
  const file = path.join(__dirname, "..", "..", "..", "cron", "purchasingControls.js");
  const cronPath = require.resolve("node-cron", { paths: [path.dirname(file)] });
  const real = require.cache[cronPath];
  const scheduled = [];
  require.cache[cronPath] = { id: cronPath, filename: cronPath, loaded: true, exports: { schedule: (expr, fn, opts) => scheduled.push([expr, opts]) } };
  const load = (env) => {
    const saved = process.env.PURCHASING_CONTROLS_CRON;
    if (env === undefined) delete process.env.PURCHASING_CONTROLS_CRON;
    else process.env.PURCHASING_CONTROLS_CRON = env;
    delete require.cache[file];
    try {
      return require(file);
    } finally {
      if (saved === undefined) delete process.env.PURCHASING_CONTROLS_CRON;
      else process.env.PURCHASING_CONTROLS_CRON = saved;
    }
  };
  let job;
  try {
    job = load(undefined);
    assert.deepEqual(scheduled, [["45 3 * * *", { timezone: "America/New_York" }]]);
    load("off");
    assert.equal(scheduled.length, 1, "off schedules nothing");
  } finally {
    if (real) require.cache[cronPath] = real;
    else delete require.cache[cronPath];
    delete require.cache[file];
  }

  const pending = await job.runOnce({ sequelize, log: quiet, schema: () => ({ ok: false, pending: ["20261207_purchasing_080_nightly_checks.js"] }) });
  assert.deepEqual(pending, { skipped: "schema_not_current" });
  assert.equal(await count(sequelize, "purchasingControlRuns", "runDate = :d", { d: todayNY() }), 0);
  const ran = await job.runOnce({ sequelize, log: quiet, schema: () => ({ ok: true }) });
  assert.equal(ran.runDate, todayNY());
  assert.equal(ran.result, "passed", JSON.stringify(ran));
});

test("a night that fails or can't run emails PURCHASING_ALERT_EMAILS once; passed nights, repeats and no addresses send nothing", async () => {
  // Owner, Dec 7: an email when the nightly check fails, so nobody has to open Reports every morning.
  const { createNightlyAlert } = require("../../../modules/purchasing/ledger/public");
  const show = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const sent = [];
  const env = { PURCHASING_ALERT_EMAILS: "Owner@Example.test, accounts@example.test, owner@example.test, not-an-address" };
  const recorder = async (m) => {
    sent.push(m);
    return true;
  };
  const alertWith = (e, send = recorder) => createNightlyAlert({ env: e, log: quiet, send });

  assert.equal((await runsOn(night(20), { alert: alertWith(env) }).runNightly()).result, "passed");
  assert.equal(sent.length, 0, "a passed night sends nothing");

  await breakFields(ids.credit, "unpaid");
  assert.equal((await runsOn(night(21), { alert: alertWith(env) }).runNightly()).result, "failed");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["owner@example.test", "accounts@example.test"], "valid addresses, each once");
  assert.equal(sent[0].subject, `Inventoz: Purchasing nightly check failed (${show(night(21))})`);
  const { latest } = await runsOn(night(21)).list();
  const twelve = latest.checks.find((c) => c.key === 12);
  assert.ok(sent[0].text.includes(`found 1 failing check:\n\n- 12. ${twelve.name}\n`), sent[0].text);
  assert.ok(sent[0].html.includes(`12. ${twelve.name.replace(/&/g, "&amp;").replace(/'/g, "&#39;")}`), sent[0].html);
  for (const secret of ["NC-9001", "$", twelve.detail]) assert.ok(!sent[0].text.includes(secret) && !sent[0].html.includes(secret), `the email leaves out ${secret}`);

  assert.equal((await runsOn(night(21), { alert: alertWith(env) }).runNightly()).skipped, "already_ran");
  assert.equal(sent.length, 1, "a restart or a second server the same night sends no second email");

  logged.length = 0;
  await runsOn(night(22), { alert: createNightlyAlert({ env: {}, log: capture, send: recorder }) }).runNightly();
  assert.equal(sent.length, 1, "no addresses, no email");
  assert.deepEqual(logged, [["log", `Purchasing nightly checks ${night(22)}: no alert email sent (PURCHASING_ALERT_EMAILS is not set).`]]);

  const down = alertWith(env, async () => {
    throw new Error("SMTP down");
  });
  assert.equal((await runsOn(night(23), { alert: down }).runNightly()).result, "failed", "a failed send never fails the job");
  assert.equal((await one(sequelize, "SELECT result FROM purchasingControlRuns WHERE runDate = :d", { d: night(23) })).result, "failed");

  const crashes = {
    controls: async () => {
      throw new Error("Lock wait timeout exceeded; try restarting transaction");
    },
  };
  await createControlRuns({ sequelize, today: () => night(24), query: crashes, log: quiet, alert: alertWith(env) }).runNightly();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].subject, `Inventoz: the Purchasing nightly check could not run (${show(night(24))})`);
  assert.ok(!sent[1].text.includes("Lock wait"), "the error's text stays on Reports");

  // The real job sends through EmailService to the addresses in the server's settings.
  const EmailService = require("../../../Services/EmailService");
  const file = path.join(__dirname, "..", "..", "..", "cron", "purchasingControls.js");
  const saved = { cron: process.env.PURCHASING_CONTROLS_CRON, to: process.env.PURCHASING_ALERT_EMAILS, send: EmailService.sendEmail };
  process.env.PURCHASING_CONTROLS_CRON = "off";
  process.env.PURCHASING_ALERT_EMAILS = "owner@example.test";
  EmailService.sendEmail = recorder;
  try {
    delete require.cache[file];
    const job = require(file);
    await sequelize.query("DELETE FROM purchasingControlRuns WHERE runDate = :d", { replacements: { d: todayNY() } });
    const r = await job.runOnce({ sequelize, log: quiet, schema: () => ({ ok: true }) });
    assert.equal(r.result, "failed");
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2].to, ["owner@example.test"]);
  } finally {
    EmailService.sendEmail = saved.send;
    for (const [k, v] of [["PURCHASING_CONTROLS_CRON", saved.cron], ["PURCHASING_ALERT_EMAILS", saved.to]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete require.cache[file];
    await breakFields(ids.credit, "credit");
  }
});
