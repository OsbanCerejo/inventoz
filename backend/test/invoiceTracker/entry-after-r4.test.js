"use strict";

// Release 4 after the opening (scripts/purchasing/open-invoice-entry.js): the Invoice Tracker's add, edit, archive,
// restore and Add vendor save through InvoiceService with Release 4's rules. entry-before-r4.test.js pins what they
// did before; each difference here is a decision of the owner's (Dec 8):
// - R4-3: archiving refuses an invoice with a payment, credit or hold on it, naming the money. A legacy settlement
//   alone, or no money, archives as before;
// - R4-4: once receiving has started the number, dates, shipping, miscellaneous, tracking and notes can be fixed
//   (before: ignored), and a change to the lines, vendor, shipment status or item check is refused with the reason
//   (before: ignored without a word);
// - vendors go through VendorService: an alias finds its vendor, a name similar to another vendor's needs a
//   confirmation, an inactive vendor takes no new invoices;
// - every change is in the audit trail.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../support/db");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");
const { createPaymentMove, createLedger } = require("../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../modules/purchasing/invoices/public");
const { createVendorService } = require("../../modules/purchasing/vendors/vendorService");
const { one } = require("../purchasing/ledger/support/fixtures");

let db;
let sequelize;
let app;
let world;
let admin;
let ledger;
let vendors;
let legacyPaid;

const as = (who) => ({
  post: (p, body) => app.request("POST", `/invoice-tracker${p}`, { token: who.token, body }),
  put: (p, body) => app.request("PUT", `/invoice-tracker${p}`, { token: who.token, body }),
  del: (p, body) => app.request("DELETE", `/invoice-tracker${p}`, { token: who.token, body }),
  patch: (p, body) => app.request("PATCH", `/invoice-tracker${p}`, { token: who.token, body }),
  get: (p) => app.request("GET", `/invoice-tracker${p}`, { token: who.token }),
});

const lines = [
  { sku: "TST-ROSE-100", quantity: 3, unitPrice: 40 },
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 20 },
]; // $160

