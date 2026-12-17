"use strict";

// Dec 16 (docs/purchasing/build/SHIPPING-PAYMENTS.md): paying for the shipping of an invoice, through the real routes.
// - "Add shipping": a driver or a shipping company gets a small bill of its own, paid already or to pay later; what is
//   owed to the goods vendor never changes. One bill can cover several invoices, in parts that add up to it.
// - "Remove" cancels the payment made for it and archives the bill; refused while that payment also pays something else.
// - "Pay shipping": a payment for the shipping on the vendor's own bill; it stays on this invoice and the invoice shows
//   its goods and shipping apart. Moving it to another invoice leaves no mark behind.
// - A shipper's bill is never in Receiving nor in the Goods filters, and can't be edited on its own.
// The Shipping section (Dec 17):
// - the shippers' invoices are a list of their own, left out of the vendors' invoices, the Overview's totals and the old
//   Invoice Tracker; the integrity checks still cover them;
// - linking one to the invoices it shipped is optional, can be changed later, and never changes what is owed;
// - the number is the shipper's own, or made when there is none.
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
const { todayNY, addDays } = require("../../../modules/purchasing/ledger/dates");
const { splitOf } = require("../../../modules/purchasing/shared/shipping");
const { rid, count } = require("../ledger/support/fixtures");

const TODAY = todayNY();
let db;
let sequelize;
let it;
let api;
let world;
let editor; // may edit invoices, but not record payments nor add vendors
let goodsVendor;
const inv = {}; // the goods invoices by name

const call = (method, path, body, who = world.admin) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const get = async (path) => {
  const res = await call("GET", path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
};
const made = async (res, status = 201) => {
  const r = await res;
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const refused = async (res, status, code) => {
  const r = await res;
  assert.deepEqual([r.status, r.body.code], [status, code], JSON.stringify(r.body));
  return r.body;
};
const goods = async (name, totalCents, extra = {}) => {
  const body = await made(
    call("POST", "/invoices", { vendorId: goodsVendor, invoiceNumber: name, orderDate: TODAY, shippingCents: 0, miscellaneousCents: 0, billTotalCents: totalCents, lines: [], ...extra })
  );
  inv[name] = body.invoice.id;
  return body.invoice.id;
};
const addShipping = (body, who) => call("POST", "/shipping", { requestId: rid("ship"), ...body }, who);
const shippingOf = async (id) => (await get(`/invoices/${id}`)).shipping;
const integrity = async () => {
  const { checks } = await get("/reports/controls");
  assert.ok(checks.length > 5);
  assert.deepEqual(checks.filter((c) => !c.ok), [], "every integrity check passes");
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  editor = await createUser(db, { role: "listing" });
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN ('payments.view', 'invoices.view', 'invoices.edit')",
    { replacements: { userId: editor.user.id } }
  );
  PermissionService.clearUserCache(editor.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted'");
  const first = await it.request("POST", "/invoice-tracker", { token: world.admin.token, body: baseInvoice({ vendorName: "Harbor Perfume Supply", items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 10 }] }) });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  goodsVendor = first.body.vendorId;
  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-SHIP-MOVE", reason: "payment move for the shipping tests" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-SHIP-OPEN", reason: "invoice entry for the shipping tests" })).applied, true);
  await goods("HP-1", 100000);
  await goods("HP-2", 50000);
  await goods("HP-3", 200000, { shippingCents: 15000 });
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("splitOf: goods first, shipping when marked or once the goods are paid; the parts always add up", () => {
  const f = (appliedCents, markedCents, totalCents = 10000, shippingCents = 1500) => splitOf({ totalCents, shippingCents, appliedCents, markedCents });
  const parts = (s) => [s.goodsPaidCents, s.goodsOpenCents, s.shippingPaidCents, s.shippingOpenCents];
  assert.deepEqual(parts(f(0, 0)), [0, 8500, 0, 1500]);
  assert.deepEqual(parts(f(5000, 0)), [5000, 3500, 0, 1500]); // an ordinary payment pays the goods
  assert.deepEqual(parts(f(6500, 1500)), [5000, 3500, 1500, 0]); // "Pay shipping" and a part of the goods
  assert.deepEqual(parts(f(9000, 0)), [8500, 0, 500, 1000]); // past the goods, the rest reaches the shipping
  assert.deepEqual(parts(f(10000, 0)), [8500, 0, 1500, 0]); // paid in full
  assert.deepEqual(parts(f(10000, 1500)), [8500, 0, 1500, 0]);
  assert.deepEqual(parts(f(1500, 1500, 10000, 1000)), [500, 8500, 1000, 0]); // the shipping was lowered after it was paid
  assert.equal(f(0, 0, 10000, 0), null); // no shipping
  assert.equal(f(0, 0, 1000, 1500), null); // the bill's total is less than the shipping
});

