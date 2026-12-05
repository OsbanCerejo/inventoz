"use strict";

// Decision R2-1 (B), FB-014: after the payment move, a payment brought over from the Invoice Tracker is cancelled in
// Purchasing (POST /api/purchasing/payments/:id/reverse), only by someone with the payments-reverse permission, with a
// reason. It stays in the history as reversed; the invoice's amount opens again and the Invoice Tracker's payment
// fields follow in the same save. The old payment row in the Invoice Tracker's own table is never touched.
// Invoices are entered through the real Invoice Tracker routes before the move, as employees do today.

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
const { todayNY } = require("../../../modules/purchasing/ledger/dates");
const { rid, one, count } = require("./support/fixtures");

let db;
let sequelize;
let it;
let api;
let world;
let clerk;
let invoiceId;
let checkId; // the $10 "check 1001" payment, as a ledger transaction
let firstId; // the $20 first payment typed with the invoice

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (who, method, path, body) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const fields = () =>
  one(
    sequelize,
    `SELECT paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            partialPaymentAmount FROM invoiceTrackerInvoices WHERE id = :id`,
    { id: invoiceId }
  );
const oldRows = () => sequelize.query("SELECT id, amount, deletedAt FROM invoiceTrackerPartialPayments WHERE invoiceId = :id ORDER BY id", { replacements: { id: invoiceId }, type: sequelize.QueryTypes.SELECT });
const txn = (id) => one(sequelize, "SELECT status, statusReason FROM vendorTransactions WHERE id = :id", { id });

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  clerk = await createUser(db, { role: "listing" });
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN ('payments.view', 'payments.record')",
    { replacements: { userId: clerk.user.id } }
  );
  PermissionService.clearUserCache(clerk.user.id);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'reports')");

  // Before the move, in the Invoice Tracker: $100, partly paid ($20 typed with the invoice), then $10 with a note.
  const created = await itCall(
    "POST",
    "",
    baseInvoice({ vendorName: "Cancel Test Supply", invoiceNumber: "CTS-3001", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 10 }], paymentStatus: "partial", paymentDueBy: "2026-12-20", partialPaymentAmount: 20 })
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  invoiceId = created.body.id;
  const paid = await itCall("POST", `/${invoiceId}/partial-payments`, { amount: 10, paymentDate: "2026-11-10", notes: "check 1001" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-CANCEL", reason: "cancel in Purchasing tests" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const inv = (await itCall("GET", `/${invoiceId}`)).body;
  checkId = inv.ledgerPayments.find((p) => p.note === "check 1001").transactionId;
  firstId = inv.ledgerPayments.find((p) => p.note !== "check 1001").transactionId;
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("after the move the old payments are legacy settlements, and the invoice shows them", async () => {
  assert.equal((await txn(checkId)).status, "posted");
  assert.deepEqual(await fields(), { paymentStatus: "partial", paymentDate: null, paymentDueBy: "2026-12-20", partialPaymentAmount: "30.00" });
});

test("someone without the payments-reverse permission can't cancel it; nothing changes", async () => {
  const before = { fields: await fields(), rows: await oldRows(), requests: await count(sequelize, "purchasingRequests") };
  const res = await call(clerk, "POST", `/payments/${checkId}/reverse`, { requestId: rid("clerk"), reason: "typed twice", mode: "reversed" });
  assert.equal(res.status, 403);
  assert.equal(res.body.permission, "payments.reverse");
  assert.deepEqual({ fields: await fields(), rows: await oldRows(), requests: await count(sequelize, "purchasingRequests") }, before);
  assert.equal((await txn(checkId)).status, "posted");
});

test("a reason is required (3 characters at least), and an old payment can only be 'reversed', not 'failed'", async () => {
  const short = await call(world.admin, "POST", `/payments/${checkId}/reverse`, { requestId: rid("short"), reason: "x", mode: "reversed" });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  const failed = await call(world.admin, "POST", `/payments/${checkId}/reverse`, { requestId: rid("failed"), reason: "bounced check", mode: "failed" });
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.code, "bad_mode");
  assert.equal((await txn(checkId)).status, "posted");
});

test("cancelled with a reason: it stays in the history as reversed, the amount opens again, the Invoice Tracker fields follow", async () => {
  const rowsBefore = await oldRows();
  const requestId = rid("cancel");
  const body = { requestId, reason: "Entered twice by mistake", mode: "reversed" };
  const res = await call(world.admin, "POST", `/payments/${checkId}/reverse`, body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await txn(checkId), { status: "reversed", statusReason: "Entered twice by mistake" });
  assert.deepEqual(await fields(), { paymentStatus: "partial", paymentDate: null, paymentDueBy: "2026-12-20", partialPaymentAmount: "20.00" });
  // The Invoice Tracker's own old rows are history and are never changed (the database guard would refuse it).
  assert.deepEqual(await oldRows(), rowsBefore);

  const inv = (await itCall("GET", `/${invoiceId}`)).body;
  assert.equal(inv.totalPaid, 20);
  assert.equal(inv.remainingBalance, 80);
  assert.equal(inv.partialPayments.length, 1, "only payments still on the invoice are in the old-shaped list");
  const removed = inv.ledgerPayments.find((p) => p.transactionId === checkId);
  assert.equal(removed.status, "reversed");
  assert.equal(removed.reversalReason, "Entered twice by mistake");
  assert.equal(removed.reversedOn, todayNY());
  assert.equal(removed.note, "check 1001");

  // The vendor statement shows the cancellation as its own line, and still ends at what is owed ($80).
  const vendorId = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId })).vendorId;
  const stmt = (await call(world.admin, "GET", `/statements/vendors/${vendorId}`)).body;
  const cancelLine = stmt.lines.find((l) => l.kind === "legacy_settlement_reversed");
  assert.ok(cancelLine, JSON.stringify(stmt.lines));
  assert.equal(cancelLine.transactionId, checkId);
  assert.equal(cancelLine.amountCents, 1000);
  assert.equal(cancelLine.date, todayNY());
  assert.equal(stmt.closingBalanceCents, 8000);

  // The same request again replays; a second cancel is refused.
  const again = await call(world.admin, "POST", `/payments/${checkId}/reverse`, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(await count(sequelize, "vendorApplications", "transactionId = :id AND status = 'reversed'", { id: checkId }), 1);
  const second = await call(world.admin, "POST", `/payments/${checkId}/reverse`, { requestId: rid("twice"), reason: "again", mode: "reversed" });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "not_posted");
});

test("with every payment cancelled the invoice is on credit again, due on its due date", async () => {
  const res = await call(world.admin, "POST", `/payments/${firstId}/reverse`, { requestId: rid("first"), reason: "Paid by the sister company", mode: "reversed" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(await fields(), { paymentStatus: "credit", paymentDate: null, paymentDueBy: "2026-12-20", partialPaymentAmount: null });
  const inv = (await itCall("GET", `/${invoiceId}`)).body;
  assert.equal(inv.totalPaid, 0);
  assert.equal(inv.remainingBalance, 100);
  assert.equal(inv.partialPayments.length, 0);
  assert.equal(inv.ledgerPayments.filter((p) => p.status === "reversed").length, 2);
});

test("afterwards the ledger's checks all pass, including the Invoice Tracker fields equal the ledger", async () => {
  const controls = await createLedger({ sequelize }).query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
});
