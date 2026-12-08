"use strict";

// Release 5.1, "Show old data" (decisions OD-1 to OD-11, owner, Dec 8 2026). One system-wide setting in Purchasing
// Settings. Hidden, Purchasing leaves out invoices entered before Dec 8 2026 (New York) and what belongs only to them:
// lists, receiving, totals, vendor balances, statements, reports and exports. A payment that also covers a new
// invoice still shows. Vendors stay. A search that only matches old invoices says how many it hid; an old invoice
// still opens by its link, marked old. Shown, old rows carry `old` for the "Before Dec 8" tag. The integrity checks
// always cover everything. Every name and amount is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove } = require("../../../modules/purchasing/ledger/public");
const { nyDayStart } = require("../../../modules/purchasing/flags/oldDataSetting");
const { rid, one, count } = require("./support/fixtures");

const VENDOR = "Old Data Test Supply";
const ONLY_OLD = "Old Only Supply";
const OLD_DAY = "2026-11-20 10:00:00"; // stored time, before the cut-off
const CUTOFF = "2026-12-08 01:00:00"; // NY midnight Dec 8 in the app's stored zone (-04:00)

let db;
let sequelize;
let it;
let api;
let world;
let clerk;
const ids = {};

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (method, path, body, who = world.admin) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const get = async (path) => {
  const res = await call("GET", path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
};
const create = async (form, vendorName = VENDOR) => {
  const res = await itCall("POST", "", baseInvoice({ vendorName, orderDate: "2026-11-02", ...form }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
};
const rose = (quantity) => [{ sku: "TST-ROSE-100", quantity, unitPrice: 10 }];
const makeOld = (id) => sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = :at WHERE id = :id", { replacements: { at: OLD_DAY, id } });
const setOld = (show, reason = "owner asked for a clean slate", who = world.admin) => call("PUT", "/settings/old-data", { show, reason }, who);
const csvOf = async (path) => {
  const res = await call("GET", path);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const lines = String(res.body).trim().split(/\r?\n/);
  return { lines, control: lines[lines.length - 1] };
};
const pay = async (amountCents, allocations) => {
  const res = await call("POST", "/payments", { requestId: rid("pay"), vendorId: ids.vendor, amountCents, method: "check", allocations });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.transaction.id;
};

/** Every read that adds up what is owed to the vendor. They must agree with each other, shown or hidden. */
const owed = async () => {
  const dash = await get("/dashboard");
  const balance = await get(`/balances/vendors/${ids.vendor}`);
  const aging = await get(`/reports/aging?vendorId=${ids.vendor}`);
  const stmt = await get(`/statements/vendors/${ids.vendor}`);
  const open = await csvOf(`/exports/open-obligations?vendorId=${ids.vendor}`);
  return { dash, balance, aging, stmt, open };
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  clerk = await createUser(db, { role: "listing" });
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query(
    "UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('overview', 'invoices', 'payments', 'reports', 'receiving', 'vendors')"
  );

  // From the Invoice Tracker, entered before Dec 8 (old)...
  ids.old1 = await create({ invoiceNumber: "OD-OLD-01", items: rose(10), paymentStatus: "unpaid" }); // $100
  ids.old2 = await create({ invoiceNumber: "OD-OLD-02", items: rose(5), paymentStatus: "paid", paymentDate: "2026-11-20" }); // $50, paid in the IT
  ids.old3 = await create({ invoiceNumber: "OD-OLD-03", items: rose(4), paymentStatus: "unpaid" }); // $40, archived
  ids.onlyOld = await create({ invoiceNumber: "OO-OLD-01", items: rose(7), paymentStatus: "unpaid" }, ONLY_OLD); // $70
  // ...and entered from Dec 8 on (new).
  ids.new1 = await create({ invoiceNumber: "OD-NEW-01", items: rose(8), paymentStatus: "unpaid" }); // $80
  ids.new2 = await create({ invoiceNumber: "OD-NEW-02", items: rose(6), paymentStatus: "unpaid" }); // $60
  for (const id of [ids.old1, ids.old2, ids.old3, ids.onlyOld]) await makeOld(id);
  const fresh = await one(sequelize, "SELECT MIN(createdAt >= :cut) AS ok FROM invoiceTrackerInvoices WHERE id IN (:ids)", { cut: CUTOFF, ids: [ids.new1, ids.new2] });
  assert.equal(Number(fresh.ok), 1, "the new invoices must be entered on or after Dec 8 2026 (check the computer's clock)");
  assert.equal((await itCall("DELETE", `/${ids.old3}`)).status, 200);
  ids.vendor = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.old1 })).vendorId;
  ids.onlyOldVendor = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.onlyOld })).vendorId;

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-OD", reason: "old data tests" });
  assert.equal(move.applied, true, JSON.stringify(move));

  // Recorded today in Purchasing.
  ids.split = await pay(7000, [
    { invoiceId: ids.old1, amountCents: 3000 },
    { invoiceId: ids.new1, amountCents: 4000 },
  ]); // covers an old and a new invoice: shows
  ids.oldOnly = await pay(2000, [{ invoiceId: ids.old1, amountCents: 2000 }]); // only an old invoice: hides with it
  ids.advance = await pay(2500, []); // nothing applied yet: shows
  ids.legacy = (await one(sequelize, "SELECT transactionId FROM vendorApplications WHERE invoiceId = :id", { id: ids.old2 })).transactionId;

  // A received line with a difference on an old and on a new invoice (Differences).
  for (const id of [ids.old1, ids.new1]) {
    await sequelize.query(
      `INSERT INTO invoiceTrackerInboundRows (invoiceId, sku, itemName, unitPrice, expectedQty, actualQty, resolutionStatus, inboundedQty, inboundedAt, mismatchReason, createdAt, updatedAt)
       VALUES (:id, 'TST-ROSE-100', 'Rose Oud Eau de Parfum', 10, 5, 4, 'inbounded', 4, NOW(), 'short_shipped', NOW(), NOW())`,
      { replacements: { id } }
    );
  }
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("the cut-off is midnight Dec 8 in New York, written as the app stores times", () => {
  assert.equal(nyDayStart("2026-12-08").toISOString(), "2026-12-08T05:00:00.000Z");
  assert.equal(nyDayStart("2026-07-01").toISOString(), "2026-07-01T04:00:00.000Z");
});