test("a driver paid by Zelle: a new shipper, a bill of its own, paid in one save; the goods vendor is untouched", async () => {
  const before = await get(`/balances/vendors/${goodsVendor}`);
  const body = { newVendorName: "Miguel Deliveries", amountCents: 12500, shares: [{ invoiceId: inv["HP-1"], amountCents: 12500 }], paid: { date: TODAY, method: "zelle" }, note: "Two pallets" };
  const requestId = rid("ship-zelle");
  const out = await made(addShipping({ requestId, ...body }));
  assert.equal(out.billNumber, "SHIP-HP-1");
  assert.equal(out.newVendor, true);
  assert.match(out.paymentNumber, /^PAY-/);

  // Sent twice (a double click, a lost answer): the same result, nothing made again.
  const again = await call("POST", "/shipping", { requestId, ...body });
  assert.equal(again.body.billId, out.billId);
  assert.equal(again.body.replayed, true);

  const s = await shippingOf(inv["HP-1"]);
  assert.equal(s.onBill, null);
  assert.equal(s.others.length, 1);
  const [o] = s.others;
  assert.deepEqual(
    [o.vendorName, o.shareCents, o.sharePaidCents, o.openCents, o.status, o.note, o.otherInvoices],
    ["Miguel Deliveries", 12500, 12500, 0, "paid", "Two pallets", []]
  );
  assert.deepEqual(o.payments.map((p) => [p.number, p.method, p.date, p.amountCents]), [[out.paymentNumber, "zelle", TODAY, 12500]]);

  // The shipper's bill: what it is for, nothing open; the new vendor is a service provider.
  const bill = await get(`/invoices/${out.billId}`);
  assert.equal(bill.totalCents, 12500);
  assert.equal(bill.openCents, 0);
  assert.deepEqual(bill.shipping.forInvoices.map((f) => [f.invoiceNumber, f.vendorName, f.amountCents]), [["HP-1", "Harbor Perfume Supply", 12500]]);
  const [[vendor]] = await sequelize.query("SELECT categoryCode FROM invoiceTrackerVendors WHERE id = :id", { replacements: { id: out.vendorId } });
  assert.equal(vendor.categoryCode, "service_provider");

  // Nothing about the goods changed.
  const after = await get(`/balances/vendors/${goodsVendor}`);
  assert.equal(after.openCents, before.openCents);
  assert.equal((await get(`/invoices/${inv["HP-1"]}`)).openCents, 100000);
  await integrity();
});

