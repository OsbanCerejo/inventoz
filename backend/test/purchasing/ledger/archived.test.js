"use strict";

// Decision R2-3 (owner, Dec 7: "keep the archived invoices out. they were not meant to be in the reports"). An invoice
// archived in the Invoice Tracker (its "Delete") is left out of everything Purchasing shows as owed: the Overview, vendor
// balances, aging (any date), statements, the open-obligations export, the control checks and the "total changed,
// waiting" list. Its records stay (it can be opened, and the invoice list shows it with "Only archived"). Purchasing
// won't put a payment, a credit, a hold or a new schedule on it; money already on it can still be moved off or
// reversed. Restoring it in the Invoice Tracker brings it back everywhere. Every name and amount is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createControlRuns } = require("../../../modules/purchasing/ledger/public");
const { todayNY, addDays } = require("../../../modules/purchasing/ledger/dates");
const { rid, one, count, replaceItems } = require("./support/fixtures");

const VENDOR = "Archive Test Supply";
const ONLY_ARCHIVED = "Archive Only Supply";
const TODAY = todayNY();

let db;
let sequelize;
let it;
let api;
let world;
const ids = {};

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (method, path, body) => api.request(method, `/api/purchasing${path}`, { token: world.admin.token, body });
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
const archive = async (id) => {
  const res = await itCall("DELETE", `/${id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const restore = async (id) => {
  const res = await itCall("PATCH", `/${id}/restore`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

/** What Purchasing shows as owed, from every read that adds it up; they must always agree. */
const owed = async (vendorId = ids.vendor) => {
  const dash = await get("/dashboard");
  const balance = await get(`/balances/vendors/${vendorId}`);
  const aging = await get(`/reports/aging?vendorId=${vendorId}`);
  const stmt = await get(`/statements/vendors/${vendorId}`);
  const controls = await get("/reports/controls");
  const csv = await api.request("GET", `/api/purchasing/exports/open-obligations?vendorId=${vendorId}`, { token: world.admin.token });
  assert.equal(csv.status, 200);
  const control = String(csv.text || csv.body).trim().split(/\r?\n/).pop().split(",");
  return {
    dashboard: dash.outstandingCents,
    balance: balance.outstandingCents,
    aging: aging.totalCents,
    statement: stmt.closingBalanceCents,
    exportOpen: Math.round(Number(control[10]) * 100),
    controlsOk: controls.ok,
    failing: controls.checks.filter((c) => !c.ok).map((c) => `${c.key}: ${c.detail}`),
    agingInvoices: [...new Set(aging.rows.map((r) => r.invoiceNumber))].sort(),
    statementRefs: stmt.lines.map((l) => `${l.kind} ${l.reference} ${l.amountCents}`),
    openInvoices: balance.openInvoices,
    dash,
    controls,
  };
};
const same = (o, cents) => {
  assert.deepEqual(
    { dashboard: o.dashboard, balance: o.balance, aging: o.aging, statement: o.statement, exportOpen: o.exportOpen, controlsOk: o.controlsOk, failing: o.failing },
    { dashboard: cents, balance: cents, aging: cents, statement: cents, exportOpen: cents, controlsOk: true, failing: [] }
  );
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('overview', 'invoices', 'payments', 'reports')");

  // Entered in the Invoice Tracker before the move, as today.
  ids.open = await create({ invoiceNumber: "AR-01-OPEN", items: rose(10), paymentStatus: "unpaid" }); // $100, like the Lux America invoice
  ids.paid = await create({ invoiceNumber: "AR-02-PAID", items: rose(5), paymentStatus: "paid", paymentDate: "2026-11-20" }); // $50
  ids.keep = await create({ invoiceNumber: "AR-03-KEEP", items: rose(20), paymentStatus: "credit", paymentDueBy: addDays(TODAY, 10) }); // $200
  ids.part = await create({ invoiceNumber: "AR-04-PART", items: rose(8), paymentStatus: "unpaid" }); // $80
  ids.later = await create({ invoiceNumber: "AR-05-LATER", items: rose(6), paymentStatus: "unpaid" }); // $60, archived after a payment
  ids.changed = await create({ invoiceNumber: "AR-06-CHANGED", items: rose(3), paymentStatus: "paid", paymentDate: "2026-11-20" }); // $30
  ids.only = await create({ invoiceNumber: "AO-01", items: rose(7), paymentStatus: "unpaid" }, ONLY_ARCHIVED); // $70
  ids.vendor = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.open })).vendorId;
  ids.onlyVendor = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.only })).vendorId;

  // Archived ("deleted") in the Invoice Tracker before the move, like the 18 on the Nov 30 copy.
  await archive(ids.open);
  await archive(ids.paid);
  await archive(ids.only);

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-3", reason: "archived invoices tests" });
  assert.equal(move.applied, true, JSON.stringify(move));
  // Credits and holds are moved to Purchasing in a later stage; here they are, to test them on archived invoices.
  await sequelize.query("UPDATE purchasingAuthority SET owner = 'service' WHERE writeType = 'credits.refunds_holds'");
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("invoices archived before the move: scheduled and settled like the rest, but left out of everything owed", async () => {
  // The move still gives them a schedule and records the old payment, so restoring one later just works.
  assert.equal(await count(sequelize, "invoiceTerms", "invoiceId IN (:ids)", { ids: [ids.open, ids.paid, ids.only] }), 3);
  assert.equal(await count(sequelize, "vendorTransactions", "type = 'legacy_settlement' AND vendorId = :v AND amount = 50", { v: ids.vendor }), 1);
  assert.equal((await one(sequelize, "SELECT paymentStatus FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.paid })).paymentStatus, "paid");

  // Owed: AR-03 $200 + AR-04 $80 + AR-05 $60. Not AR-01's $100, and nothing of the other vendor's $70.
  const o = await owed();
  same(o, 34000);
  assert.equal(o.openInvoices, 3);
  assert.deepEqual(o.agingInvoices, ["AR-03-KEEP", "AR-04-PART", "AR-05-LATER"]);
  assert.ok(!o.statementRefs.some((l) => l.includes("AR-01") || l.includes("AR-02")), o.statementRefs.join("\n"));
  // AR-02's old payment ($50) isn't on the statement either; AR-06's ($30) is, with its invoice.
  assert.deepEqual(o.statementRefs.filter((l) => l.startsWith("legacy_settlement")).map((l) => l.split(" ").pop()), ["-3000"]);
  assert.equal(o.controls.checks.length, 13);

  // A vendor whose only invoice is archived owes nothing and isn't on the Overview.
  assert.ok(!o.dash.vendors.some((v) => v.vendorId === ids.onlyVendor));
  const other = await owed(ids.onlyVendor);
  assert.deepEqual([other.balance, other.aging, other.statement, other.exportOpen, other.statementRefs], [0, 0, 0, 0, []]);

  // Aging for an earlier date leaves it out too (archived means out, for any date).
  assert.equal((await get(`/reports/aging?vendorId=${ids.vendor}&asOf=${addDays(TODAY, -1)}`)).totalCents, 34000);
});

test("the invoice list hides archived invoices unless asked; an archived invoice still opens with its figures", async () => {
  const numbers = (body) => body.items.map((i) => i.invoiceNumber).sort();
  assert.deepEqual(numbers(await get(`/invoices?vendorId=${ids.vendor}`)), ["AR-03-KEEP", "AR-04-PART", "AR-05-LATER", "AR-06-CHANGED"]);
  assert.deepEqual(numbers(await get(`/invoices?vendorId=${ids.vendor}&archived=only`)), ["AR-01-OPEN", "AR-02-PAID"]);
  assert.equal((await get(`/invoices?vendorId=${ids.vendor}&archived=include`)).total, 6);
  // The payment form's invoice picker asks without the archived filter: AR-01 isn't offered.
  assert.equal((await get(`/invoices?vendorId=${ids.vendor}&sort=dueDate&direction=asc&pageSize=200`)).totals.openCents, 34000);

  const detail = await get(`/invoices/${ids.open}`);
  assert.equal(detail.isArchived, true);
  assert.equal(detail.status, "unpaid");
  assert.equal(detail.openCents, 10000);
});

test("Purchasing won't put a payment, a credit, a hold or a new schedule on an archived invoice; nothing is written", async () => {
  const before = {
    txns: await count(sequelize, "vendorTransactions"),
    apps: await count(sequelize, "vendorApplications"),
    holds: await count(sequelize, "paymentHolds"),
    lines: await count(sequelize, "invoiceObligations"),
  };
  const refused = async (res) => {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, "invoice_archived", JSON.stringify(res.body));
    assert.match(res.body.error || res.body.message, /AR-01-OPEN is archived in the Invoice Tracker\. Restore it there/);
  };
  await refused(await call("POST", "/payments", { requestId: rid("pay"), vendorId: ids.vendor, amountCents: 1000, method: "check", allocations: [{ invoiceId: ids.open, amountCents: 1000 }] }));
  await refused(await call("POST", `/invoices/${ids.open}/mark-paid`, { requestId: rid("paid") }));
  await refused(await call("POST", "/credits", { requestId: rid("cr"), vendorId: ids.vendor, amountCents: 500, categoryCode: "other", allocations: [{ invoiceId: ids.open, amountCents: 500 }] }));
  await refused(await call("POST", "/holds", { requestId: rid("hold"), invoiceId: ids.open, amountCents: 500, reason: "other" }));
  const line = await one(sequelize, "SELECT id, amount FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id: ids.open });
  await refused(await call("POST", `/invoices/${ids.open}/schedule`, { requestId: rid("sched"), reason: "new dates", rows: [{ dueDate: addDays(TODAY, 30), amountCents: 10000 }] }));
  assert.ok(line);
  assert.deepEqual(
    {
      txns: await count(sequelize, "vendorTransactions"),
      apps: await count(sequelize, "vendorApplications"),
      holds: await count(sequelize, "paymentHolds"),
      lines: await count(sequelize, "invoiceObligations"),
    },
    before
  );
});

test("a payment split over two invoices, one archived afterwards: the statement keeps the payment's full amount and still ends at what is owed", async () => {
  const pay = await call("POST", "/payments", {
    requestId: rid("split"),
    vendorId: ids.vendor,
    amountCents: 10000,
    method: "check",
    reference: "CHK-2207",
    allocations: [
      { invoiceId: ids.part, amountCents: 4000 },
      { invoiceId: ids.later, amountCents: 6000 },
    ],
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  const txnId = pay.body.transaction.id;
  same(await owed(), 34000 - 10000);

  await archive(ids.later);
  // AR-03 $200 + AR-04 $40 open. AR-05 had nothing open left; the $60 on it is out of the statement.
  let o = await owed();
  same(o, 24000);
  assert.deepEqual(o.agingInvoices, ["AR-03-KEEP", "AR-04-PART"]);
  const lines = (await get(`/statements/vendors/${ids.vendor}`)).lines.filter((l) => l.transactionId === txnId);
  assert.deepEqual(
    lines.map((l) => [l.kind, l.amountCents]),
    [
      ["payment", -10000],
      ["applied_to_archived", 6000],
    ]
  );
  assert.ok(!o.statementRefs.some((l) => l.includes("AR-05")), o.statementRefs.join("\n"));

  // Money already on an archived invoice can be moved off it, never onto one.
  const onto = await call("POST", `/payments/${txnId}/move`, { requestId: rid("onto"), fromInvoiceId: ids.part, toInvoiceId: ids.later, amountCents: 1000, reason: "wrong invoice" });
  assert.equal(onto.status, 409, JSON.stringify(onto.body));
  assert.equal(onto.body.code, "invoice_archived");
  const off = await call("POST", `/payments/${txnId}/move`, { requestId: rid("off"), fromInvoiceId: ids.later, toInvoiceId: ids.part, amountCents: 4000, reason: "AR-05 was cancelled" });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  o = await owed();
  same(o, 20000);
  assert.deepEqual(
    (await get(`/statements/vendors/${ids.vendor}`)).lines.filter((l) => l.transactionId === txnId).map((l) => [l.kind, l.amountCents]),
    [
      ["payment", -10000],
      ["applied_to_archived", 2000],
    ]
  );
});

test("a changed total on an archived invoice doesn't wait for a decision; restored, it waits again", async () => {
  await replaceItems(sequelize, ids.changed, [{ sku: "TST-ROSE-100", unitPriceCents: 1000, quantity: 5 }]); // $30 → $50, it was paid $30
  const waiting = async () => (await get("/reports/controls")).needsResync.map((s) => s.invoiceNumber);
  assert.deepEqual(await waiting(), ["AR-06-CHANGED"]);
  await archive(ids.changed);
  assert.deepEqual(await waiting(), []);
  const night = await createControlRuns({ sequelize, today: () => TODAY, log: { log() {}, error() {} } }).runNightly();
  assert.equal(night.result, "passed");
  assert.equal(night.waitingCount, 0);
  same(await owed(), 20000);
  await restore(ids.changed);
  assert.deepEqual(await waiting(), ["AR-06-CHANGED"]);
});

test("restoring archived invoices in the Invoice Tracker brings them back everywhere", async () => {
  await restore(ids.open);
  await restore(ids.later);
  // AR-03 $200 + AR-01 $100 + AR-05 $40 ($60, of which $20 is still paid after $40 was moved off it). AR-04 is paid.
  const o = await owed();
  const later = await get(`/invoices/${ids.later}`);
  assert.equal(later.openCents, 4000);
  same(o, 20000 + 10000 + 4000);
  assert.deepEqual(o.agingInvoices, ["AR-01-OPEN", "AR-03-KEEP", "AR-05-LATER"]);
  assert.ok(o.statementRefs.includes("invoice AR-01-OPEN 10000"), o.statementRefs.join("\n"));
  assert.ok(!o.statementRefs.some((l) => l.startsWith("applied_to_archived")), o.statementRefs.join("\n"));
  assert.deepEqual(
    (await get(`/invoices?vendorId=${ids.vendor}`)).items.map((i) => i.invoiceNumber).sort(),
    ["AR-01-OPEN", "AR-03-KEEP", "AR-04-PART", "AR-05-LATER", "AR-06-CHANGED"]
  );
  // AR-02 stays archived: its $50 old payment is still not on the statement.
  assert.deepEqual(o.statementRefs.filter((l) => l.startsWith("legacy_settlement")).map((l) => l.split(" ").pop()), ["-3000"]);
  // And money can go on a restored invoice again.
  const pay = await call("POST", "/payments", { requestId: rid("after"), vendorId: ids.vendor, amountCents: 1000, method: "check", allocations: [{ invoiceId: ids.open, amountCents: 1000 }] });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  same(await owed(), 33000);
});
