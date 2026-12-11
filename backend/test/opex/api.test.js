"use strict";
// Operating Expenses over HTTP against the test database: access (admins don't bypass it; closed until an owner
// exists), append-only history, request ids, row versions, the protected past (corrections need a reason, late
// entries don't), and the whole 19-month sample business entered through the API, whose figures must equal the
// engine's on the same data and reconcile with the listed occurrences.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const schemaGuard = require("../../core/schema/schemaGuard");
const shared = require("../../modules/opex/shared");
const D = require("../../modules/opex/engine/dates");
const X = require("../../modules/opex/engine/metrics");
const S = require("./fixtures/sampleBusiness");

let db;
let app;
let n = 0;
const rid = () => `t${Date.now().toString(36)}${(n += 1)}xyz`;
const money = (cents) => (cents / 100).toFixed(2);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await schemaGuard.check(db.sequelize, { models: db });
  const { createRouter } = require("../../modules/opex");
  app = await startApp((a) => a.use("/api/opex", createRouter({ sequelize: db.sequelize })));
});
after(async () => {
  shared.setTodayForTests(null);
  if (app) await app.close();
  await db.sequelize.close();
});

const setup = async () => {
  await reset();
  shared.setTodayForTests("2027-06-15");
  const owner = await createUser(db, { role: "listing", name: "Owner" });
  const editor = await createUser(db, { role: "listing", name: "Editor" });
  const viewer = await createUser(db, { role: "listing", name: "Viewer" });
  const admin = await createUser(db, { role: "admin", name: "Admin" });
  const q = (sql, replacements) => db.sequelize.query(sql, { replacements });
  return { owner, editor, viewer, admin, q };
};
const grantOwner = (q, user) => q("INSERT INTO opexAccess (userId, level, grantedBy) VALUES (:id, 'owner', :id)", { id: user.id });
const call = (method, path, who, body) => app.request(method, `/api/opex${path}`, { token: who && who.token, body: method === "GET" ? undefined : body });
const ok = async (method, path, who, body) => {
  const r = await call(method, path, who, body);
  assert.ok(r.status >= 200 && r.status < 300, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};
const create = (who, expense) => ok("POST", "/expenses", who, { requestId: rid(), expense });
const change = async (who, id, ch, extra = {}) => {
  const detail = await ok("GET", `/expenses/${id}`, who);
  return call("POST", `/expenses/${id}/changes`, who, { requestId: rid(), rowVersion: detail.expense.rowVersion, change: ch, ...extra });
};
const catId = async (who, name) => (await ok("GET", "/settings", who)).categories.find((c) => c.name === name).id;

const ROUTES = [
  ["GET", "/me"],
  ["GET", "/overview"],
  ["GET", "/compare"],
  ["GET", "/occurrences"],
  ["GET", "/expenses"],
  ["GET", "/expenses/1"],
  ["GET", "/suggestions?q=a"],
  ["GET", "/budgets"],
  ["GET", "/settings"],
  ["GET", "/history"],
  ["POST", "/expenses"],
  ["POST", "/expenses/1/preview"],
  ["POST", "/expenses/1/changes"],
  ["POST", "/categories"],
  ["PATCH", "/categories/1"],
  ["POST", "/categories/1/move-expenses"],
  ["PUT", "/budgets"],
  ["PUT", "/settings/alerts"],
  ["POST", "/alerts/dismiss"],
  ["PUT", "/settings/records-start"],
  ["GET", "/access"],
  ["PUT", "/access/1"],
  ["DELETE", "/access/1"],
];
const WRITE_ROUTES = ROUTES.filter(([m, p]) => m !== "GET" && p !== "/alerts/dismiss");
const OWNER_ROUTES = [["PUT", "/settings/records-start"], ["GET", "/access"], ["PUT", "/access/1"], ["DELETE", "/access/1"]];

test("access: closed until an owner exists; admins and unlisted users get 403 everywhere; view, edit and owner levels", async () => {
  const { owner, editor, viewer, admin, q } = await setup();
  assert.equal((await call("GET", "/me", null)).status, 401);
  // No owner yet: even someone listed is refused.
  await q("INSERT INTO opexAccess (userId, level) VALUES (:id, 'edit')", { id: editor.user.id });
  assert.equal((await call("GET", "/me", editor)).status, 403);
  await grantOwner(q, owner.user);
  assert.equal((await call("GET", "/me", editor)).status, 200);
  for (const [m, p] of ROUTES) {
    const r = await call(m, p, admin, {});
    assert.equal(r.status, 403, `admin ${m} ${p}`);
    assert.equal(r.body.code, "no_access");
  }
  await q("INSERT INTO opexAccess (userId, level) VALUES (:id, 'view')", { id: viewer.user.id });
  for (const [m, p] of WRITE_ROUTES) assert.equal((await call(m, p, viewer, {})).status, 403, `viewer ${m} ${p}`);
  assert.equal((await call("GET", "/overview", viewer)).status, 200);
  for (const [m, p] of OWNER_ROUTES) {
    const r = await call(m, p, editor, {});
    assert.deepEqual([r.status, r.body.code], [403, "owner_only"], `editor ${m} ${p}`);
  }
  const me = await ok("GET", "/me", owner);
  assert.deepEqual([me.level, me.isOwner, me.canEdit, me.recordsStart], ["owner", true, true, "2027-06"]);
  // A deactivated owner closes the module again.
  await q("UPDATE Users SET isActive = 0 WHERE id = :id", { id: owner.user.id });
  assert.equal((await call("GET", "/me", editor)).status, 403);
  await q("UPDATE Users SET isActive = 1 WHERE id = :id", { id: owner.user.id });
  // Only one owner, by the database itself.
  await assert.rejects(q("INSERT INTO opexAccess (userId, level) VALUES (:id, 'owner')", { id: admin.user.id }), /Duplicate|UniqueConstraint/);
  await assert.rejects(q("UPDATE opexAccess SET level = 'owner' WHERE userId = :id", { id: editor.user.id }), /Duplicate|UniqueConstraint/);
  // The owner manages access, can't change or remove their own, can't hand out ownership.
  assert.equal((await call("PUT", `/access/${admin.user.id}`, owner, { requestId: rid(), level: "view" })).status, 200);
  assert.equal((await call("GET", "/me", admin)).status, 200);
  assert.equal((await call("PUT", `/access/${admin.user.id}`, owner, { requestId: rid(), level: "owner" })).body.code, "bad_level");
  assert.equal((await call("PUT", `/access/${owner.user.id}`, owner, { requestId: rid(), level: "view" })).body.code, "owner_protected");
  assert.equal((await call("DELETE", `/access/${owner.user.id}`, owner, { requestId: rid() })).body.code, "owner_protected");
  const list = await ok("GET", "/access", owner);
  assert.deepEqual(list.items.map((i) => i.level), ["owner", "edit", "view", "view"]);
  assert.ok(list.candidates.every((c) => ![owner, editor, viewer, admin].some((u) => u.user.id === c.userId)));
  await ok("DELETE", `/access/${admin.user.id}`, owner, { requestId: rid() });
  assert.equal((await call("GET", "/me", admin)).status, 403);
  const hist = await ok("GET", "/history", owner);
  assert.deepEqual(hist.items.map((h) => h.action), ["revoke_access", "grant_access"]);
});

test("history is append-only; a 503 while migrations are pending", async () => {
  const { owner, q } = await setup();
  await grantOwner(q, owner.user);
  const cat = await catId(owner, "Snacks & supplies");
  await create(owner, { kind: "one_time", name: "Coffee", categoryId: cat, date: "2027-06-14", amount: "12.50" });
  await assert.rejects(q("UPDATE opexHistory SET reason = 'x'"), /append-only/);
  await assert.rejects(q("DELETE FROM opexHistory"), /append-only/);
  const report = schemaGuard.current();
  schemaGuard.setReportForTests({ ok: false, pending: ["x.js"], missingTables: [] });
  try {
    assert.equal((await call("GET", "/me", owner)).status, 503);
  } finally {
    schemaGuard.setReportForTests(report);
  }
});

test("quick one-time entry, double submissions, stale saves, validation", async () => {
  const { owner, editor, q } = await setup();
  await grantOwner(q, owner.user);
  await q("INSERT INTO opexAccess (userId, level) VALUES (:id, 'edit')", { id: editor.user.id });
  const cat = await catId(owner, "Snacks & supplies");
  const body = { requestId: rid(), expense: { kind: "one_time", name: "Coffee and snacks", categoryId: cat, date: "2027-06-14", amount: "1,234.50" } };
  const first = await ok("POST", "/expenses", owner, body);
  const again = await ok("POST", "/expenses", owner, body);
  assert.deepEqual([again.id, again.replayed, first.replayed], [first.id, true, false]);
  const [[count]] = await q("SELECT COUNT(*) AS n FROM opexExpenses");
  assert.equal(Number(count.n), 1);
  const reused = await call("POST", "/expenses", owner, { ...body, expense: { ...body.expense, amount: "5" } });
  assert.deepEqual([reused.status, reused.body.code], [409, "request_id_reused"]);
  assert.equal((await call("POST", "/expenses", editor, body)).body.code, "request_id_reused", "another user can't replay someone's request");
  // Concurrent duplicates: one row.
  const dup = { requestId: rid(), expense: { kind: "one_time", name: "Tape", categoryId: cat, date: "2027-06-14", amount: "9.99" } };
  const [a, b] = await Promise.all([call("POST", "/expenses", owner, dup), call("POST", "/expenses", owner, dup)]);
  assert.equal(a.body.id, b.body.id);
  const [[count2]] = await q("SELECT COUNT(*) AS n FROM opexExpenses");
  assert.equal(Number(count2.n), 2);
  // Stale save: two people edit the same version; the second is refused.
  const detail = await ok("GET", `/expenses/${first.id}`, owner);
  const save = (who, amount) => call("POST", `/expenses/${first.id}/changes`, who, { requestId: rid(), rowVersion: detail.expense.rowVersion, change: { type: "one_time", amount } });
  assert.equal((await save(owner, "1300.00")).status, 200);
  const late = await save(editor, "1400.00");
  assert.deepEqual([late.status, late.body.code], [409, "stale"]);
  // Concurrent saves on the same version: exactly one wins.
  const d2 = await ok("GET", `/expenses/${first.id}`, owner);
  const race = await Promise.all(["1.00", "2.00", "3.00"].map((amt) => call("POST", `/expenses/${first.id}/changes`, owner, { requestId: rid(), rowVersion: d2.expense.rowVersion, change: { type: "one_time", amount: amt } })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409]);
  // Validation.
  const bad = (expense) => call("POST", "/expenses", owner, { requestId: rid(), expense });
  assert.equal((await bad({ kind: "one_time", name: "", categoryId: cat, date: "2027-06-14", amount: "1" })).body.code, "required");
  assert.equal((await bad({ kind: "one_time", name: "x", categoryId: cat, date: "2027-06-14", amount: "1.234" })).body.code, "bad_amount");
  assert.equal((await bad({ kind: "one_time", name: "x", categoryId: cat, date: "2027-02-30", amount: "1" })).body.code, "bad_date");
  assert.equal((await bad({ kind: "one_time", name: "x", categoryId: 9999, date: "2027-06-14", amount: "1" })).body.code, "bad_category");
  assert.equal((await bad({ kind: "one_time", name: "x", categoryId: cat, date: "2027-05-31", amount: "1" })).body.code, "before_records_start");
  assert.equal((await call("POST", "/expenses", owner, { expense: dup.expense })).body.code, "request_id_required");
});

test("protected past: corrections need a reason and are audited; late entries don't; delete and restore need a reason", async () => {
  const { owner, q } = await setup();
  shared.setTodayForTests("2027-03-10");
  await grantOwner(q, owner.user);
  const me = await ok("GET", "/me", owner); // records start = Mar 2027
  assert.equal(me.recordsStart, "2027-03");
  const util = await catId(owner, "Utilities");
  const elec = await create(owner, { kind: "recurring", name: "Electricity", categoryId: util, frequency: "monthly", firstDate: "2027-03-20", amount: "650", isVariable: true });
  const rent = await create(owner, { kind: "recurring", name: "Rent", categoryId: await catId(owner, "Rent"), frequency: "monthly", firstDate: "2027-03-01", amount: "4500" });
  assert.equal(rent.changeKind, "normal");
  await change(owner, elec.id, { type: "entry", scheduledDate: "2027-03-20", amount: "701.10" });
  // Time passes: it is now June 15. March to May have ended; April and May electricity are waiting.
  shared.setTodayForTests("2027-06-15");
  const before = await ok("GET", "/overview?month=2027-04", owner);
  // A late entry: no reason needed, marked on the month.
  const fill = await change(owner, elec.id, { type: "entry", scheduledDate: "2027-04-20", amount: "688.00" });
  assert.deepEqual([fill.status, fill.body.changeKind], [200, "late_entry"]);
  // A normal edit from this month on: ended months untouched.
  const raise = await change(owner, rent.id, { type: "version", effectiveFrom: "2027-07-01", amount: "4725" });
  assert.deepEqual([raise.status, raise.body.changeKind], [200, "normal"]);
  const may = await ok("GET", "/overview?month=2027-05", owner);
  assert.equal(may.view.lines.fixed.amount, 450000);
  // A backdated change without a reason: refused with the effect; with a reason: saved as a correction.
  const preview = await ok("POST", `/expenses/${rent.id}/preview`, owner, { change: { type: "version", effectiveFrom: "2027-04-01", amount: "4600" } });
  assert.deepEqual([preview.changeKind, preview.needsReason, preview.effect.filter((m) => m.ended).map((m) => m.month)], ["correction", true, ["2027-04", "2027-05"]]);
  const refused = await change(owner, rent.id, { type: "version", effectiveFrom: "2027-04-01", amount: "4600" });
  assert.deepEqual([refused.status, refused.body.code], [409, "correction_needed"]);
  assert.deepEqual(refused.body.details.effect.months.find((m) => m.month === "2027-04"), { month: "2027-04", ended: true, before: 450000, after: 460000 });
  const fixed = await change(owner, rent.id, { type: "version", effectiveFrom: "2027-04-01", amount: "4600" }, { reason: "Landlord's April letter: rent went up in April" });
  assert.deepEqual([fixed.status, fixed.body.changeKind], [200, "correction"]);
  const after = await ok("GET", "/overview?month=2027-04", owner);
  assert.equal(after.view.scheduled - before.view.scheduled, 10000 + (68800 - 70110), "the April rent correction plus the April electricity filled in (estimate was the March amount)");
  assert.deepEqual([after.corrections, after.lateEntries], [1, 1]);
  const hist = (await ok("GET", `/history?expenseId=${rent.id}`, owner)).items;
  assert.deepEqual(hist.map((h) => [h.action, h.changeKind]), [["change_from_date", "correction"], ["change_from_date", "normal"], ["create", "normal"]]);
  assert.equal(hist[0].reason, "Landlord's April letter: rent went up in April");
  assert.deepEqual(hist[0].affectedMonths.slice(0, 2), ["2027-04", "2027-05"]);
  assert.equal(hist[0].earliestAffectedDate, "2027-04-01");
  assert.ok(hist[0].before.versions && hist[0].after.versions, "before and after are kept");
  // Delete and restore need a reason.
  assert.equal((await change(owner, elec.id, { type: "delete" })).body.code, "reason_required");
  assert.equal((await change(owner, elec.id, { type: "delete" }, { reason: "Entered twice" })).status, 200);
  assert.equal((await ok("GET", "/overview?month=2027-04", owner)).view.lines.variable.amount, 0);
  assert.equal((await change(owner, elec.id, { type: "restore" })).body.code, "reason_required");
  assert.equal((await change(owner, elec.id, { type: "restore" }, { reason: "It wasn't a duplicate" })).status, 200);
  assert.equal((await ok("GET", "/overview?month=2027-04", owner)).view.scheduled, after.view.scheduled);
  // Budgets for an ended month are corrections too.
  const b1 = await call("PUT", "/budgets", owner, { requestId: rid(), categoryId: null, month: "2027-04", amount: "9000", scope: "onward" });
  assert.equal(b1.body.code, "correction_needed");
  assert.equal((await call("PUT", "/budgets", owner, { requestId: rid(), categoryId: null, month: "2027-06", amount: "9000", scope: "onward" })).status, 200);
  // Records start: owner only, with a reason; moving it later hides earlier months.
  const st = await ok("GET", "/settings", owner);
  assert.equal((await call("PUT", "/settings/records-start", owner, { requestId: rid(), month: "2027-04", rowVersion: st.rowVersion })).body.code, "reason_required");
  await ok("PUT", "/settings/records-start", owner, { requestId: rid(), month: "2027-04", rowVersion: st.rowVersion, reason: "March was a test month" });
  assert.equal((await call("GET", "/overview?month=2027-03", owner)).body.code, "before_records_start");
  const occ = await ok("GET", "/occurrences?from=2027-01-01&to=2027-06-30", owner);
  assert.ok(occ.items.every((o) => o.date >= "2027-04-01"));
});

test("the 19-month sample business entered through the API: figures equal the engine's and reconcile with occurrences", async () => {
  const { owner, q } = await setup();
  shared.setTodayForTests("2025-12-15"); // entered at the start: everything is current or ahead, so these are normal edits
  await grantOwner(q, owner.user);
  const fx = S.build();
  const settings = await ok("GET", "/settings", owner);
  assert.equal(settings.recordsStart, "2025-12");
  const cat = new Map();
  for (const c of fx.categories) {
    const existing = settings.categories.find((x) => x.name === c.name);
    cat.set(c.id, existing ? existing.id : (await ok("POST", "/categories", owner, { requestId: rid(), name: c.name })).id);
  }
  const ids = new Map();
  for (const e of fx.expenses) {
    const v0 = e.versions[0];
    let input;
    if (e.kind === "one_time") input = { kind: "one_time", name: e.name, categoryId: cat.get(v0.categoryId), date: v0.date, amount: money(v0.amount), excludeFromTypical: e.excludeFromTypical };
    else if (e.kind === "allocated") input = { kind: "allocated", name: e.name, categoryId: cat.get(v0.categoryId), date: v0.date, amount: money(v0.amount), allocationMonths: v0.allocationMonths, allocationStartMonth: v0.allocationStartMonth };
    else input = { kind: "recurring", name: e.name, categoryId: cat.get(v0.categoryId), frequency: v0.frequency, firstDate: v0.firstDate, startDate: v0.effectiveFrom, amount: money(v0.amount), isVariable: v0.isVariable, estimateMethod: v0.estimateMethod || undefined };
    const r = await create(owner, input);
    ids.set(e.id, r.id);
    const id = r.id;
    if (e.kind === "recurring") {
      for (let i = 1; i < e.versions.length; i += 1) {
        const v = e.versions[i];
        let res;
        if (!v.active) res = await change(owner, id, { type: "end", endDate: D.addDays(v.effectiveFrom, -1) });
        else if (!e.versions[i - 1].active) res = await change(owner, id, { type: "restart", fromDate: v.effectiveFrom, firstDate: v.firstDate, amount: money(v.amount) });
        else res = await change(owner, id, { type: "version", effectiveFrom: v.effectiveFrom, amount: money(v.amount) });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.changeKind, "normal");
      }
      for (const en of e.entries) {
        const ch = { type: "entry", scheduledDate: en.scheduledDate };
        if (en.amount !== null) ch.amount = money(en.amount);
        if (en.movedToDate) ch.movedToDate = en.movedToDate;
        if (en.skipped) ch.skipped = true;
        if (en.note) ch.note = en.note;
        const res = await change(owner, id, ch);
        assert.equal(res.status, 200, JSON.stringify(res.body));
      }
    }
    if (e.deletedAt) assert.equal((await change(owner, id, { type: "delete" }, { reason: "Entered twice" })).status, 200);
  }
  for (const b of fx.budgets) {
    await ok("PUT", "/budgets", owner, { requestId: rid(), categoryId: b.categoryId === null ? null : cat.get(b.categoryId), month: b.fromMonth, amount: money(b.amount), scope: b.thisMonthOnly ? "month" : "onward" });
  }

  // Now it is June 15, 2027. The engine on the fixture (with the API's ids and categories) is the reference.
  shared.setTodayForTests("2027-06-15");
  const mapped = S.build().expenses.map((e) => ({
    ...e,
    id: ids.get(e.id),
    versions: e.versions.map((v) => ({ ...v, categoryId: v.categoryId === null ? null : cat.get(v.categoryId) })),
  }));
  const book = X.buildBook({ expenses: mapped, recordsStart: "2025-12", today: "2027-06-15", horizonMonth: "2028-07" });
  const avg = X.oneOffAverage(book, "2027-06-15");
  for (const m of ["2025-12", "2026-01", "2026-07", "2026-12", "2027-05", "2027-06"]) {
    const o = await ok("GET", `/overview?month=${m}`, owner);
    const ref = X.monthView(book, m, X.phaseOf(m, "2027-06-15") === "past" ? X.oneOffAverage(book, X.asOfFor(m, "2027-06-15")) : avg);
    for (const k of ["recorded", "estimated", "upcoming", "scheduled", "expected", "toDate"]) assert.equal(o.view[k], ref[k], `${m} ${k}`);
    assert.deepEqual(o.view.daily, ref.daily, `${m} daily`);
    assert.equal(o.typical.total, X.typicalMonth(book, X.asOfFor(m, "2027-06-15")).total, `${m} typical`);
    // The drill-down (listed occurrences) adds up to the card.
    const list = await ok("GET", `/occurrences?from=${D.firstDay(m)}&to=${D.lastDay(m)}`, owner);
    assert.equal(list.total, o.view.scheduled, `${m} occurrences = card`);
    assert.equal(o.view.categories.reduce((s, c) => s + c.scheduled, 0), o.view.scheduled);
    for (const c of o.view.categories) {
      const byCat = await ok("GET", `/occurrences?from=${D.firstDay(m)}&to=${D.lastDay(m)}&categoryId=${c.categoryId}`, owner);
      assert.equal(byCat.total, c.scheduled, `${m} category ${c.categoryId}`);
    }
  }
  const cur = await ok("GET", "/overview", owner);
  assert.equal(cur.typical.totals.oneOffs, 33488);
  assert.equal(cur.nextMonth.expected, X.monthView(book, "2027-07", avg).expected);
  assert.equal(cur.budget.overall.budget, 3000000);
  assert.equal(cur.budget.categories.find((c) => c.categoryId === cat.get(1)).budget, 1900000);
  assert.equal(cur.alerts.find((a) => a.type === "waiting").count, 4);
  const waiting = await ok("GET", "/occurrences?status=estimated", owner);
  assert.equal(waiting.count, 4);
  const cmp = await ok("GET", "/compare?from=2026-06&to=2027-05", owner);
  assert.equal(cmp.total, X.compare(book, { from: "2026-06", to: "2027-05", month: "2027-06" }).total);
  // Budgets grid: the one-month utilities budget and the carried ones.
  const grid = await ok("GET", "/budgets?from=2026-12&to=2027-02", owner);
  const util = (m) => grid.months.find((x) => x.month === m).categories.find((c) => c.categoryId === cat.get(4));
  assert.deepEqual([util("2026-12").budget, util("2027-01").budget, util("2027-01").source, util("2027-02").budget, util("2027-02").source], [80000, 95000, "month", 80000, "carried"]);
  // The expense list.
  const list = await ok("GET", "/expenses", owner);
  const agency = list.items.find((e) => e.id === ids.get(10));
  assert.deepEqual([agency.state, agency.endedOn], ["ended", "2027-01-31"]);
  assert.equal(list.items.some((e) => e.id === ids.get(11)), false, "deleted ones are not listed");
  assert.equal((await ok("GET", "/expenses?state=deleted", owner)).items.length, 1);
  const wages = list.items.find((e) => e.id === ids.get(1));
  assert.deepEqual([wages.state, wages.isVariable, wages.waiting, wages.frequency], ["running", true, 3, "weekly"]);

  // Fill a waiting amount right from the Waiting list (late entry for October 2026, normal for June).
  const w = waiting.items.find((o) => o.scheduledDate === "2026-10-09");
  const filled = await ok("POST", `/expenses/${w.expenseId}/changes`, owner, { requestId: rid(), rowVersion: w.rowVersion, change: { type: "entry", scheduledDate: w.scheduledDate, amount: "2456.25" } });
  assert.equal(filled.changeKind, "late_entry");
  const w2 = (await ok("GET", "/occurrences?status=estimated", owner)).items.find((o) => o.scheduledDate === "2027-06-11");
  assert.equal((await ok("POST", `/expenses/${w2.expenseId}/changes`, owner, { requestId: rid(), rowVersion: w2.rowVersion, change: { type: "entry", scheduledDate: w2.scheduledDate, amount: "2401" } })).changeKind, "normal");
  assert.equal((await ok("GET", "/occurrences?status=estimated", owner)).count, 2);

  // Duplicate: the template has the definition only; the copy starts with no payments or history of its own.
  const detail = await ok("GET", `/expenses/${ids.get(1)}`, owner);
  assert.equal(detail.template.firstDate, "2027-06-15");
  const copy = await create(owner, { ...detail.template, amount: money(detail.template.amount), name: "Warehouse wages (night shift)" });
  const copyDetail = await ok("GET", `/expenses/${copy.id}`, owner);
  assert.deepEqual([copyDetail.expense.entries.length, copyDetail.history.length, copyDetail.expense.versions.length], [0, 1, 1]);
  // Suggestions from earlier names.
  const sug = await ok("GET", "/suggestions?q=coff", owner);
  assert.deepEqual(sug.items.map((s) => [s.name, s.categoryId]), [["Coffee and snacks", cat.get(6)]]);
});