test("paid later: owed to the shipper, due on the day typed; without a day it is due today; the same name is the same shipper", async () => {
  const day = addDays(TODAY, 6);
  const later = await made(addShipping({ newVendorName: "  miguel   deliveries ", amountCents: 8000, shares: [{ invoiceId: inv["HP-1"], amountCents: 8000 }], dueDate: day }));
  assert.equal(later.newVendor, false);
  assert.equal(later.billNumber, "SHIP-HP-1-2");
  assert.equal(later.paymentId, null);
  const o = (await shippingOf(inv["HP-1"])).others.find((x) => x.billId === later.billId);
  assert.deepEqual([o.status, o.openCents, o.dueDate, o.sharePaidCents, o.payments], ["unpaid", 8000, day, 0, []]);
  const noDay = await made(addShipping({ vendorId: later.vendorId, amountCents: 4000, shares: [{ invoiceId: inv["HP-2"], amountCents: 4000 }] }));
  const due = (await shippingOf(inv["HP-2"])).others[0];
  assert.equal(due.dueDate, TODAY);

  // Paid afterwards like any invoice.
  await made(call("POST", "/payments", { requestId: rid("ship-pay"), vendorId: later.vendorId, amountCents: 4000, method: "cash", allocations: [{ invoiceId: noDay.billId, amountCents: 4000 }] }));
  assert.equal((await shippingOf(inv["HP-2"])).others[0].status, "paid");
  const shippers = (await get("/shipping/shippers")).items;
  assert.deepEqual(shippers.map((x) => [x.name, x.lastMethod]), [["Miguel Deliveries", "cash"]]);
  await integrity();
});

test("a shipper with terms of its own: without a typed day its terms give the due date", async () => {
  const created = await made(call("POST", "/vendors", { requestId: rid("ship-fedex"), name: "Parcel Freight Co" }));
  const vendorId = created.vendor.id;
  await made(
    call("POST", `/vendors/${vendorId}/agreements`, { kind: "terms", effectiveFrom: addDays(TODAY, -30), termsJson: { schemaVersion: 1, type: "net", basis: "invoice_date", netDays: 15 } })
  );
  const out = await made(addShipping({ vendorId, amountCents: 9900, shares: [{ invoiceId: inv["HP-2"], amountCents: 9900 }] }));
  const o = (await shippingOf(inv["HP-2"])).others.find((x) => x.billId === out.billId);
  assert.equal(o.dueDate, addDays(TODAY, 15));
});

test("one trip for two invoices: $63 and $62 of $125, each invoice shows its part and the other one", async () => {
  const shares = [
    { invoiceId: inv["HP-1"], amountCents: 6300 },
    { invoiceId: inv["HP-2"], amountCents: 6200 },
  ];
  const out = await made(addShipping({ newVendorName: "Corner Van Service", amountCents: 12500, shares, paid: { date: TODAY, method: "cash" } }));
  const a = (await shippingOf(inv["HP-1"])).others.find((x) => x.billId === out.billId);
  const b = (await shippingOf(inv["HP-2"])).others.find((x) => x.billId === out.billId);
  assert.deepEqual([a.shareCents, a.sharePaidCents, a.totalCents, a.otherInvoices.map((x) => [x.invoiceNumber, x.amountCents])], [6300, 6300, 12500, [["HP-2", 6200]]]);
  assert.deepEqual([b.shareCents, b.sharePaidCents, b.otherInvoices.map((x) => x.invoiceNumber)], [6200, 6200, ["HP-1"]]);
  const row = (await get("/invoices?shipping=only&q=SHIP-HP-1")).items.find((i) => i.invoiceId === out.billId);
  assert.deepEqual(row.shippingFor.map((f) => f.invoiceNumber), ["HP-1", "HP-2"]);
  assert.deepEqual([row.lastPayment.method, row.lastPayment.date], ["cash", TODAY]);
  assert.equal((await get("/invoices?q=HP-3")).items[0].shippingFor, null);
});

