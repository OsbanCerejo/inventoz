"use strict";

// The Invoice Tracker after the payment move (Release 2, parts 3–4). The real routes/InvoiceTracker.js, on a test
// database where the move has run: every payment button saves through Purchasing's ledger, the payment fields are
// the ledger's, the trash icon is refused with the link to Purchasing (decision R2-1 B), and the schedule follows
// the invoice's total, vendor and received date. Before the move nothing changes (invoices.test.js and the other
// Invoice Tracker tests, unchanged).
//
// Dates: payments are dated in the past (November 2026), since a payment can't be dated after today.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../support/db");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");
const { createPaymentMove, createLedger } = require("../../modules/purchasing/ledger/public");
const { todayNY } = require("../../modules/purchasing/ledger/dates");
const { addTermsAgreement, rowsOf, one, count } = require("../purchasing/ledger/support/fixtures");

let db;
let sequelize;
let app;
let world;
let ledger;
const ids = {};

const post = (path, body) => app.request("POST", `/invoice-tracker${path}`, { token: world.admin.token, body });
const put = (path, body) => app.request("PUT", `/invoice-tracker${path}`, { token: world.admin.token, body });
const del = (path, body) => app.request("DELETE", `/invoice-tracker${path}`, { token: world.admin.token, body });
const get = (path) => app.request("GET", `/invoice-tracker${path}`, { token: world.admin.token });

