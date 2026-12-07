"use strict";

// Release 2, part 9: two shortcuts on Purchasing's own screens, after the payment move.
// - FB-012 "Mark paid": one payment, dated today, for everything open on an invoice. Refused while part of it is on
//   hold, and while its total changed and nobody has decided whether the difference is owed (decision R2-5).
// - FB-013 "Move to another invoice": what a payment has on one invoice moves to another invoice of the same vendor,
//   all of it or an amount, in one step. Nothing is deleted: the applications on the first invoice are undone with a
//   reason, latest-due lines first; the rest of a line only partly moved goes back on it; each new application
//   points to the one it replaces. An earlier Invoice Tracker payment (legacy settlement) isn't moved.
// Invoices are entered through the real Invoice Tracker routes, then the move runs; the shortcuts go through the real
// Purchasing routes. Every name is invented.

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
const { rid, one, count, rowsOf, addTermsAgreement, replaceItems, ledgerSnapshot } = require("./support/fixtures");

const VENDOR = "Move Test Supply";
const INSTALLMENTS = { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 2, intervalDays: 30, firstDueDays: 30 } };

let db;
let sequelize;
let it;
let api;
let world;
let clerk; // sees payments, records none
let recorder; // records payments, not an admin
let ledger;
const ids = {};
let p1; // a payment of $700 put on MV-7001 by mistake

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (who, method, path, body) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const detail = async (id) => {
  const res = await call(world.admin, "GET", `/invoices/${id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const markPaid = (id, body = {}, who = recorder) => call(who, "POST", `/invoices/${id}/mark-paid`, { requestId: rid("paid"), ...body });
const move = (txnId, body, who = recorder) => call(who, "POST", `/payments/${txnId}/move`, { requestId: rid("move"), ...body });
const fields = (id) =>
  one(
    sequelize,
    `SELECT paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, partialPaymentAmount FROM invoiceTrackerInvoices WHERE id = :id`,
    { id }
  );
const linesOf = (id) =>
  rowsOf(
    sequelize,
    "SELECT seq, amount, appliedAmount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' ORDER BY seq",
    { id }
  );
const appsOf = (txnId) =>
  rowsOf(
    sequelize,
    `SELECT a.id, i.invoiceNumber AS inv, o.seq, a.amount, a.status, a.replacesId, a.reversalReason
       FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId JOIN invoiceObligations o ON o.id = a.obligationId
      WHERE a.transactionId = :txnId ORDER BY a.id`,
    { txnId }
  );
const jsonOf = (v) => (typeof v === "string" ? JSON.parse(v) : v);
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
  ledger = createLedger({ sequelize });
  clerk = await createUser(db, { role: "listing" });
  recorder = await createUser(db, { role: "listing" });
  await grant(clerk, ["payments.view"]);
  await grant(recorder, ["payments.view", "payments.record"]);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'reports')");

  // The vendor pays in two installments, 30 and 60 days after the invoice date (Purchasing terms).
  ids.a1 = await create({ invoiceNumber: "MV-7001", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 100 }] }); // $1,000
  const { vendorId } = await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.a1 });
  ids.vendor = vendorId;
  await addTermsAgreement(sequelize, vendorId, INSTALLMENTS);
  ids.a2 = await create({ invoiceNumber: "MV-7002", items: [{ sku: "TST-ROSE-100", quantity: 6, unitPrice: 100 }] }); // $600
  // $400, $100 paid when entered, due date typed (one line). The vendor's terms give other dates, so someone chooses
  // before the move (decision R2-4); here, the date typed.
  ids.a3 = await create({
    invoiceNumber: "MV-7003",
    items: [{ sku: "TST-CEDAR-50", quantity: 4, unitPrice: 100 }],
    paymentStatus: "partial",
    paymentDueBy: "2026-12-20",
    partialPaymentAmount: 100,
  });
  await ledger.captureTerms({ requestId: rid("keep-typed"), invoiceId: ids.a3, dueDateChoice: "typed" }, world.admin.user);
  ids.a4 = await create({ invoiceNumber: "MV-7004", items: [{ sku: "TST-CEDAR-50", quantity: 6, unitPrice: 100 }] }); // $600
  const other = await itCall("POST", "", baseInvoice({ vendorName: "Other Supply Co", invoiceNumber: "OS-8001", orderDate: "2026-11-02", items: [{ sku: "TST-ROSE-100", quantity: 3, unitPrice: 100 }] }));
  assert.equal(other.status, 201, JSON.stringify(other.body));
  ids.b1 = other.body.id;
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("before the move both shortcuts are refused: payments are still recorded in the Invoice Tracker", async () => {
  const res = await markPaid(ids.a3);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "not_moved_to_purchasing");
  assert.equal(await count(sequelize, "vendorTransactions"), 0);
});

test("the move runs; the vendor's invoices follow its installment terms, MV-7003 keeps the typed due date chosen for it", async () => {
  const result = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-9", reason: "mark paid and move tests" });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.deepEqual(
    (await linesOf(ids.a1)).map((l) => [l.seq, l.amount, l.dueDate]),
    [
      [1, "500.00", "2026-12-02"],
      [2, "500.00", "2027-01-01"],
    ]
  );
  assert.deepEqual(
    (await linesOf(ids.a3)).map((l) => [l.amount, l.appliedAmount, l.dueDate]),
    [["400.00", "100.00", "2026-12-20"]]
  );
});

test("Mark paid: one payment for everything open, dated today; the Invoice Tracker shows paid; a retry pays nothing more", async () => {
  const denied = await markPaid(ids.a3, {}, clerk);
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.permission, "payments.record");

  const key = rid("paid");
  const res = await markPaid(ids.a3, { requestId: key, reference: "Check 5521", method: "check" });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const t = res.body.transaction;
  assert.equal(t.type, "payment");
  assert.equal(t.amountCents, 30000);
  assert.equal(t.date, todayNY());
  assert.equal(t.reference, "Check 5521");
  assert.equal(t.method, "check");
  assert.equal(t.reason, "Marked paid in Purchasing");
  assert.equal(t.unappliedCents, 0);
  assert.deepEqual(
    res.body.applications.map((a) => [a.invoiceId, a.amountCents]),
    [[ids.a3, 30000]]
  );

  const d = await detail(ids.a3);
  assert.equal(d.status, "paid");
  assert.equal(d.openCents, 0);
  assert.equal(d.appliedCents, 40000);
  assert.deepEqual(await fields(ids.a3), { paymentStatus: "paid", paymentDate: todayNY(), partialPaymentAmount: null });
  const recorded = await one(sequelize, "SELECT afterJson, userId FROM purchasingEvents WHERE action = 'payment.recorded' AND requestId = :key", { key });
  assert.equal(jsonOf(recorded.afterJson).markedPaid, true);
  assert.equal(recorded.userId, recorder.user.id);

  const replay = await markPaid(ids.a3, { requestId: key, reference: "Check 5521", method: "check" });
  assert.equal(replay.status, 201, JSON.stringify(replay.body));
  assert.equal(replay.body.transaction.id, t.id);
  const again = await markPaid(ids.a3);
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, "nothing_open");
  assert.equal(await count(sequelize, "vendorTransactions", "type = 'payment'"), 1);
});

test("Mark paid is refused while part of the invoice is on hold, and while a changed total waits for a decision", async () => {
  const hold = await ledger.placeHold({ requestId: rid("hold"), invoiceId: ids.a4, amountCents: 5000, reason: "damaged", notes: "Two bottles broken" }, world.admin.user);
  const held = await markPaid(ids.a4);
  assert.equal(held.status, 409, JSON.stringify(held.body));
  assert.equal(held.body.code, "on_hold");
  assert.match(held.body.error, /\$50\.00 of this invoice is on hold/);
  await ledger.releaseHold({ requestId: rid("rel"), holdId: hold.hold.id, reason: "Vendor replaced them" }, world.admin.user);

  // An item added in the Invoice Tracker that the schedule doesn't have yet (+$20).
  await replaceItems(sequelize, ids.a4, [
    { sku: "TST-CEDAR-50", unitPriceCents: 10000, quantity: 6 },
    { sku: "TST-ROSE-100", unitPriceCents: 2000, quantity: 1 },
  ]);
  const undecided = await markPaid(ids.a4);
  assert.equal(undecided.status, 409, JSON.stringify(undecided.body));
  assert.equal(undecided.body.code, "total_changed_undecided");
  assert.equal(await count(sequelize, "vendorTransactions", "type = 'payment'"), 1);

  const kept = await call(recorder, "POST", `/invoices/${ids.a4}/keep-difference`, { requestId: rid("keep"), expectedTotalCents: 62000, reason: "Sample bottle, not billed" });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  const paid = await markPaid(ids.a4);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  assert.equal(paid.body.transaction.amountCents, 60000);
  const d = await detail(ids.a4);
  assert.equal(d.status, "paid");
  assert.equal(d.needsResync, false);
});

test("Move part of a payment: latest-due line first, the rest stays on its line, each new application points to the one it replaces", async () => {
  const pay = await call(recorder, "POST", "/payments", { requestId: rid("pay"), vendorId: ids.vendor, amountCents: 70000, method: "wire", reference: "WIRE-1188", allocations: [{ invoiceId: ids.a1, amountCents: 70000 }] });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  p1 = pay.body.transaction.id;
  const before = await appsOf(p1);
  assert.deepEqual(
    before.map((a) => [a.inv, a.seq, a.amount]),
    [
      ["MV-7001", 1, "500.00"],
      ["MV-7001", 2, "200.00"],
    ]
  );

  const key = rid("move");
  const res = await move(p1, { requestId: key, fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 30000, reason: "Meant for MV-7002" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.moved, { fromInvoiceId: ids.a1, fromInvoiceNumber: "MV-7001", toInvoiceId: ids.a2, toInvoiceNumber: "MV-7002", amountCents: 30000, date: todayNY() });
  assert.equal(res.body.transaction.unappliedCents, 0);

  const apps = await appsOf(p1);
  const [line1, line2] = before;
  assert.deepEqual(
    apps.map((a) => [a.inv, a.seq, a.amount, a.status, a.replacesId]),
    [
      ["MV-7001", 1, "500.00", "reversed", null],
      ["MV-7001", 2, "200.00", "reversed", null],
      ["MV-7001", 1, "400.00", "active", line1.id], // the rest of line 1 back on it
      ["MV-7002", 1, "200.00", "active", line2.id], // what came off line 2
      ["MV-7002", 1, "100.00", "active", line1.id], // what came off line 1
    ]
  );
  assert.equal(apps[0].reversalReason, "Moved to invoice MV-7002: Meant for MV-7002");
  assert.deepEqual(
    (await linesOf(ids.a1)).map((l) => [l.seq, l.appliedAmount]),
    [
      [1, "400.00"],
      [2, "0.00"],
    ]
  );
  assert.deepEqual(
    (await linesOf(ids.a2)).map((l) => [l.seq, l.appliedAmount]),
    [
      [1, "300.00"],
      [2, "0.00"],
    ]
  );
  assert.equal((await fields(ids.a1)).paymentStatus, "partial");
  assert.equal((await fields(ids.a1)).partialPaymentAmount, "400.00");
  assert.equal((await fields(ids.a2)).partialPaymentAmount, "300.00");

  const event = await one(sequelize, "SELECT entityId, invoiceId, reason, afterJson, userId FROM purchasingEvents WHERE action = 'application.moved' AND requestId = :key", { key });
  assert.equal(event.entityId, String(p1));
  assert.equal(event.invoiceId, ids.a1);
  assert.equal(event.reason, "Meant for MV-7002");
  assert.equal(jsonOf(event.afterJson).amountCents, 30000);
  assert.equal(event.userId, recorder.user.id);

  // The same request again replays without moving anything.
  const replay = await move(p1, { requestId: key, fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 30000, reason: "Meant for MV-7002" });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal((await appsOf(p1)).length, 5);
});

test("both screens show where it went and where it came from", async () => {
  const pay = await call(world.admin, "GET", `/payments/${p1}`);
  const moved = pay.body.applications.filter((a) => a.movedTo);
  assert.deepEqual(
    moved.map((a) => [a.status, a.movedTo.invoiceNumber]),
    [
      ["reversed", "MV-7002"],
      ["reversed", "MV-7002"],
    ]
  );
  assert.deepEqual(
    pay.body.applications.filter((a) => a.movedFrom).map((a) => [a.invoiceNumber, a.movedFrom.invoiceNumber]),
    [
      ["MV-7002", "MV-7001"],
      ["MV-7002", "MV-7001"],
    ]
  );
  // The rest put back on MV-7001 is neither moved to nor from anywhere.
  const back = pay.body.applications.find((a) => a.status === "active" && a.invoiceNumber === "MV-7001");
  assert.equal(back.movedTo, undefined);
  assert.equal(back.movedFrom, undefined);

  const a2 = await detail(ids.a2);
  assert.deepEqual(
    a2.applications.map((a) => [a.amountCents, a.movedFrom && a.movedFrom.invoiceNumber]),
    [
      [20000, "MV-7001"],
      [10000, "MV-7001"],
    ]
  );
  // The Invoice Tracker's payment log of MV-7001 shows the moved part as removed, with the reason.
  const itView = await itCall("GET", `/${ids.a1}`);
  const removed = itView.body.ledgerPayments.filter((p) => p.status === "reversed");
  assert.equal(removed.length, 2);
  assert.ok(removed.every((p) => p.reversalReason === "Moved to invoice MV-7002: Meant for MV-7002"));
  assert.equal(itView.body.totalPaid, 400);

  const controls = await ledger.query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
});

test("refused, with nothing changed: other vendor, same invoice, more than it has there, more than the other invoice has open, no reason, not applied there, an old Invoice Tracker payment, backdated", async () => {
  const snapshot = await ledgerSnapshot(sequelize);
  const cases = [
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.b1, reason: "wrong vendor" }, 409, "cross_vendor"],
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.a1, reason: "same" }, 400, "same_invoice"],
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 40001, reason: "too much" }, 409, "exceeds_applied"],
    // All $400 left on MV-7001 to MV-7002, which has only $300 open.
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.a2, reason: "all of it" }, 409, "exceeds_open"],
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 100 }, 400, "reason_required"],
    [{ fromInvoiceId: ids.a3, toInvoiceId: ids.a2, reason: "not there" }, 409, "not_applied"],
    [{ fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 100, reason: "last week", date: "2026-11-30" }, 403, "backdating_requires_owner"],
  ];
  for (const [body, status, code] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const res = await move(p1, body);
    assert.equal(res.status, status, `${code}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code, JSON.stringify(res.body));
  }
  const tooMuch = await move(p1, { fromInvoiceId: ids.a1, toInvoiceId: ids.a2, reason: "all of it" });
  assert.equal(tooMuch.body.error, "Invoice MV-7002 has only $300.00 open; $400.00 was entered.");

  const legacy = await one(sequelize, "SELECT transactionId FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId WHERE a.invoiceId = :id AND t.type = 'legacy_settlement'", { id: ids.a3 });
  const old = await move(legacy.transactionId, { fromInvoiceId: ids.a3, toInvoiceId: ids.a2, reason: "wrong invoice in the tracker" });
  assert.equal(old.status, 409, JSON.stringify(old.body));
  assert.equal(old.body.code, "legacy_settlement_fixed");
  const denied = await move(p1, { fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 100, reason: "clerk" }, clerk);
  assert.equal(denied.status, 403);
  const noKey = await call(recorder, "POST", `/payments/${p1}/move`, { fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 100, reason: "no key" });
  assert.equal(noKey.status, 400, JSON.stringify(noKey.body));
  // Refused requests are recorded as failed attempts only; the ledger itself is untouched.
  const after = JSON.parse(await ledgerSnapshot(sequelize));
  const was = JSON.parse(snapshot);
  ["invoiceTerms", "invoiceObligations", "vendorTransactions", "vendorApplications", "paymentHolds", "purchasingEvents", "legacy"].forEach((t) => assert.deepEqual(after[t], was[t], t));
});