test("categories: rename keeps history, archive blocks new use, move running expenses from this month", async () => {
  const { owner, q } = await setup();
  await grantOwner(q, owner.user);
  const s = await ok("GET", "/settings", owner);
  const subs = s.categories.find((c) => c.name === "Subscriptions & software");
  const other = s.categories.find((c) => c.name === "Other");
  const tool = await create(owner, { kind: "recurring", name: "Design tool", categoryId: subs.id, frequency: "monthly", firstDate: "2027-06-03", amount: "49" });
  await ok("PATCH", `/categories/${subs.id}`, owner, { requestId: rid(), rowVersion: subs.rowVersion, name: "Software" });
  assert.equal((await call("POST", "/categories", owner, { requestId: rid(), name: "software" })).body.code, "duplicate_name");
  const renamed = (await ok("GET", "/settings", owner)).categories.find((c) => c.id === subs.id);
  await ok("PATCH", `/categories/${subs.id}`, owner, { requestId: rid(), rowVersion: renamed.rowVersion, archived: true });
  assert.equal((await call("POST", "/expenses", owner, { requestId: rid(), expense: { kind: "one_time", name: "x", categoryId: subs.id, date: "2027-06-14", amount: "1" } })).body.code, "archived_category");
  // Editing an expense already in the archived category still works.
  assert.equal((await change(owner, tool.id, { type: "version", effectiveFrom: "2027-07-03", amount: "59" })).status, 200);
  const moved = await ok("POST", `/categories/${subs.id}/move-expenses`, owner, { requestId: rid(), toCategoryId: other.id });
  assert.deepEqual(moved.moved.map((m) => [m.name, m.changeKind]), [["Design tool", "normal"]]);
  const occ = await ok("GET", `/occurrences?expenseId=${tool.id}&from=2027-06-01&to=2027-08-31`, owner);
  assert.ok(occ.items.every((o) => o.categoryId === other.id));
});