const hundred = [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 10 }]; // $100
const create = async (overrides) => {
  const res = await post("", baseInvoice({ vendorName: "After Move Supply", items: hundred, ...overrides }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};
const fields = (id) =>
  one(
    sequelize,
    `SELECT paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            partialPaymentAmount FROM invoiceTrackerInvoices WHERE id = :id`,
    { id }
  );
const ledgerPaymentsOf = (id) =>
  rowsOf(
    sequelize,
    `SELECT t.id, t.type, t.amount, DATE_FORMAT(t.transactionDate, '%Y-%m-%d') AS date, t.reference, t.status
       FROM vendorTransactions t JOIN vendorApplications a ON a.transactionId = t.id
      WHERE a.invoiceId = :id ORDER BY t.id`,
    { id }
  );
/** Everything a refused request must leave unchanged. */
const snapshot = async (id) => ({
  fields: await fields(id),
  items: await rowsOf(sequelize, "SELECT sku, quantity, unitPrice FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id ORDER BY sku", { id }),
  obligations: await rowsOf(sequelize, "SELECT id, amount, status, vendorId FROM invoiceObligations WHERE invoiceId = :id ORDER BY id", { id }),
  applications: await count(sequelize, "vendorApplications", "invoiceId = :id", { id }),
  requests: await count(sequelize, "purchasingRequests"),
});

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  ledger = createLedger({ sequelize });

  // Before the move, through the routes: a partly paid invoice whose payment row has a note.
  const partial = await create({ invoiceNumber: "AM-OLD-PARTIAL", paymentStatus: "credit", paymentDueBy: "2026-12-20" });
  ids.oldPartial = partial.id;
  const paid = await post(`/${partial.id}/partial-payments`, { amount: 30, paymentDate: "2026-11-10", notes: "check 1001" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
});

after(async () => {
  await app.close();
  await sequelize.close();
});

test("before the move: the Mark paid route is refused and the invoice response is unchanged", async () => {
  const res = await post(`/${ids.oldPartial}/mark-paid`, { paymentDate: "2026-11-20" });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "payments_not_moved");
  const inv = (await get(`/${ids.oldPartial}`)).body;
  assert.equal(inv.paymentsInPurchasing, undefined);
  assert.equal(inv.ledgerPayments, undefined);
  assert.equal(inv.partialPayments.length, 1);
  const mode = await get("/payment-mode");
  assert.equal(mode.status, 200);
  assert.deepEqual(mode.body, { paymentsInPurchasing: false, entryInPurchasing: false });

  // Only the move makes the Invoice Tracker a ledger client: payments owned by Purchasing through a setting alone
  // (as some Purchasing tests do) leave it as today, the same signal the projection and the field guard use.
  await sequelize.query("UPDATE purchasingAuthority SET owner = 'service' WHERE writeType = 'payments.record'");
  try {
    assert.deepEqual((await get("/payment-mode")).body, { paymentsInPurchasing: false, entryInPurchasing: false });
    assert.equal((await get(`/${ids.oldPartial}`)).body.paymentsInPurchasing, undefined);
  } finally {
    await sequelize.query("UPDATE purchasingAuthority SET owner = 'legacy_route' WHERE writeType = 'payments.record'");
  }
});

test("the move runs (the Invoice Tracker's payment record becomes the ledger's)", async () => {
  const move = createPaymentMove({ sequelize });
  const result = await move.apply({ approvalRef: "TEST-R2-IT", reason: "after-move route tests" });
  assert.equal(result.applied, true, JSON.stringify(result));
  // The screen asks this when it opens, to show the payment fields the right way for a new invoice.
  assert.deepEqual((await get("/payment-mode")).body, { paymentsInPurchasing: true, entryInPurchasing: false });
});

test("an old payment shows from the ledger, with its note and author from the old payment log", async () => {
  const inv = (await get(`/${ids.oldPartial}`)).body;
  assert.equal(inv.paymentsInPurchasing, true);
  assert.equal(inv.paymentFieldsEditable, false);
  assert.equal(inv.purchasingInvoiceUrl, `/purchasing/invoices/${ids.oldPartial}`);
  assert.equal(inv.paymentStatus, "partial");
  assert.equal(inv.totalPaid, 30);
  assert.equal(inv.remainingBalance, 70);
  assert.equal(inv.partialPayments.length, 1);
  const p = inv.partialPayments[0];
  assert.equal(p.amount, 30);
  assert.equal(p.paymentDate, "2026-11-10");
  assert.equal(p.notes, "check 1001");
  assert.equal(p.creatorDisplay, world.admin.user.name);
  assert.match(p.purchasingUrl, /^\/purchasing\/payments\/\d+$/);
  assert.equal(inv.ledgerPayments[0].type, "legacy_settlement");
  assert.equal(inv.ledgerPayments[0].fromInvoiceTracker, true);
});

test("create: unpaid and credit invoices get their schedule; paid and partly paid ones their payment, in the same save", async () => {
  const unpaid = await create({ invoiceNumber: "AM-UNPAID" });
  assert.equal(unpaid.paymentStatus, "unpaid");
  assert.equal(await count(sequelize, "invoiceTerms", "invoiceId = :id", { id: unpaid.id }), 1);
  assert.deepEqual(unpaid.partialPayments, []);

  const credit = await create({ invoiceNumber: "AM-CREDIT", paymentStatus: "credit", paymentDueBy: "2026-12-28" });
  assert.equal(credit.paymentStatus, "credit");
  assert.equal(credit.paymentDueBy, "2026-12-28");
  ids.credit = credit.id;

  const paid = await create({ invoiceNumber: "AM-PAID", paymentStatus: "paid", paymentDate: "2026-11-25" });
  assert.equal(paid.paymentStatus, "paid");
  assert.equal(paid.paymentDate, "2026-11-25");
  assert.equal(paid.totalPaid, 100);
  assert.equal(paid.remainingBalance, 0);
  const paidRows = await ledgerPaymentsOf(paid.id);
  assert.deepEqual(
    paidRows.map((r) => [r.type, Number(r.amount), r.date, r.reference]),
    [["payment", 100, "2026-11-25", "Invoice Tracker"]]
  );
  // Nothing goes to the old payment log any more.
  assert.equal(await count(sequelize, "invoiceTrackerPartialPayments", "invoiceId = :id", { id: paid.id }), 0);

  const part = await create({ invoiceNumber: "AM-PART", paymentStatus: "partial", partialPaymentAmount: 40, paymentDueBy: "2026-12-20", paymentDate: "2026-11-28" });
  assert.equal(part.paymentStatus, "partial");
  assert.equal(part.paymentDueBy, "2026-12-20");
  assert.equal(Number(part.partialPaymentAmount), 40);
  assert.deepEqual((await ledgerPaymentsOf(part.id)).map((r) => [Number(r.amount), r.date]), [[40, "2026-11-28"]]);

  // Without a date for the first payment it is dated today (before the move it took the due date).
  const partToday = await create({ invoiceNumber: "AM-PART-TODAY", paymentStatus: "partial", partialPaymentAmount: 10, paymentDueBy: "2026-12-30" });
  assert.deepEqual((await ledgerPaymentsOf(partToday.id)).map((r) => r.date), [todayNY()]);
});

test("create: a payment dated after today is refused and nothing is saved", async () => {
  const before = await count(sequelize, "invoiceTrackerInvoices");
  const requests = await count(sequelize, "purchasingRequests");
  const res = await post("", baseInvoice({ vendorName: "After Move Supply", invoiceNumber: "AM-FUTURE", items: hundred, paymentStatus: "paid", paymentDate: "2030-01-01" }));
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "future_date");
  assert.equal(await count(sequelize, "invoiceTrackerInvoices"), before);
  assert.equal(await count(sequelize, "purchasingRequests"), requests);
});

