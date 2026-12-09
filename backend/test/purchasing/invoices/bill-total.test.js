"use strict";

// Release 5.2: the bill's total on every new invoice (decisions TT-1 to TT-8, owner, Dec 9 2026,
// docs/purchasing/build/RELEASE-5.2.md). Through the real routes:
// - TT-3: an invoice added in Purchasing needs the bill's total; TT-1: that total is what is owed (schedule, payments,
//   Overview), whatever the items add up to, so a prepaid invoice with items still to add is paid in full.
// - TT-2: while the shipment isn't received and checked, a difference is only "items still to add"; once it is, the
//   alert opens (Overview count, the list's "Totals to check"); nothing is refused over it (TT-1).
// - TT-5, TT-6: "Checked, with a reason" closes it, for those amounts only; a later change opens it again.
// - TT-8: the total changes with a reason, never below what is paid, and can't be removed; every change is kept.
// - Invoices without a typed total (the Invoice Tracker's) work exactly as before; the Invoice Tracker never removes one.
// Every name and amount is invented.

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
const { createInvoiceEntryOpening } = require("../../../modules/purchasing/invoices/public");
const { rid, count } = require("../ledger/support/fixtures");

let db;
let sequelize;
let it;
let api;
let world;
let clerk; // payments view only
let vendorId;
let inv; // the prepaid invoice
let paymentId;

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (method, path, body, who = world.admin) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const get = async (path) => {
  const res = await call("GET", path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
};
/** An edit of the invoice through Purchasing's form: sends only `change`, with the save stamp it loaded. */
const edit = async (id, change) => {
  const entry = await get(`/invoices/${id}/entry`);
  return call("PUT", `/invoices/${id}`, { ...change, expectedUpdatedAt: entry.updatedAt });
};
const totals = async (id) => (await get(`/invoices/${id}`)).billTotal;
const toCheck = async () => (await get("/dashboard")).totalsToCheck;
const listedToCheck = async () => (await get("/invoices?totals=to_check")).items.map((i) => i.invoiceId);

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
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` = 'payments.view'",
    { replacements: { userId: clerk.user.id } }
  );
  PermissionService.clearUserCache(clerk.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted'");
  const first = await itCall("POST", "", baseInvoice({ vendorName: "Bill Total Supply", items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 10 }] }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  vendorId = first.body.vendorId;
  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R52-MOVE", reason: "payment move for the bill total tests" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opened = await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R52-OPEN", reason: "invoice entry for the bill total tests" });
  assert.equal(opened.applied, true, JSON.stringify(opened));
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("TT-3, TT-1: a new invoice needs the bill's total; it is what is owed, so a prepaid invoice with items to add is paid in full", async () => {
  const form = {
    vendorId,
    invoiceNumber: "BT-1001",
    orderDate: "2026-12-09",
    shippingCents: 0,
    miscellaneousCents: 0,
    lines: [{ sku: "TST-ROSE-100", quantity: 3, unitPriceCents: 20000 }], // $600 of a $1,000 bill
  };
  const missing = await call("POST", "/invoices", form);
  assert.equal(missing.status, 400, JSON.stringify(missing.body));
  assert.equal(missing.body.code, "bill_total_required");
  assert.equal((await call("POST", "/invoices", { ...form, billTotalCents: -5 })).body.code, "bad_amount");

  const made = await call("POST", "/invoices", { ...form, billTotalCents: 100000 });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  inv = made.body.invoice;
  assert.equal(inv.billTotalCents, 100000);
  assert.equal(inv.totalCents, 60000); // what the items add up to

  const detail = await get(`/invoices/${inv.id}`);
  assert.equal(detail.totalCents, 100000);
  assert.equal(detail.scheduledCents, 100000);
  assert.equal(detail.openCents, 100000);
  assert.equal(detail.needsResync, false);
  assert.deepEqual(
    { state: detail.billTotal.state, bill: detail.billTotal.billCents, items: detail.billTotal.itemsCents, diff: detail.billTotal.differenceCents },
    { state: "items_to_add", bill: 100000, items: 60000, diff: -40000 }
  );
  assert.deepEqual(detail.billTotal.history.map((h) => [h.kind, h.fromCents, h.toCents]), [["set", null, 100000]]);

  // Prepaid: the whole $1,000 goes on it.
  const paid = await call("POST", "/payments", { requestId: rid("bt-pay"), vendorId, amountCents: 100000, method: "check", allocations: [{ invoiceId: inv.id, amountCents: 100000 }] });
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  paymentId = paid.body.transaction.id;
  const after = await get(`/invoices/${inv.id}`);
  assert.equal(after.openCents, 0);
  assert.equal(after.status, "paid");
  // The Invoice Tracker refuses more on it, with the bill as the total.
  const more = await itCall("POST", `/${inv.id}/partial-payments`, { amount: 5, paymentDate: "2026-12-09" });
  assert.equal(more.status, 400, JSON.stringify(more.body));
  assert.equal(await toCheck(), 0);
  assert.deepEqual(await listedToCheck(), []);
});

test("TT-2: items added later; no alert until received and checked, then the alert, and nothing is refused over it", async () => {
  // Two more lines and shipping: $600 + $380 + $10 = $990, still short of the bill, not received: no alert.
  let res = await edit(inv.id, {
    lines: [
      { sku: "TST-ROSE-100", quantity: 3, unitPriceCents: 20000 },
      { sku: "TST-CEDAR-50", quantity: 2, unitPriceCents: 19000 },
    ],
    shippingCents: 1000,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  let t = await totals(inv.id);
  assert.deepEqual([t.state, t.itemsCents, t.differenceCents], ["items_to_add", 99000, -1000]);
  const d = await get(`/invoices/${inv.id}`);
  assert.equal(d.totalCents, 100000); // still the bill
  assert.equal(d.needsResync, false); // items don't change what is owed (R2-5 can't arise)
  assert.equal(await toCheck(), 0);

  // Received, item check still "working on it": no alert yet.
  res = await edit(inv.id, { shipmentStatus: "received", receivedDate: "2026-12-15", itemCheckStatus: "working_on_it" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await totals(inv.id)).state, "items_to_add");

  // Checked: the alert opens. The save went through (nothing is refused over a difference).
  res = await edit(inv.id, { itemCheckStatus: "verified" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  t = await totals(inv.id);
  assert.deepEqual([t.state, t.received, t.differenceCents, t.checked], ["to_check", true, -1000, null]);
  assert.equal(await toCheck(), 1);
  assert.deepEqual(await listedToCheck(), [inv.id]);
  const row = (await get("/invoices?pageSize=200")).items.find((i) => i.invoiceId === inv.id);
  assert.equal(row.totalsToCheck, true);
  assert.equal(row.totalCents, 100000);
});

test("TT-5, TT-6: Checked with a reason closes the alert for those amounts; a later change opens it again", async () => {
  const short = await call("POST", `/invoices/${inv.id}/total-check`, { reason: "ok", billCents: 100000, itemsCents: 99000 });
  assert.equal(short.status, 400);
  assert.equal(short.body.code, "reason_required");
  const stale = await call("POST", `/invoices/${inv.id}/total-check`, { reason: "vendor will credit $10", billCents: 100000, itemsCents: 98000 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "totals_changed");
  const asClerk = await call("POST", `/invoices/${inv.id}/total-check`, { reason: "vendor will credit $10", billCents: 100000, itemsCents: 99000 }, clerk);
  assert.equal(asClerk.status, 403, JSON.stringify(asClerk.body));

  const ok = await call("POST", `/invoices/${inv.id}/total-check`, { reason: "$10 item short-shipped, vendor will credit", billCents: 100000, itemsCents: 99000 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.billTotal.state, "checked");
  assert.equal(ok.body.billTotal.checked.reason, "$10 item short-shipped, vendor will credit");
  assert.ok(ok.body.billTotal.checked.byName);
  assert.equal(await toCheck(), 0);
  assert.deepEqual(await listedToCheck(), []);
  const again = await call("POST", `/invoices/${inv.id}/total-check`, { reason: "checking twice", billCents: 100000, itemsCents: 99000 });
  assert.equal(again.body.code, "nothing_to_check");
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'invoice.totals_checked' AND invoiceId = :id", { id: inv.id }), 1);

  // Shipping corrected to $15: a new difference, a new alert.
  let res = await edit(inv.id, { shippingCents: 1500 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([(await totals(inv.id)).state, (await totals(inv.id)).differenceCents], ["to_check", -500]);
  assert.equal(await toCheck(), 1);
  // Back to the checked amounts: checked again.
  res = await edit(inv.id, { shippingCents: 1000 });
  assert.equal((await totals(inv.id)).state, "checked");
  // Other charges make them match: nothing to check, ever.
  res = await edit(inv.id, { miscellaneousCents: 1000 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await totals(inv.id)).state, "matches");
  assert.equal(await toCheck(), 0);
});

test("TT-8: the bill's total changes with a reason, never below what is paid, and is never removed; every change is kept", async () => {
  const noReason = await edit(inv.id, { billTotalCents: 105000 });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "bill_total_reason_required");
  const raised = await edit(inv.id, { billTotalCents: 105000, billTotalReason: "Corrected bill: freight added" });
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  let d = await get(`/invoices/${inv.id}`);
  assert.deepEqual([d.totalCents, d.scheduledCents, d.openCents], [105000, 105000, 5000]);
  assert.equal(d.billTotal.state, "to_check"); // $1,000.00 of items against a $1,050.00 bill, received and checked

  const below = await edit(inv.id, { billTotalCents: 90000, billTotalReason: "Vendor discount" });
  assert.equal(below.status, 409, JSON.stringify(below.body));
  assert.equal(below.body.code, "below_paid");
  const removed = await edit(inv.id, { billTotalCents: null });
  assert.equal(removed.status, 400);
  assert.equal(removed.body.code, "bill_total_required");
  const same = await edit(inv.id, { billTotalCents: 105000 }); // unchanged: no reason needed
  assert.equal(same.status, 200, JSON.stringify(same.body));

  d = await get(`/invoices/${inv.id}`);
  assert.equal(d.totalCents, 105000);
  assert.deepEqual(
    d.billTotal.history.map((h) => (h.kind === "set" ? [h.kind, h.fromCents, h.toCents, h.reason] : [h.kind, h.billCents, h.itemsCents, h.reason])),
    [
      ["set", 100000, 105000, "Corrected bill: freight added"],
      ["checked", 100000, 99000, "$10 item short-shipped, vendor will credit"],
      ["set", null, 100000, null],
    ]
  );
  // The payment is untouched.
  const [[txn]] = await sequelize.query("SELECT amount, status FROM vendorTransactions WHERE id = :id", { replacements: { id: paymentId } });
  assert.deepEqual([Number(txn.amount), txn.status], [1000, "posted"]);
});

test("invoices without a typed total work as before; the Invoice Tracker never removes one", async () => {
  const tracker = await itCall("POST", "", baseInvoice({ vendorName: "Bill Total Supply", invoiceNumber: "IT-77", items: [{ sku: "TST-ROSE-100", quantity: 2, unitPrice: 30 }] }));
  assert.equal(tracker.status, 201, JSON.stringify(tracker.body));
  const d = await get(`/invoices/${tracker.body.id}`);
  assert.equal(d.billTotal.state, "none");
  assert.equal(d.billTotal.billCents, null);
  assert.equal(d.totalCents, d.billTotal.itemsCents);

  // The Invoice Tracker edits the Purchasing invoice (notes): the bill stays its total.
  const saved = await itCall("PUT", `/${inv.id}`, {
    ...baseInvoice({
      vendorId,
      vendorName: "Bill Total Supply",
      invoiceNumber: "BT-1001",
      orderDate: "2026-12-09",
      notes: "edited in the Invoice Tracker",
      shippingAmount: 10,
      miscellaneousAmount: 10,
      items: [
        { sku: "TST-ROSE-100", quantity: 3, unitPrice: 200 },
        { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 190 },
      ],
    }),
    shipmentStatus: "received",
    receivedDate: "2026-12-15",
    itemCheckStatus: "verified",
  });
  assert.ok(saved.status < 300, JSON.stringify(saved.body));
  const after = await get(`/invoices/${inv.id}`);
  assert.equal(after.totalCents, 105000);
  assert.equal(after.billTotal.billCents, 105000);
});

test("migration 120's down step refuses once a total was typed", async () => {
  const migration = require("../../../migrations/20261209_purchasing_120_bill_total");
  await assert.rejects(migration.down(sequelize.getQueryInterface()), /Bill totals were typed or checked/);
  assert.equal(await count(sequelize, "invoiceBillTotals"), 1);
});

test("a payment reminder email says the bill's total, not the item sum; without ledger facts it says what it always did", async () => {
  const { buildReminderEmailContent } = require("../../../Services/InvoiceTrackerPaymentReminderService");
  const { invoiceTrackerPayments } = require("../../../modules/purchasing");
  const facts = await invoiceTrackerPayments.forInvoice(inv.id);
  assert.equal(facts.totalCents, 105000);
  const invoice = { vendorName: "Bill Total Supply", invoiceNumber: "BT-1001", paymentStatus: "partially_paid", totalAmount: 1000, items: [] };
  assert.match(buildReminderEmailContent(invoice, "Payment due", 0, "manual", facts).text, /^Total Amount: \$1050\.00$/m);
  assert.match(buildReminderEmailContent(invoice, "Payment due", 0, "manual", null).text, /^Total Amount: \$1000\.00$/m);
});