test("what is refused", async () => {
  const one = [{ invoiceId: inv["HP-1"], amountCents: 5000 }];
  await refused(addShipping({ amountCents: 5000, shares: one }), 400, "shipper_required");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 0, shares: one }), 400, "bad_amount");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: "HP-1" }), 400, "bad_shares");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: [{ invoiceId: inv["HP-1"], amountCents: 0 }] }), 400, "bad_share");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: one, invoiceNumber: "9".repeat(256) }), 400, "too_long");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 6000, shares: one }), 400, "shares_total");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: [{ ...one[0], amountCents: 2500 }, { ...one[0], amountCents: 2500 }] }), 400, "share_twice");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: one, paid: { date: addDays(TODAY, 1), method: "cash" } }), 400, "future_date");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: one, paid: { date: TODAY, method: "barter" } }), 400, "bad_method");
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: [{ invoiceId: 999999, amountCents: 5000 }] }), 400, "invoice_not_found");
  const billId = (await shippingOf(inv["HP-1"])).others[0].billId;
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: [{ invoiceId: billId, amountCents: 5000 }] }), 409, "shipping_bill");
  // A name close to one on file asks first.
  const similar = await refused(addShipping({ newVendorName: "Miguel Deliveries LLC", amountCents: 5000, shares: one }), 409, "possible_duplicate");
  assert.equal(similar.possibleDuplicates[0].name, "Miguel Deliveries");
  // Nothing of it was saved: no vendor, no bill.
  assert.equal(await count(sequelize, "invoiceTrackerVendors", "name IN ('New Van', 'Miguel Deliveries LLC')"), 0);

  // Someone who may edit invoices but not record payments or add vendors: only "Pay later", with a shipper on file.
  await refused(addShipping({ newVendorName: "New Van", amountCents: 5000, shares: one }, editor), 403, "forbidden");
  const vendorId = (await get("/shipping/shippers")).items[0].id;
  await refused(addShipping({ vendorId, amountCents: 5000, shares: one, paid: { date: TODAY, method: "cash" } }, editor), 403, "forbidden");
  const ok = await made(addShipping({ vendorId, amountCents: 5000, shares: one }, editor));
  await made(call("POST", `/shipping/${ok.billId}/remove`, { requestId: rid("ship-rm"), reason: "entered twice" }, editor), 200);
});

test("a shipper's bill is never in Receiving or the Goods filters, can't be edited, and can be left out of the list", async () => {
  const waiting = (await get("/receiving/invoices?status=waiting&pageSize=200")).items.map((i) => i.invoiceNumber);
  assert.ok(waiting.includes("HP-1"));
  assert.deepEqual(waiting.filter((n) => n.startsWith("SHIP-")), []);
  const notReceived = (await get("/invoices?goods=not_received&pageSize=200")).items.map((i) => i.invoiceNumber);
  assert.ok(notReceived.includes("HP-1"));
  assert.deepEqual(notReceived.filter((n) => n.startsWith("SHIP-")), []);
  assert.deepEqual((await get("/invoices?q=HP-1&shipping=exclude")).items.map((i) => i.invoiceNumber), ["HP-1"]);
  await refused(call("GET", "/invoices?shipping=some"), 400, "bad_filter");
  await refused(call("GET", "/invoices?linked=no"), 400, "bad_filter");
  const billId = (await shippingOf(inv["HP-1"])).others[0].billId;
  const entry = await get(`/invoices/${billId}/entry`);
  await refused(call("PUT", `/invoices/${billId}`, { notes: "other", expectedUpdatedAt: entry.updatedAt }), 409, "shipping_bill");
});