test("Add Payment: a ledger payment for the invoice; a retry with the same request id pays once", async () => {
  const id = ids.credit;
  const body = { amount: 25, paymentDate: "2026-11-29", notes: "wire 77", requestId: "it-test-pay-0001" };
  const first = await post(`/${id}/partial-payments`, body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.paymentStatus, "partial");
  assert.equal(Number(first.body.partialPaymentAmount), 25);
  assert.equal(first.body.paymentDueBy, "2026-12-28");
  assert.equal(first.body.totalPaid, 25);
  assert.equal(first.body.remainingBalance, 75);
  assert.equal(first.body.partialPayments[0].notes, "wire 77");

  const retry = await post(`/${id}/partial-payments`, body);
  assert.equal(retry.status, 200);
  assert.equal((await ledgerPaymentsOf(id)).length, 1, "the retry paid nothing more");

  const reused = await post(`/${id}/partial-payments`, { ...body, amount: 26 });
  assert.equal(reused.status, 409);
  assert.equal(reused.body.code, "request_id_reused");

  const before = await snapshot(id);
  const over = await post(`/${id}/partial-payments`, { amount: 80, paymentDate: "2026-11-29" });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /Payment would exceed invoice total\. Paid so far: \$25\.00, invoice total: \$100\.00/);
  const future = await post(`/${id}/partial-payments`, { amount: 5, paymentDate: "2030-01-01" });
  assert.equal(future.status, 400);
  const badId = await post(`/${id}/partial-payments`, { amount: 5, paymentDate: "2026-11-29", requestId: "short" });
  assert.equal(badId.status, 400);
  assert.deepEqual(await snapshot(id), before, "refusals leave nothing behind");
  assert.equal(await count(sequelize, "invoiceTrackerPartialPayments", "invoiceId = :id", { id }), 0);

  // The audit trail: the projected fields, under the request id.
  const ev = await one(
    sequelize,
    "SELECT requestId FROM purchasingEvents WHERE action = 'invoice.payment_fields_projected' AND invoiceId = :id ORDER BY id DESC LIMIT 1",
    { id }
  );
  assert.equal(ev.requestId, "it-test-pay-0001");
});

test("Mark paid: pays what is open, once; afterwards nothing more can be paid", async () => {
  const id = ids.credit;
  const body = { paymentDate: "2026-11-30", requestId: "it-test-paid-0001" };
  const res = await post(`/${id}/mark-paid`, body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.paymentStatus, "paid");
  assert.equal(res.body.paymentDate, "2026-11-30");
  assert.equal(res.body.totalPaid, 100);
  assert.deepEqual((await ledgerPaymentsOf(id)).map((r) => Number(r.amount)), [25, 75]);

  const retry = await post(`/${id}/mark-paid`, body);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal((await ledgerPaymentsOf(id)).length, 2, "the retry paid nothing more");

  const again = await post(`/${id}/mark-paid`, { paymentDate: "2026-11-30" });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "nothing_open");
  const more = await post(`/${id}/partial-payments`, { amount: 1, paymentDate: "2026-11-30" });
  assert.equal(more.status, 400);
  assert.equal(more.body.error, "Cannot add payments to an already paid invoice");
});

test("the trash icon (R2-1 B): removing a payment is refused with the link to Purchasing; nothing changes", async () => {
  const inv = (await get(`/${ids.oldPartial}`)).body;
  const before = await snapshot(ids.oldPartial);
  const res = await del(`/${ids.oldPartial}/partial-payments/${inv.partialPayments[0].id}`);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "cancel_in_purchasing");
  assert.equal(res.body.details.purchasingInvoiceUrl, `/purchasing/invoices/${ids.oldPartial}`);
  assert.deepEqual(await snapshot(ids.oldPartial), before);
});