const create = async (overrides = {}) => {
  const res = await admin.post("", baseInvoice({ items: lines, ...overrides }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

const received = { shipmentStatus: "received", receivedDate: "2026-11-28", itemCheckStatus: "verified" };

/** An invoice whose receiving has started: one of its two rows received. */
const partlyReceived = async (vendorName) => {
  const inv = await create({ vendorName });
  const marked = await admin.put(`/${inv.id}`, { ...baseInvoice({ vendorName, invoiceNumber: inv.invoiceNumber, items: lines }), ...received });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const review = (await admin.post(`/${inv.id}/inbound-review`, {})).body;
  for (const row of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await admin.post(`/${inv.id}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty })).status, 200);
  }
  const submitted = await admin.post(`/${inv.id}/inbound-submit`, { rowIds: [review.rows[0].id] });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  return (await admin.get(`/${inv.id}`)).body;
};

const events = async (invoiceId, action) =>
  (await sequelize.query("SELECT action, beforeJson, afterJson FROM purchasingEvents WHERE invoiceId = :invoiceId AND action = :action ORDER BY id", {
    replacements: { invoiceId, action },
  }))[0].map((e) => ({
    ...e,
    beforeJson: typeof e.beforeJson === "string" ? JSON.parse(e.beforeJson) : e.beforeJson,
    afterJson: typeof e.afterJson === "string" ? JSON.parse(e.afterJson) : e.afterJson,
  }));

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  admin = as(world.admin);
  ledger = createLedger({ sequelize });
  vendors = createVendorService({ sequelize });

  // Marked paid before the payment move: the move records it as a legacy settlement.
  legacyPaid = await create({ vendorName: "Legacy Paid Supply", paymentStatus: "paid", paymentDate: "2026-11-10" });

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R4-MOVE", reason: "payments before invoice entry" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opening = await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R4-OPEN", reason: "open invoice entry in the test" });
  assert.equal(opening.applied, true, JSON.stringify(opening));
});

after(async () => {
  await app.close();
  await sequelize.close();
});

test("the opening moved the five write types to the services and checks out", async () => {
  const opening = createInvoiceEntryOpening({ sequelize });
  const plan = await opening.plan();
  assert.equal(plan.opened, true);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(await opening.verify(), []);
  const again = await opening.apply({ approvalRef: "TEST-R4-OPEN", reason: "running it a second time" });
  assert.equal(again.alreadyOpen, true, "a second run changes nothing");
  const [{ n }] = (await sequelize.query("SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'invoice_entry.opened'"))[0];
  assert.equal(Number(n), 1);
  // The screen asks this when it opens: after receiving starts it locks only the vendor, lines, shipment and item check.
  assert.deepEqual((await admin.get("/payment-mode")).body, { paymentsInPurchasing: true, entryInPurchasing: true });
});

test("R4-4: after receiving has started, the number, shipping and notes can be fixed, and the amount owed follows", async () => {
  const inv = await partlyReceived("Fix After Receiving Supply");
  assert.equal(inv.inboundStatus, "partial");
  const res = await admin.put(`/${inv.id}`, {
    ...baseInvoice({ vendorName: inv.vendorName, invoiceNumber: "TYPO-FIXED", items: lines, shippingAmount: 15, notes: "corrected invoice" }),
    ...received,
    expectedUpdatedAt: inv.updatedAt,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.invoiceNumber, "TYPO-FIXED");
  assert.equal(res.body.shippingAmount, 15);
  assert.equal(res.body.notes, "corrected invoice");
  assert.equal(res.body.inboundStatus, "partial", "receiving is untouched");
  assert.equal(res.body.items.length, 2);
  const balance = await ledger.query.vendorBalance(inv.vendorId);
  assert.equal(balance.outstandingCents, 17500, "$160 of goods plus $15 shipping");
  const [edited] = await events(inv.id, "invoice.edited").then((rows) => rows.slice(-1));
  assert.equal(edited.afterJson.invoiceNumber, "TYPO-FIXED");
  assert.equal(edited.afterJson.afterReceiving, true);
  assert.equal(edited.beforeJson.invoiceNumber, inv.invoiceNumber);
});

test("R4-4: after receiving has started, a change to the lines, vendor, shipment or item check is refused with the reason", async () => {
  const inv = await partlyReceived("Locked Lines Supply");
  const base = { ...baseInvoice({ vendorName: inv.vendorName, invoiceNumber: inv.invoiceNumber, items: lines }), ...received };

  const moreRose = await admin.put(`/${inv.id}`, { ...base, items: [{ ...lines[0], quantity: 4 }, lines[1]] });
  assert.equal(moreRose.status, 409, JSON.stringify(moreRose.body));
  assert.equal(moreRose.body.code, "locked_after_receiving");
  assert.deepEqual(moreRose.body.details.fields, ["items"]);
  assert.match(moreRose.body.error, /Receiving has started for this invoice, so its item lines can't change/);

  const otherVendor = await admin.put(`/${inv.id}`, { ...base, vendorName: "Somebody Else Entirely" });
  assert.equal(otherVendor.status, 409);
  assert.deepEqual(otherVendor.body.details.fields, ["vendor"]);

  const backToShipped = await admin.put(`/${inv.id}`, { ...base, shipmentStatus: "shipped", itemCheckStatus: "working_on_it" });
  assert.equal(backToShipped.status, 409);
  assert.deepEqual(backToShipped.body.details.fields, ["shipmentStatus", "itemCheckStatus"]);

  const now = (await admin.get(`/${inv.id}`)).body;
  assert.equal(now.items.length, 2);
  assert.equal(now.items.find((i) => i.sku === "TST-ROSE-100").quantity, 3, "nothing was saved");
  assert.equal(now.shipmentStatus, "received");
  assert.equal(now.vendorId, inv.vendorId);
});

test("R4-3: archiving an invoice with a payment on it is refused, naming the money", async () => {
  const inv = await create({ vendorName: "Archive Money Supply" });
  const paid = await admin.post(`/${inv.id}/partial-payments`, { amount: 60, paymentDate: "2026-11-20" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const res = await admin.del(`/${inv.id}`, { expectedUpdatedAt: paid.body.updatedAt });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "invoice_has_money");
  assert.equal(res.body.error, "This invoice has a $60.00 payment. Move or undo it first.");
  assert.equal(res.body.details.paymentCents, 6000);
  assert.equal((await ledger.query.vendorBalance(inv.vendorId)).outstandingCents, 10000, "still owed, still in the balance");
  assert.equal(Boolean((await one(sequelize, "SELECT isArchived FROM invoiceTrackerInvoices WHERE id = :id", { id: inv.id })).isArchived), false);
});

test("R4-3: archiving an invoice with a hold on it is refused", async () => {
  const inv = await create({ vendorName: "Archive Hold Supply" });
  await sequelize.query("INSERT INTO paymentHolds (invoiceId, vendorId, reason, placedOn) VALUES (:id, :vendorId, 'missing', '2026-12-01')", {
    replacements: { id: inv.id, vendorId: inv.vendorId },
  });
  const res = await admin.del(`/${inv.id}`, {});
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "This invoice has a payment hold. Release it first.");
});

test("R4-3: a legacy settlement alone, or no money, archives as before; archive and restore are in the audit trail", async () => {
  const settled = await one(sequelize, "SELECT COUNT(*) AS n FROM vendorTransactions t JOIN vendorApplications a ON a.transactionId = t.id WHERE a.invoiceId = :id AND t.type = 'legacy_settlement'", {
    id: legacyPaid.id,
  });
  assert.equal(Number(settled.n), 1, "the invoice marked paid before the move is a legacy settlement");
  assert.equal((await admin.del(`/${legacyPaid.id}`, {})).status, 200);

  const empty = await create({ vendorName: "No Money Supply" });
  assert.equal((await admin.del(`/${empty.id}`, {})).status, 200);
  assert.equal((await events(empty.id, "invoice.archived")).length, 1);
  assert.equal((await admin.patch(`/${empty.id}/restore`, {})).status, 200);
  assert.equal((await events(empty.id, "invoice.restored")).length, 1);
});

test("vendors: an alias finds its vendor, a similar new name needs a confirmation, an inactive vendor takes no new invoices", async () => {
  const first = await create({ vendorName: "Amber Coast Trading" });
  await vendors.addAlias(first.vendorId, "ACT Wholesale", { id: world.admin.user.id, role: "admin" });
  const byAlias = await create({ vendorName: "act  wholesale" });
  assert.equal(byAlias.vendorId, first.vendorId, "the alias is the same vendor");

  const similar = await admin.post("", baseInvoice({ vendorName: "Amber Coast Trading LLC", items: lines }));
  assert.equal(similar.status, 409, JSON.stringify(similar.body));
  assert.equal(similar.body.code, "possible_duplicate");
  assert.ok(similar.body.details.possibleDuplicates.some((v) => v.id === first.vendorId));
  const confirmed = await admin.post("", baseInvoice({ vendorName: "Amber Coast Trading LLC", items: lines, confirmNewVendor: true }));
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.notEqual(confirmed.body.vendorId, first.vendorId);

  const { vendor: dormant } = await vendors.create({ name: "Dormant Perfume House" }, { id: world.admin.user.id, role: "admin" });
  await vendors.deactivate(dormant.id, { reason: "no longer a supplier" }, { id: world.admin.user.id, role: "admin" });
  const refused = await admin.post("", baseInvoice({ vendorId: dormant.id, vendorName: dormant.name, items: lines }));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "vendor_inactive");
});

test("Add vendor in the Invoice Tracker: the same name returns it, a similar name asks first", async () => {
  const existing = await create({ vendorName: "Cobalt Bay Imports" });
  const same = await admin.post("/vendors", { name: "cobalt  bay imports" });
  assert.equal(same.status, 200);
  assert.equal(same.body.id, existing.vendorId);
  const similar = await admin.post("/vendors", { name: "Cobalt Bay Imports Inc" });
  assert.equal(similar.status, 409, JSON.stringify(similar.body));
  assert.equal(similar.body.code, "possible_duplicate");
  const confirmed = await admin.post("/vendors", { name: "Cobalt Bay Imports Inc", confirmNotDuplicate: true });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.name, "Cobalt Bay Imports Inc");
});

test("adding and editing an invoice are in the audit trail", async () => {
  const inv = await create({ vendorName: "Audit Trail Supply", notes: "first" });
  const [created] = await events(inv.id, "invoice.created");
  assert.equal(created.afterJson.invoiceNumber, inv.invoiceNumber);
  assert.equal(created.afterJson.source, "invoice_tracker");
  assert.equal(created.afterJson.lines.length, 2);
  const res = await admin.put(`/${inv.id}`, { ...baseInvoice({ vendorName: inv.vendorName, invoiceNumber: inv.invoiceNumber, items: lines, notes: "second" }), expectedUpdatedAt: inv.updatedAt });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [edited] = await events(inv.id, "invoice.edited");
  assert.deepEqual(edited.beforeJson, { notes: "first" });
  assert.equal(edited.afterJson.notes, "second");
});