test("Remove: its payment is cancelled and the bill is archived; refused while that payment pays something else too", async () => {
  const out = await made(addShipping({ newVendorName: "Night Express", amountCents: 7000, shares: [{ invoiceId: inv["HP-2"], amountCents: 7000 }], paid: { date: TODAY, method: "cash" } }));
  await refused(call("POST", `/shipping/${out.billId}/remove`, { requestId: rid("ship-rm") }), 400, "reason_required");
  await refused(call("POST", `/shipping/${out.billId}/remove`, { requestId: rid("ship-rm"), reason: "wrong one" }, editor), 403, "forbidden");
  await refused(call("POST", `/shipping/${inv["HP-1"]}/remove`, { requestId: rid("ship-rm"), reason: "not a shipping bill" }), 404, "shipping_not_found");
  const removed = await made(call("POST", `/shipping/${out.billId}/remove`, { requestId: rid("ship-rm"), reason: "wrong amount" }), 200);
  assert.deepEqual(removed.cancelledPayments, [out.paymentNumber]);
  assert.equal((await shippingOf(inv["HP-2"])).others.some((o) => o.billId === out.billId), false);
  const payment = await get(`/payments/${out.paymentId}`);
  assert.equal((payment.transaction || payment).status, "reversed");
  const [[bill]] = await sequelize.query("SELECT isArchived FROM invoiceTrackerInvoices WHERE id = :id", { replacements: { id: out.billId } });
  assert.equal(Number(bill.isArchived), 1);
  await refused(call("POST", `/shipping/${out.billId}/remove`, { requestId: rid("ship-rm"), reason: "again" }), 409, "already_removed");

  // One payment for two trips of the same driver: neither can be removed until it is undone there.
  const a = await made(addShipping({ vendorId: out.vendorId, amountCents: 3000, shares: [{ invoiceId: inv["HP-1"], amountCents: 3000 }] }));
  const b = await made(addShipping({ vendorId: out.vendorId, amountCents: 2000, shares: [{ invoiceId: inv["HP-2"], amountCents: 2000 }] }));
  await made(
    call("POST", "/payments", { requestId: rid("ship-two"), vendorId: out.vendorId, amountCents: 5000, method: "zelle", allocations: [{ invoiceId: a.billId, amountCents: 3000 }, { invoiceId: b.billId, amountCents: 2000 }] })
  );
  await refused(call("POST", `/shipping/${a.billId}/remove`, { requestId: rid("ship-rm"), reason: "wrong trip" }), 409, "payment_shared");
  await integrity();
});

test("Pay shipping: pays the shipping on the vendor's own bill, not the goods; never more than it", async () => {
  const id = inv["HP-3"]; // $2,000.00, of which $150.00 shipping
  const start = (await shippingOf(id)).onBill;
  assert.deepEqual([start.goodsCents, start.goodsOpenCents, start.shippingCents, start.shippingOpenCents, start.payments], [185000, 185000, 15000, 15000, []]);
  const pay = (body, who) => call("POST", `/invoices/${id}/pay-shipping`, { requestId: rid("payship"), method: "zelle", ...body }, who);
  await refused(pay({ amountCents: 15001 }), 409, "exceeds_shipping");
  await refused(pay({ amountCents: 15000, date: addDays(TODAY, 1) }), 400, "future_date");
  await refused(pay({ amountCents: 15000 }, editor), 403, "forbidden");
  await refused(call("POST", `/invoices/${inv["HP-1"]}/pay-shipping`, { requestId: rid("payship"), amountCents: 100 }), 409, "no_shipping");

  const part = await made(pay({ amountCents: 5000 }));
  assert.equal(part.transaction.reason, "Shipping on invoice HP-3");
  const full = await made(pay({ amountCents: 10000, method: "cash" }));
  const s = (await shippingOf(id)).onBill;
  assert.deepEqual([s.goodsPaidCents, s.goodsOpenCents, s.shippingPaidCents, s.shippingOpenCents], [0, 185000, 15000, 0]);
  assert.deepEqual(s.payments.map((p) => [p.number, p.method, p.amountCents]), [[part.transaction.number, "zelle", 5000], [full.transaction.number, "cash", 10000]]);
  await refused(pay({ amountCents: 100 }), 409, "shipping_paid");
  const detail = await get(`/invoices/${id}`);
  assert.equal(detail.openCents, 185000);
  assert.deepEqual(detail.applications.filter((a) => a.shipping).length, 2);

  // An ordinary payment pays the goods.
  await made(call("POST", "/payments", { requestId: rid("goods"), vendorId: goodsVendor, amountCents: 85000, method: "check", allocations: [{ invoiceId: id, amountCents: 85000 }] }));
  const g = (await shippingOf(id)).onBill;
  assert.deepEqual([g.goodsPaidCents, g.goodsOpenCents, g.shippingOpenCents], [85000, 100000, 0]);

  // Cancelling a shipping payment opens the shipping again.
  await made(call("POST", `/payments/${full.transaction.id}/reverse`, { requestId: rid("undo"), mode: "reversed", reason: "wrong method" }), 200);
  assert.equal((await shippingOf(id)).onBill.shippingOpenCents, 10000);
  await integrity();
});