test("edit: payment fields left out or unchanged are ignored, changed ones refused; the schedule follows the total", async () => {
  const inv = await create({ invoiceNumber: "AM-EDIT", paymentStatus: "credit", paymentDueBy: "2026-12-24" });
  const form = (overrides) => baseInvoice({ vendorName: "After Move Supply", invoiceNumber: "AM-EDIT", items: hundred, ...overrides });

  // Same payment fields, a bigger total: saved; still credit, due the same day, now for $150.
  const bigger = await put(`/${inv.id}`, form({ items: [{ sku: "TST-ROSE-100", quantity: 15, unitPrice: 10 }], paymentStatus: "credit", paymentDueBy: "2026-12-24" }));
  assert.equal(bigger.status, 200, JSON.stringify(bigger.body));
  assert.equal(bigger.body.paymentStatus, "credit");
  assert.equal(bigger.body.paymentDueBy, "2026-12-24");
  assert.equal(bigger.body.remainingBalance, 150);
  assert.equal((await ledger.query.invoiceSummary(inv.id)).scheduledCents, 15000);

  // No payment fields at all: they stay (before the move such a save made the invoice "unpaid").
  const without = await put(`/${inv.id}`, form({ items: [{ sku: "TST-ROSE-100", quantity: 15, unitPrice: 10 }], notes: "no payment fields" }));
  assert.equal(without.status, 200, JSON.stringify(without.body));
  assert.equal(without.body.paymentStatus, "credit");
  assert.equal(without.body.notes, "no payment fields");

  // A changed payment field: refused, nothing saved (not even the other changes).
  const before = await snapshot(inv.id);
  const changed = await put(`/${inv.id}`, form({ items: hundred, paymentStatus: "paid", paymentDate: "2026-11-30" }));
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "payments_in_purchasing");
  const due = await put(`/${inv.id}`, form({ items: hundred, paymentStatus: "credit", paymentDueBy: "2027-01-15" }));
  assert.equal(due.status, 409);
  assert.deepEqual(await snapshot(inv.id), before);

  // Paid $120, then a total below that: refused with what was paid.
  assert.equal((await post(`/${inv.id}/partial-payments`, { amount: 120, paymentDate: "2026-11-30" })).status, 200);
  const beforeLower = await snapshot(inv.id);
  const lower = await put(`/${inv.id}`, form({ items: hundred }));
  assert.equal(lower.status, 409);
  assert.equal(lower.body.code, "below_paid");
  assert.match(lower.body.error, /\$120\.00 in payments, more than its new total \$100\.00/);
  assert.deepEqual(await snapshot(inv.id), beforeLower);

  // A smaller total that still covers what was paid: the open amount shrinks.
  const smaller = await put(`/${inv.id}`, form({ items: [{ sku: "TST-ROSE-100", quantity: 13, unitPrice: 10 }] }));
  assert.equal(smaller.status, 200, JSON.stringify(smaller.body));
  assert.equal(smaller.body.paymentStatus, "partial");
  assert.equal(smaller.body.remainingBalance, 10);
});

test("vendor change: refused once the invoice has payments; without payments the schedule moves to the new vendor", async () => {
  const free = await create({ invoiceNumber: "AM-VENDOR", paymentStatus: "credit", paymentDueBy: "2026-12-26" });
  const moved = await put(`/${free.id}`, baseInvoice({ vendorName: "Second After Move Vendor", invoiceNumber: "AM-VENDOR", items: hundred, paymentStatus: "credit", paymentDueBy: "2026-12-26" }));
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const newVendor = moved.body.vendorId;
  assert.notEqual(newVendor, free.vendorId);
  assert.equal(Number((await one(sequelize, "SELECT vendorId FROM invoiceTerms WHERE invoiceId = :id", { id: free.id })).vendorId), newVendor);
  const active = await rowsOf(sequelize, "SELECT vendorId, amount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id: free.id });
  assert.deepEqual(active.map((o) => [Number(o.vendorId), Number(o.amount), o.dueDate]), [[newVendor, 100, "2026-12-26"]]);
  assert.equal(moved.body.paymentStatus, "credit");
  assert.equal(moved.body.paymentDueBy, "2026-12-26");

  const before = await snapshot(ids.oldPartial);
  const paidOne = (await get(`/${ids.oldPartial}`)).body;
  const refused = await put(`/${ids.oldPartial}`, baseInvoice({ vendorName: "Second After Move Vendor", invoiceNumber: paidOne.invoiceNumber, items: hundred }));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "vendor_has_payments");
  assert.deepEqual(await snapshot(ids.oldPartial), before);
});

