"use strict";

// Decision R2-5 (owner, Dec 4): items added later to an old invoice (the Invoice Tracker's retroactive items button)
// don't change what is owed by themselves. The invoice stays as it was (paid stays paid) and Purchasing flags it as
// "total changed" and asks what to do:
//   - keep it as it is: the difference is recorded with a reason, kept out of what is owed, and the flag goes away;
//     only a further change brings the question back, for that further change only;
//   - add it to what is owed (sync-total): the schedule follows total − kept.
// A kept difference can be undone with a reason (the question comes back); it stays in the history.
// The payment move treats a kept difference the same way: what is owed is the total less what was kept.
// Invoices are entered through the real Invoice Tracker routes, as employees do today. Every name is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createLedger } = require("../../../modules/purchasing/ledger/public");
const { rid, one, count, rowsOf } = require("./support/fixtures");

let db;
let sequelize;
let it;
let api;
let world;
let clerk;
let ledger;
const ids = {};

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (who, method, path, body) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const detail = async (id) => {
  const res = await call(world.admin, "GET", `/invoices/${id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const fields = (id) =>
  one(
    sequelize,
    `SELECT paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            partialPaymentAmount FROM invoiceTrackerInvoices WHERE id = :id`,
    { id }
  );
const obligations = (id) => rowsOf(sequelize, "SELECT id, amount, status FROM invoiceObligations WHERE invoiceId = :id ORDER BY id", { id });
const vendorOf = async (id) => (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id })).vendorId;
const keep = (id, body, who = world.admin) => call(who, "POST", `/invoices/${id}/keep-difference`, { requestId: rid("keep"), ...body });
const planItem = async (id) => (await createPaymentMove({ sequelize }).plan()).items.find((i) => i.invoiceId === id);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  ledger = createLedger({ sequelize });
  clerk = await createUser(db, { role: "listing" });
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN ('payments.view')",
    { replacements: { userId: clerk.user.id } }
  );
  PermissionService.clearUserCache(clerk.user.id);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'reports')");

  // A: $1,000, paid in October. Items get added to it later, after the move.
  const a = await itCall(
    "POST",
    "",
    baseInvoice({ vendorName: "Total Change Supply", invoiceNumber: "TC-5001", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 100 }], paymentStatus: "paid", paymentDate: "2026-10-15" })
  );
  assert.equal(a.status, 201, JSON.stringify(a.body));
  ids.a = a.body.id;

  // B: $500, paid, given a schedule in Purchasing before the move; then a $20 item is added in the Invoice Tracker.
  const bForm = (items) =>
    baseInvoice({ vendorName: "Total Change Supply", invoiceNumber: "TC-5002", items, paymentStatus: "paid", paymentDate: "2026-10-20" });
  const b = await itCall("POST", "", bForm([{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 100 }]));
  assert.equal(b.status, 201, JSON.stringify(b.body));
  ids.b = b.body.id;
  const terms = await call(world.admin, "POST", `/invoices/${ids.b}/terms`, { requestId: rid("terms") });
  assert.equal(terms.status, 200, JSON.stringify(terms.body));
  const edited = await itCall("PUT", `/${ids.b}`, bForm([{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 100 }, { sku: "TST-CEDAR-50", quantity: 1, unitPrice: 20 }]));
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("before the move: a scheduled invoice whose total changed blocks the move until someone decides", async () => {
  const d = await detail(ids.b);
  assert.equal(d.totalCents, 52000);
  assert.equal(d.scheduledCents, 50000);
  assert.equal(d.keptCents, 0);
  assert.equal(d.needsResync, true);
  const item = await planItem(ids.b);
  assert.ok(item.blockers.some((b) => b.includes("schedule is for 500 but the invoice total is 520")), JSON.stringify(item.blockers));
});

test("before the move: kept as it is, the move pays what was owed ($500) and nothing blocks", async () => {
  const res = await keep(ids.b, { expectedTotalCents: 52000, reason: "Sample bottle, not billed" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.differenceCents, 2000);
  const d = await detail(ids.b);
  assert.equal(d.needsResync, false);
  assert.equal(d.keptCents, 2000);
  const item = await planItem(ids.b);
  assert.deepEqual(item.blockers, []);
  assert.equal(item.keptCents, 2000);
  assert.deepEqual(
    item.settlements.map((s) => s.amountCents),
    [50000]
  );
  assert.equal(item.expected.paymentStatus, "paid");
});

test("the move runs; B stays paid with its kept difference", async () => {
  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-5", reason: "total change tests" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const b = await detail(ids.b);
  assert.equal(b.status, "paid");
  assert.equal(b.needsResync, false);
  assert.equal(b.appliedCents, 50000);
  assert.equal((await fields(ids.b)).paymentStatus, "paid");
});

test("after the move, items added later leave the invoice paid, flagged as total changed, in both screens", async () => {
  // Received, inbound done and reopened (set directly: these aren't payment fields).
  await sequelize.query("UPDATE invoiceTrackerInvoices SET inboundStatus = 'done', reopenedAt = NOW() WHERE id = :id", { replacements: { id: ids.a } });
  const before = { fields: await fields(ids.a), obligations: await obligations(ids.a) };
  const res = await itCall("POST", `/${ids.a}/items/retroactive`, { items: [{ sku: "TST-CEDAR-50", quantity: 2, unitPrice: 50 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.totalAmount, 1100);
  assert.equal(res.body.paymentStatus, "paid");
  assert.equal(res.body.remainingBalance, 0);
  assert.equal(res.body.totalChangeAwaitingDecision, 100);
  assert.equal(res.body.keptNotOwed, 0);
  assert.deepEqual({ fields: await fields(ids.a), obligations: await obligations(ids.a) }, before);

  const d = await detail(ids.a);
  assert.equal(d.status, "paid");
  assert.equal(d.needsResync, true);
  assert.equal(d.totalCents, 110000);
  assert.equal(d.scheduledCents, 100000);
  assert.equal(d.openCents, 0);
  assert.deepEqual(d.keptDifferences, []);
  assert.deepEqual(
    d.items.map((i) => [i.sku, i.quantity, i.addedLater]),
    [
      ["TST-ROSE-100", 10, false],
      ["TST-CEDAR-50", 2, true],
    ]
  );
  assert.ok(d.items[1].addedLaterAt);

  const controls = await ledger.query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
  assert.deepEqual(
    controls.needsResync.map((n) => [n.invoiceNumber, n.differenceCents]),
    [["TC-5001", 10000]]
  );
});

test("only someone who can record payments decides; the reason and the total they saw are required", async () => {
  const requests = await count(sequelize, "purchasingRequests");
  const denied = await keep(ids.a, { expectedTotalCents: 110000, reason: "Free goods" }, clerk);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.permission, "payments.record");
  const noReason = await keep(ids.a, { expectedTotalCents: 110000, reason: "x" });
  assert.equal(noReason.status, 400, JSON.stringify(noReason.body));
  const noTotal = await keep(ids.a, { reason: "Free goods" });
  assert.equal(noTotal.status, 400, JSON.stringify(noTotal.body));
  // The person looked at the invoice before the items were added: nothing is saved.
  const stale = await keep(ids.a, { expectedTotalCents: 100000, reason: "Free goods" });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, "total_changed");
  assert.equal(await count(sequelize, "invoiceKeptDifferences", "invoiceId = :id", { id: ids.a }), 0);
  assert.equal(await count(sequelize, "purchasingRequests"), requests);
});

test("kept as paid: recorded with the reason, the flag goes away, nothing else changes", async () => {
  const before = { fields: await fields(ids.a), obligations: await obligations(ids.a), applications: await count(sequelize, "vendorApplications", "invoiceId = :id", { id: ids.a }) };
  const body = { requestId: rid("keep-a"), expectedTotalCents: 110000, reason: "Vendor sent the 2 bottles free" };
  const res = await call(world.admin, "POST", `/invoices/${ids.a}/keep-difference`, body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.differenceCents, 10000);
  assert.deepEqual(
    { fields: await fields(ids.a), obligations: await obligations(ids.a), applications: await count(sequelize, "vendorApplications", "invoiceId = :id", { id: ids.a }) },
    before
  );

  const d = await detail(ids.a);
  assert.equal(d.status, "paid");
  assert.equal(d.needsResync, false);
  assert.equal(d.keptCents, 10000);
  assert.equal(d.keptDifferences.length, 1);
  const k = d.keptDifferences[0];
  assert.equal(k.amountCents, 10000);
  assert.equal(k.invoiceTotalCents, 110000);
  assert.equal(k.scheduledCents, 100000);
  assert.equal(k.reason, "Vendor sent the 2 bottles free");
  assert.equal(k.status, "active");
  assert.ok(k.createdByName);
  ids.keptA = k.id;

  const itView = (await itCall("GET", `/${ids.a}`)).body;
  assert.equal(itView.totalChangeAwaitingDecision, null);
  assert.equal(itView.keptNotOwed, 100);
  assert.equal(itView.paymentStatus, "paid");

  const event = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'invoice.total_difference_kept' AND invoiceId = :id", { id: ids.a });
  assert.equal(event.reason, "Vendor sent the 2 bottles free");

  // The same request again replays; deciding again finds nothing to decide.
  const again = await call(world.admin, "POST", `/invoices/${ids.a}/keep-difference`, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(await count(sequelize, "invoiceKeptDifferences", "invoiceId = :id", { id: ids.a }), 1);
  const twice = await keep(ids.a, { expectedTotalCents: 110000, reason: "Again" });
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, "nothing_to_keep");

  const controls = await ledger.query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
  assert.deepEqual(controls.needsResync, []);
});

test("a further item brings the question back for that item only; adding it to what is owed leaves the kept $100 out", async () => {
  // Its earlier rows were received (set directly, as above; the test invoice has no received rows of its own).
  await sequelize.query("UPDATE invoiceTrackerInvoices SET inboundStatus = 'partial', reopenedAt = NOW() WHERE id = :id", { replacements: { id: ids.a } });
  const res = await itCall("POST", `/${ids.a}/items/retroactive`, { items: [{ sku: "TST-CEDAR-50", quantity: 1, unitPrice: 50 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.totalChangeAwaitingDecision, 50);
  const d = await detail(ids.a);
  assert.equal(d.needsResync, true);
  assert.equal(d.totalCents, 115000);

  const synced = await call(world.admin, "POST", `/invoices/${ids.a}/sync-total`, { requestId: rid("sync") });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  const after = await detail(ids.a);
  assert.equal(after.needsResync, false);
  assert.equal(after.scheduledCents, 105000);
  assert.equal(after.openCents, 5000);
  assert.equal(after.status, "partially_paid");
  const f = await fields(ids.a);
  assert.equal(f.paymentStatus, "partial");
  assert.equal(f.partialPaymentAmount, "1000.00");
  const itView = (await itCall("GET", `/${ids.a}`)).body;
  assert.equal(itView.remainingBalance, 50);
  assert.equal(itView.keptNotOwed, 100);
});

test("a kept difference can be undone with a reason: the question comes back, the decision stays in the history", async () => {
  const short = await call(world.admin, "POST", `/invoices/${ids.a}/kept-differences/${ids.keptA}/cancel`, { requestId: rid("undo"), reason: "x" });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  const denied = await call(clerk, "POST", `/invoices/${ids.a}/kept-differences/${ids.keptA}/cancel`, { requestId: rid("undo"), reason: "They billed it after all" });
  assert.equal(denied.status, 403);
  const wrongInvoice = await call(world.admin, "POST", `/invoices/${ids.b}/kept-differences/${ids.keptA}/cancel`, { requestId: rid("undo"), reason: "They billed it after all" });
  assert.equal(wrongInvoice.status, 404, JSON.stringify(wrongInvoice.body));

  const res = await call(world.admin, "POST", `/invoices/${ids.a}/kept-differences/${ids.keptA}/cancel`, { requestId: rid("undo"), reason: "They billed it after all" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = await detail(ids.a);
  assert.equal(d.needsResync, true);
  assert.equal(d.keptCents, 0);
  const k = d.keptDifferences.find((x) => x.id === ids.keptA);
  assert.equal(k.status, "cancelled");
  assert.equal(k.cancelReason, "They billed it after all");
  assert.ok(k.cancelledAt);
  assert.equal((await itCall("GET", `/${ids.a}`)).body.totalChangeAwaitingDecision, 100);

  const twice = await call(world.admin, "POST", `/invoices/${ids.a}/kept-differences/${ids.keptA}/cancel`, { requestId: rid("undo"), reason: "Again please" });
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, "not_active");

  // Now owed after all: the schedule follows the whole total.
  const synced = await call(world.admin, "POST", `/invoices/${ids.a}/sync-total`, { requestId: rid("sync") });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  const after = await detail(ids.a);
  assert.equal(after.scheduledCents, 115000);
  assert.equal(after.openCents, 15000);
});

test("afterwards the ledger's checks all pass, and every vendor statement ends at what is owed", async () => {
  const controls = await ledger.query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
  const stmt = (await call(world.admin, "GET", `/statements/vendors/${await vendorOf(ids.a)}`)).body;
  assert.equal(stmt.closingBalanceCents, 15000);
});