test("a shipping payment moved to another invoice: what stays still pays the shipping, what moved pays the other invoice", async () => {
  const id = inv["HP-3"];
  const part = (await shippingOf(id)).onBill.payments[0];
  await made(
    call("POST", `/payments/${part.transactionId}/move`, { requestId: rid("move"), fromInvoiceId: id, toInvoiceId: inv["HP-2"], amountCents: 2000, reason: "half was for the other one" }),
    200
  );
  const s = (await shippingOf(id)).onBill;
  assert.deepEqual([s.payments.map((p) => p.amountCents), s.shippingPaidCents, s.goodsPaidCents], [[3000], 3000, 85000]);
  const other = await get(`/invoices/${inv["HP-2"]}`);
  assert.equal(other.appliedCents, 2000);
  assert.equal(other.applications.some((a) => a.shipping), false);
  await integrity();
});

test("a vendor whose credit limit decides what is due: Pay shipping stays on its invoice, not on the oldest one", async () => {
  const first = await goods("HP-OLD", 500000, { orderDate: addDays(TODAY, -20) });
  await made(
    call("POST", `/vendors/${goodsVendor}/agreements`, {
      kind: "credit_facility",
      effectiveFrom: addDays(TODAY, -60),
      creditLimitCents: 500000,
      exposureBasis: "gross",
    })
  );
  const sw = await call("PUT", "/settings/credit-limit-rule", { on: true, reason: "shipping test" });
  assert.ok(sw.status < 300, JSON.stringify(sw.body));
  const id = await goods("HP-NEW", 100000, { shippingCents: 4000 });
  await made(call("POST", `/invoices/${id}/pay-shipping`, { requestId: rid("payship"), amountCents: 4000, method: "cash" }));
  assert.equal((await shippingOf(id)).onBill.shippingOpenCents, 0);
  assert.equal((await get(`/invoices/${first}`)).appliedCents, 0);
  await integrity();
});

// ---------- the Shipping section (Dec 17) ----------

const setLinks = (billId, body, who) => call("PUT", `/shipping/${billId}/links`, { requestId: rid("ship-link"), ...body }, who);
const onlyShipping = (query = "") => get(`/invoices?shipping=only&pageSize=200${query}`);
const linksOf = async (billId) => (await get(`/invoices/${billId}`)).shipping.forInvoices.map((f) => [f.invoiceNumber, f.amountCents]);

test("a shipping invoice of its own: their number, linked to nothing, then found in Shipping and nowhere else", async () => {
  await goods("HP-4", 30000);
  const out = await made(addShipping({ newVendorName: "Northgate Freight", invoiceNumber: " NG-501 ", amountCents: 12500, dueDate: addDays(TODAY, 3) }));
  assert.equal(out.billNumber, "NG-501");
  const bill = await get(`/invoices/${out.billId}`);
  assert.deepEqual(bill.shipping.forInvoices, []);
  assert.deepEqual([bill.openCents, bill.invoiceNumber], [12500, "NG-501"]);
  // The same number again for this shipper is refused, like any invoice.
  await refused(addShipping({ vendorId: out.vendorId, invoiceNumber: "ng-501", amountCents: 9000 }), 409, "duplicate_invoice");
  // Without a number and without an invoice, one is made from the day.
  const a = await made(addShipping({ vendorId: out.vendorId, amountCents: 1000 }));
  const b = await made(addShipping({ vendorId: out.vendorId, amountCents: 1100, shares: [], paid: { date: TODAY, method: "cash" } }));
  assert.deepEqual([a.billNumber, b.billNumber], [`SHIP-${TODAY}`, `SHIP-${TODAY}-2`]);

  const { items } = await onlyShipping();
  const row = items.find((i) => i.invoiceId === out.billId);
  assert.deepEqual([row.shippingFor, row.lastPayment, row.vendorName], [[], null, "Northgate Freight"]);
  assert.ok(items.every((i) => i.shippingFor !== null), "only shipping invoices");
  const vendors = (await get("/invoices?shipping=exclude&pageSize=200")).items;
  assert.ok(vendors.some((i) => i.invoiceNumber === "HP-4"));
  assert.equal(vendors.some((i) => i.shippingFor !== null), false, "no shipping invoice");
  const unlinked = (await onlyShipping("&linked=no")).items.map((i) => i.invoiceNumber);
  assert.deepEqual(unlinked.sort(), ["NG-501", `SHIP-${TODAY}`, `SHIP-${TODAY}-2`].sort());
  await made(call("POST", `/shipping/${a.billId}/remove`, { requestId: rid("ship-rm"), reason: "not needed" }), 200);
  await made(call("POST", `/shipping/${b.billId}/remove`, { requestId: rid("ship-rm"), reason: "not needed" }), 200);
  // Removed ones are listed in Shipping, and not among the archived invoices.
  assert.ok((await onlyShipping("&archived=only")).items.some((i) => i.invoiceId === a.billId));
  assert.equal((await get("/invoices/archived")).items.some((i) => i.id === a.billId), false);
  await integrity();
});