test("the setting: shown at first; only admins change it, with a reason; each change is in the settings history", async () => {
  const s = await get("/settings/flags");
  assert.deepEqual(s.oldData, { show: true, before: "2026-12-08", lastChange: null });
  assert.deepEqual((await get("/features")).oldData, { hidden: false, before: "2026-12-08" });

  assert.equal((await setOld(false, "clean slate", clerk)).status, 403);
  const bad = await setOld("no");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "bad_value");
  const short = await setOld(false, "  ok ");
  assert.equal(short.status, 400);
  assert.equal(short.body.code, "reason_required");
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'setting'"), 0);

  const res = await setOld(false);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { before: { show: true, before: "2026-12-08" }, after: { show: false, before: "2026-12-08" } });
  const audit = await one(sequelize, "SELECT entityKey, reason, userId FROM purchasingSettingsAudit WHERE entityType = 'setting'");
  assert.deepEqual({ ...audit }, { entityKey: "old_data", reason: "owner asked for a clean slate", userId: world.admin.user.id });
  const after1 = await get("/settings/flags");
  assert.equal(after1.oldData.show, false);
  assert.equal(after1.oldData.lastChange.reason, "owner asked for a clean slate");
  assert.deepEqual((await get("/features")).oldData, { hidden: true, before: "2026-12-08" });

  assert.equal((await setOld(true, "show it again for the test")).status, 200);
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'setting'"), 2);
});