test("alerts: dismissed until the numbers change; settings validated", async () => {
  const { owner, q } = await setup();
  await grantOwner(q, owner.user);
  const util = await catId(owner, "Utilities");
  const e = await create(owner, { kind: "recurring", name: "Water", categoryId: util, frequency: "weekly", firstDate: "2027-06-01", amount: "30", isVariable: true });
  let o = await ok("GET", "/overview", owner);
  const a = o.alerts.find((x) => x.type === "waiting");
  assert.equal(a.count, 3);
  await ok("POST", "/alerts/dismiss", owner, { key: a.key, fingerprint: a.fingerprint });
  o = await ok("GET", "/overview", owner);
  assert.equal(o.alerts.some((x) => x.type === "waiting"), false);
  await change(owner, e.id, { type: "entry", scheduledDate: "2027-06-01", amount: "31" });
  o = await ok("GET", "/overview", owner);
  assert.equal(o.alerts.find((x) => x.type === "waiting").count, 2, "back once the numbers changed");
  const st = await ok("GET", "/settings", owner);
  assert.equal((await call("PUT", "/settings/alerts", owner, { requestId: rid(), rowVersion: st.rowVersion, alerts: { budget: { percent: 0 } } })).body.code, "bad_alerts");
  await ok("PUT", "/settings/alerts", owner, { requestId: rid(), rowVersion: st.rowVersion, alerts: { waiting: { on: false } } });
  assert.equal((await ok("GET", "/overview", owner)).alerts.some((x) => x.type === "waiting"), false);
  assert.equal((await call("PUT", "/settings/alerts", owner, { requestId: rid(), rowVersion: st.rowVersion, alerts: {} })).body.code, "stale");
});