test("linking later: one invoice, then two, then none; what is owed stays the same and the invoices' history says it", async () => {
  const bill = (await onlyShipping("&q=NG-501")).items[0];
  const id = bill.invoiceId;
  const one = [{ invoiceId: inv["HP-4"], amountCents: 12500 }];
  await made(setLinks(id, { shares: one, was: [] }), 200);
  assert.deepEqual(await linksOf(id), [["HP-4", 12500]]);
  assert.deepEqual((await shippingOf(inv["HP-4"])).others.map((o) => [o.billNumber, o.shareCents, o.openCents]), [["NG-501", 12500, 12500]]);
  // Found by the number of an invoice it shipped, in Shipping only.
  assert.deepEqual((await onlyShipping("&q=HP-4")).items.map((i) => i.invoiceNumber), ["NG-501"]);
  assert.deepEqual((await get("/invoices?q=HP-4")).items.map((i) => i.invoiceNumber), ["HP-4"]);

  const two = [
    { invoiceId: inv["HP-4"], amountCents: 6300 },
    { invoiceId: inv["HP-2"], amountCents: 6200 },
  ];
  await made(setLinks(id, { shares: two, was: one }, editor), 200);
  assert.deepEqual(await linksOf(id), [["HP-4", 6300], ["HP-2", 6200]]);
  // Someone who still sees the old links doesn't overwrite them.
  await refused(setLinks(id, { shares: [], was: one }), 409, "links_changed");
  await made(setLinks(id, { shares: [], was: two }), 200);
  assert.deepEqual(await linksOf(id), []);
  assert.deepEqual((await shippingOf(inv["HP-4"])).others, []);
  assert.equal((await get(`/invoices/${id}`)).openCents, 12500);
  const [events] = await sequelize.query("SELECT action FROM purchasingEvents WHERE invoiceId = :id AND action LIKE 'invoice.shipping%' ORDER BY id", { replacements: { id: inv["HP-4"] } });
  assert.deepEqual(events.map((e) => e.action), ["invoice.shipping_added", "invoice.shipping_changed", "invoice.shipping_unlinked"]);

  // What is refused.
  await refused(setLinks(id, {}), 400, "bad_shares");
  await refused(setLinks(id, { shares: [{ ...one[0], amountCents: 12000 }] }), 400, "shares_total");
  await refused(setLinks(id, { shares: [{ invoiceId: id, amountCents: 12500 }] }), 409, "shipping_bill");
  await refused(setLinks(inv["HP-4"], { shares: one }), 404, "shipping_not_found");
  const removed = (await onlyShipping("&archived=only")).items[0];
  await refused(setLinks(removed.invoiceId, { shares: [] }), 409, "already_removed");
  await integrity();
});