test("all or nothing: a failure part-way through a move leaves everything as it was", async () => {
  const snapshot = await ledgerSnapshot(sequelize);
  const failing = createLedger({ sequelize, faults: { "moveToInvoice.afterApply": async () => { throw new Error("injected"); } } });
  await assert.rejects(
    failing.moveToInvoice({ requestId: rid("move"), transactionId: p1, fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 10000, reason: "fault test" }, world.admin.user),
    /injected/
  );
  const after = JSON.parse(await ledgerSnapshot(sequelize));
  const was = JSON.parse(snapshot);
  ["invoiceTerms", "invoiceObligations", "vendorTransactions", "vendorApplications", "paymentHolds", "purchasingEvents", "legacy"].forEach((t) => assert.deepEqual(after[t], was[t], t));
});

test("an admin may date a move earlier (not before the payment was applied); moving everything left takes no amount", async () => {
  const early = await move(p1, { fromInvoiceId: ids.a1, toInvoiceId: ids.a2, amountCents: 100, reason: "before it was paid", date: "2026-11-30" }, world.admin);
  assert.equal(early.status, 400, JSON.stringify(early.body));
  assert.equal(early.body.code, "bad_date");

  // A new $500 invoice of the same vendor takes everything still on MV-7001 (no amount given = all of it).
  ids.a5 = await create({ invoiceNumber: "MV-7005", items: [{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 100 }] });
  const all = await move(p1, { fromInvoiceId: ids.a1, toInvoiceId: ids.a5, reason: "All of it belonged to MV-7005" }, world.admin);
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.moved.amountCents, 40000);
  assert.equal((await detail(ids.a1)).appliedCents, 0);
  assert.equal((await detail(ids.a5)).appliedCents, 40000);
  assert.equal((await fields(ids.a1)).paymentStatus, "credit");
  const controls = await ledger.query.controls({});
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
});