test("shown: everything as before, old rows tagged old", async () => {
  await setOld(true, "shown for this test");
  const o = await owed();
  // OD-OLD-01 $100 - $30 - $20 = $50 + OD-NEW-01 $80 - $40 = $40 + OD-NEW-02 $60. OD-OLD-03 is archived.
  assert.deepEqual([o.balance.outstandingCents, o.aging.totalCents, o.balance.openInvoices], [15000, 15000, 3]);
  assert.equal(o.dash.outstandingCents, 15000 + 7000);
  assert.equal(o.stmt.closingBalanceCents, o.balance.netCents);
  assert.ok(!o.stmt.lines.some((l) => l.kind === "applied_to_old"));
  assert.match(o.open.control, /^CONTROL TOTAL \(/);
  assert.deepEqual(o.dash.oldData, { hidden: false, before: "2026-12-08" });

  const list = await get(`/invoices?vendorId=${ids.vendor}`);
  assert.deepEqual(
    list.items.map((i) => [i.invoiceNumber, i.old]).sort(),
    [
      ["OD-NEW-01", false],
      ["OD-NEW-02", false],
      ["OD-OLD-01", true],
      ["OD-OLD-02", true],
    ]
  );
  assert.equal(list.hiddenOld, undefined);
  const txns = await get(`/payments?vendorId=${ids.vendor}&pageSize=50`);
  const tagged = Object.fromEntries(txns.items.map((t) => [t.id, t.old]));
  assert.deepEqual([tagged[ids.split], tagged[ids.oldOnly], tagged[ids.advance], tagged[ids.legacy]], [false, true, false, true]);

  const rcv = await get(`/receiving/invoices?status=waiting&vendorId=${ids.vendor}`);
  const total = Object.values(rcv.counts).reduce((s, n) => s + n, 0);
  assert.equal(total, 4);
  const diffs = await get(`/receiving/differences?vendorId=${ids.vendor}`);
  assert.deepEqual(diffs.items.map((d) => [d.invoiceNumber, d.old]).sort(), [
    ["OD-NEW-01", false],
    ["OD-OLD-01", true],
  ]);
  const archived = await get("/invoices/archived?search=OD-OLD");
  assert.deepEqual(archived.items.map((a) => [a.invoiceNumber, a.old]), [["OD-OLD-03", true]]);
  const vendor = await get(`/vendors/${ids.vendor}`);
  assert.equal(vendor.counts.invoices, 5);
});

test("hidden: lists, receiving, totals, statements, reports and exports leave old data out, and agree", async () => {
  const shownControls = await get("/reports/controls");
  await setOld(false);
  const o = await owed();
  // OD-NEW-01 $40 open + OD-NEW-02 $60. The $25 advance is unused credit.
  assert.deepEqual([o.dash.outstandingCents, o.balance.outstandingCents, o.aging.totalCents, o.balance.openInvoices], [10000, 10000, 10000, 2]);
  assert.equal(o.balance.advancesCents, 2500);
  assert.equal(o.stmt.closingBalanceCents, o.balance.netCents);
  assert.equal(o.stmt.closingBalanceCents, 7500);
  assert.deepEqual(o.dash.oldData, { hidden: true, before: "2026-12-08" });
  assert.deepEqual(o.balance.oldData, { hidden: true, before: "2026-12-08" });
  // The vendor whose only invoice is old owes nothing here, and isn't on the Overview.
  assert.ok(!o.dash.vendors.some((v) => v.vendorId === ids.onlyOldVendor));
  assert.equal((await get(`/balances/vendors/${ids.onlyOldVendor}`)).outstandingCents, 0);
  // Paid in the last days: the split payment and the advance, not the one on the old invoice only.
  assert.deepEqual([o.dash.paidCount, o.dash.paidCents], [2, 9500]);

  // The statement keeps the split payment's full amount and adds back the part on the old invoice.
  assert.deepEqual(
    o.stmt.lines.filter((l) => l.transactionId === ids.split).map((l) => [l.kind, l.amountCents]),
    [
      ["payment", -7000],
      ["applied_to_old", 3000],
    ]
  );
  assert.ok(!o.stmt.lines.some((l) => l.transactionId === ids.oldOnly || l.transactionId === ids.legacy));
  assert.ok(!o.stmt.lines.some((l) => String(l.reference || "").includes("OD-OLD")), JSON.stringify(o.stmt.lines));

  // Exports say what they leave out.
  assert.match(o.open.control, /^CONTROL TOTAL excluding old data entered before 2026-12-08 \(2 rows\),/);
  const payments = await csvOf(`/exports/payments?vendorId=${ids.vendor}`);
  assert.match(payments.control, /^CONTROL TOTAL excluding old data entered before 2026-12-08 \(2 rows\),/);
  const aging = await csvOf(`/exports/aging?vendorId=${ids.vendor}`);
  assert.match(aging.control, /^CONTROL TOTAL as of \d{4}-\d{2}-\d{2} excluding old data entered before 2026-12-08 \(1 rows\),/);

  // Lists.
  const list = await get(`/invoices?vendorId=${ids.vendor}`);
  assert.deepEqual(list.items.map((i) => i.invoiceNumber).sort(), ["OD-NEW-01", "OD-NEW-02"]);
  assert.equal(list.hiddenOld, 0);
  const search = await get("/invoices?q=OD-OLD");
  assert.deepEqual([search.items.length, search.hiddenOld], [0, 2]);
  const txns = await get(`/payments?vendorId=${ids.vendor}&pageSize=50`);
  assert.deepEqual(txns.items.map((t) => t.id).sort((a, b) => a - b), [ids.split, ids.advance].sort((a, b) => a - b));

  // Receiving and Differences.
  const rcv = await get(`/receiving/invoices?status=waiting&vendorId=${ids.vendor}`);
  assert.equal(Object.values(rcv.counts).reduce((s, n) => s + n, 0), 2);
  assert.deepEqual(rcv.oldData, { hidden: true, before: "2026-12-08" });
  const rsearch = await get("/receiving/invoices?status=waiting&q=OD-OLD");
  assert.deepEqual([rsearch.items.length, rsearch.hiddenOld], [0, 2]);
  const diffs = await get(`/receiving/differences?vendorId=${ids.vendor}`);
  assert.deepEqual(diffs.items.map((d) => d.invoiceNumber), ["OD-NEW-01"]);
  assert.equal(diffs.total, 1);

  // Archived list and vendors: vendors stay, their counts are of new invoices only.
  const archived = await get("/invoices/archived?search=OD-OLD");
  assert.deepEqual([archived.items.length, archived.hiddenOld], [0, 1]);
  assert.equal((await get(`/vendors/${ids.vendor}`)).counts.invoices, 2);
  const vendors = await get(`/vendors?q=${encodeURIComponent(ONLY_OLD)}`);
  assert.deepEqual(vendors.items.map((v) => [v.name, v.invoiceCount]), [[ONLY_OLD, 0]]);

  // The integrity checks always cover everything: the same answer either way.
  const controls = await get("/reports/controls");
  assert.equal(controls.ok, true, JSON.stringify(controls.checks.filter((c) => !c.ok)));
  assert.deepEqual(controls, shownControls);
});

test("hidden: an old invoice, payment or receiving page still opens by its link, marked old", async () => {
  await setOld(false);
  const inv = await get(`/invoices/${ids.old1}`);
  assert.equal(inv.old, true);
  assert.equal(inv.openCents, 5000);
  assert.deepEqual(inv.oldData, { hidden: true, before: "2026-12-08" });
  assert.equal((await get(`/invoices/${ids.new1}`)).old, false);
  const txn = await get(`/payments/${ids.oldOnly}`);
  assert.equal(txn.old, true);
  assert.equal((await get(`/payments/${ids.split}`)).old, false);
  const page = await get(`/receiving/invoices/${ids.old1}`);
  assert.equal(page.invoice.old, true);
  assert.deepEqual(page.oldData, { hidden: true, before: "2026-12-08" });
});

test("switched back on, everything returns", async () => {
  await setOld(true, "show the old invoices again");
  const o = await owed();
  assert.deepEqual([o.balance.outstandingCents, o.aging.totalCents, o.dash.outstandingCents], [15000, 15000, 22000]);
  assert.equal((await get("/invoices?q=OD-OLD")).items.length, 2);
});

test("the migration's down step refuses once the setting has been changed", async () => {
  const migration = require("../../../migrations/20261208_purchasing_110_old_data");
  await assert.rejects(migration.down(sequelize.getQueryInterface()), /settings history/);
  assert.equal(await count(sequelize, "purchasingSettings", "settingKey = 'old_data'"), 1);
});