test("the Overview: its totals are the vendors' invoices, and what is owed to shippers is on its own", async () => {
  const sumOpen = async (which) => (await get(`/invoices?shipping=${which}&pageSize=200`)).items.reduce((s, i) => s + (i.openCents || 0), 0);
  const d = await get("/dashboard");
  assert.equal(d.outstandingCents, await sumOpen("exclude"));
  assert.equal(d.shipping.openCents, await sumOpen("only"));
  assert.ok(d.shipping.openCents > 0);
  assert.ok(d.shipping.dueNowCents <= d.shipping.openCents);
  assert.deepEqual(d.vendors.map((v) => v.vendorName), ["Harbor Perfume Supply"], "nobody who only ships");
  assert.equal(d.vendors[0].outstandingCents, d.outstandingCents);
  assert.equal(Object.values(d.buckets).reduce((s, c) => s + c, 0), d.outstandingCents);
  // Paid: what went to the vendor, not to the shippers.
  const [[paid]] = await sequelize.query(
    "SELECT COALESCE(SUM(t.amount), 0) AS s FROM vendorTransactions t WHERE t.type = 'payment' AND t.status = 'posted' AND t.vendorId = :id",
    { replacements: { id: goodsVendor } }
  );
  assert.equal(d.paidCents, Math.round(Number(paid.s) * 100));
  // A shipper's own page points to Shipping.
  const shipper = (await onlyShipping("&q=NG-501")).items[0];
  assert.equal((await get(`/balances/vendors/${shipper.vendorId}`)).shipsOnly, true);
  assert.equal((await get(`/balances/vendors/${goodsVendor}`)).shipsOnly, false);
});

test("a vendor that also ships: its shipping is apart on the Overview, and its credit limit still covers both", async () => {
  const before = await get("/dashboard");
  const own = () => get("/dashboard").then((d) => ({ d, v: d.vendors.find((x) => x.vendorId === goodsVendor) }));
  const out = await made(addShipping({ vendorId: goodsVendor, amountCents: 4500 }));
  const { d, v } = await own();
  assert.equal(d.outstandingCents, before.outstandingCents);
  assert.equal(d.shipping.openCents, before.shipping.openCents + 4500);
  assert.equal(v.outstandingCents, before.vendors[0].outstandingCents);
  assert.equal(v.exposureCents, before.vendors[0].exposureCents + 4500);
  // Pinned: this vendor's credit-limit rule (the test above) would put the money on its oldest invoice.
  const pin = { thisInvoiceOnly: true, pinReason: "the trip and the rest of HP-4" };
  const p = await made(call("POST", "/payments", { requestId: rid("ship-mix"), vendorId: goodsVendor, amountCents: 5000, method: "ach", ...pin, allocations: [{ invoiceId: out.billId, amountCents: 4500 }, { invoiceId: inv["HP-4"], amountCents: 500 }] }));
  assert.ok(p.transaction.id);
  const after = await own();
  assert.equal(after.d.paidCents, before.paidCents + 500, "only the part on the vendor's invoice");
  assert.equal(after.d.paidCount, before.paidCount + 1);
  assert.equal(after.d.shipping.openCents, before.shipping.openCents);
  await integrity();
});

test("the old Invoice Tracker's list leaves the shipping invoices out", async () => {
  const listed = async (query) => {
    const res = await it.request("GET", `/invoice-tracker?${query}`, { token: world.admin.token });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
    const rows = Array.isArray(res.body) ? res.body : res.body.invoices || res.body.items || res.body.rows;
    return rows.map((r) => r.invoiceNumber);
  };
  const numbers = await listed("limit=500");
  assert.ok(numbers.includes("HP-4"), numbers.join(", "));
  assert.deepEqual(numbers.filter((n) => /^(SHIP-|NG-)/.test(n)), []);
  assert.deepEqual((await listed("archived=only&limit=500")).filter((n) => /^(SHIP-|NG-)/.test(n)), []);
});