test("received date: terms counted from receipt get their due date when the invoice is received", async () => {
  const vendor = await create({ invoiceNumber: "AM-RECEIPT-SETUP", vendorName: "Receipt Terms Vendor" });
  await addTermsAgreement(sequelize, vendor.vendorId, { schemaVersion: 1, type: "net", netDays: 30, basis: "received_date" });
  const inv = await create({ invoiceNumber: "AM-RECEIPT", vendorName: "Receipt Terms Vendor", orderDate: "2026-11-02" });
  assert.equal(inv.paymentStatus, "unpaid", "waiting for the received date");
  const received = await put(
    `/${inv.id}`,
    baseInvoice({ vendorName: "Receipt Terms Vendor", invoiceNumber: "AM-RECEIPT", orderDate: "2026-11-02", items: hundred, shipmentStatus: "received", receivedDate: "2026-11-20" })
  );
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.paymentStatus, "credit");
  assert.equal(received.body.paymentDueBy, "2026-12-20");
});

test("an invoice with no balance ($0) keeps setting its own payment status; once it has a total the ledger decides", async () => {
  const zero = await create({ invoiceNumber: "AM-ZERO", items: [], paymentStatus: "paid", paymentDate: "2026-11-21" });
  assert.equal(zero.paymentStatus, "paid");
  assert.equal(zero.paymentDate, "2026-11-21");
  assert.equal(zero.paymentFieldsEditable, true);

  const form = (overrides) => baseInvoice({ vendorName: "After Move Supply", invoiceNumber: "AM-ZERO", items: [], ...overrides });
  const unpaid = await put(`/${zero.id}`, form({ paymentStatus: "unpaid" }));
  assert.equal(unpaid.status, 200, JSON.stringify(unpaid.body));
  assert.equal(unpaid.body.paymentStatus, "unpaid");
  const repaid = await put(`/${zero.id}`, form({ paymentStatus: "paid", paymentDate: "2026-11-22" }));
  assert.equal(repaid.status, 200);
  assert.equal(repaid.body.paymentDate, "2026-11-22");

  // Items added: $50 is now owed and nothing was paid, so the ledger says unpaid.
  const priced = await put(`/${zero.id}`, form({ items: [{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 10 }], paymentStatus: "paid", paymentDate: "2026-11-22" }));
  assert.equal(priced.status, 200, JSON.stringify(priced.body));
  assert.equal(priced.body.paymentStatus, "unpaid");
  assert.equal(priced.body.paymentFieldsEditable, false);
  assert.equal(priced.body.remainingBalance, 50);
});

test("retroactive items don't change what is owed: the schedule stays and Purchasing lists the total as changed", async () => {
  const inv = await create({ invoiceNumber: "AM-RETRO", paymentStatus: "paid", paymentDate: "2026-11-18" });
  // Received, inbound done and reopened (set directly: these aren't payment fields).
  await sequelize.query("UPDATE invoiceTrackerInvoices SET inboundStatus = 'done', reopenedAt = NOW() WHERE id = :id", { replacements: { id: inv.id } });
  const before = await snapshot(inv.id);
  const res = await post(`/${inv.id}/items/retroactive`, { items: [{ sku: "TST-CEDAR-50", quantity: 2, unitPrice: 5 }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.totalAmount, 110);
  assert.equal(res.body.paymentStatus, "paid");
  const after = await snapshot(inv.id);
  assert.deepEqual(after.fields, before.fields);
  assert.deepEqual(after.obligations, before.obligations);
  assert.equal((await ledger.query.invoiceSummary(inv.id)).needsResync, true);
});

test("afterwards the ledger's checks all pass, including the Invoice Tracker fields equal the ledger", async () => {
  const controls = await ledger.query.controls({});
  const failed = controls.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, []);
  assert.equal(controls.checks.find((c) => c.key === 12).ok, true);
  assert.equal(controls.checks.find((c) => c.key === 13).ok, true);
});
