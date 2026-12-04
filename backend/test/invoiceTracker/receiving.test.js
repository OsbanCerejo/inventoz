"use strict";

// Characterization tests: receiving ("inbound") through the Invoice Tracker.
// Before R1.2, stock and the Inbound record were written in one transaction and the vendor price row, the
// product average and the activity log AFTER the commit, where they could be lost. R1.2 (addendum §15,
// §24.4 item 4) puts the whole receipt in one transaction; every test here except the former PINNED one
// is unchanged and still passes, which shows the employee-visible behaviour is the same.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");
const { injectFault, clearFaults, snapshot } = require("../purchasing/receiving/faults");

let db;
let app;
let world;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await mountInvoiceTracker();
  await clearFaults(db.sequelize);
});

beforeEach(async () => {
  await reset();
  world = await setupWorld(db);
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const call = (method, path, body) => app.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });

const lines = [
  { sku: "TST-ROSE-100", quantity: 3, unitPrice: 41.5 },
  { sku: "TST-ROSE-100", quantity: 1, unitPrice: 41.5 }, // same SKU and price: grouped into one row
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 18.25 },
];

const receivedInvoice = async (extra = {}) => {
  const created = await call("POST", "/", baseInvoice({ items: lines, ...extra }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const inv = created.body;
  const marked = await call("PUT", `/${inv.id}`, {
    ...baseInvoice({ invoiceNumber: inv.invoiceNumber, items: lines, ...extra }),
    shipmentStatus: "received",
    receivedDate: "2026-11-28",
    itemCheckStatus: "verified",
    paymentStatus: extra.paymentStatus || "unpaid",
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  return marked.body;
};

const resolveAll = async (invoiceId, review) => {
  for (const row of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    const res = await call("POST", `/${invoiceId}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
};

test("receiving is refused until the shipment is received and the items are verified", async () => {
  const inv = (await call("POST", "/", baseInvoice({ items: lines }))).body;
  const res = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(res.status, 400);
  assert.match(res.body.error, /not eligible for inbound/);
});

test("full receipt: stock, Inbound, batch, vendor price, average and log", async () => {
  const inv = await receivedInvoice();
  const review = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(review.status, 200);
  assert.equal(review.body.rows.length, 2, "rows are grouped by SKU and unit price");
  const rose = review.body.rows.find((r) => r.sku === "TST-ROSE-100");
  assert.equal(rose.expectedQty, 4);

  await resolveAll(inv.id, review.body);
  const submit = await call("POST", `/${inv.id}/inbound-submit`, { rowIds: review.body.rows.map((r) => r.id) });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));

  const p1 = await db.Products.findOne({ where: { sku: "TST-ROSE-100" }, raw: true });
  const p2 = await db.Products.findOne({ where: { sku: "TST-CEDAR-50" }, raw: true });
  assert.equal(Number(p1.quantity), 9); // 5 + 4
  assert.equal(Number(p2.quantity), 2);

  const inbound = await db.Inbound.findAll({ raw: true, order: [["sku", "ASC"]] });
  assert.equal(inbound.length, 2);
  assert.ok(inbound.every((r) => r.compositeSku === `INVTRACK-${inv.id}-${r.compositeSku.split("-").pop()}`));
  assert.ok(inbound.every((r) => r.vendorName === "Northwind Fragrance Supply"));
  // PINNED: Inbound.date is a DATETIME. The received date "2026-11-28" is taken as UTC midnight and stored
  // in the app's fixed -04:00 session zone (models/index.js), so the row holds 2026-11-27 20:00:00: the
  // evening before. The app reads it back as Nov 28; plain SQL (reports, exports) sees Nov 27.
  // Addendum: receivedOn DATE in R1.3.
  assert.ok(inbound.every((r) => new Date(r.date).toISOString() === "2026-11-28T00:00:00.000Z"));
  const [stored] = await db.sequelize.query("SELECT CAST(date AS CHAR) AS raw FROM Inbounds");
  assert.ok(stored.every((r) => r.raw === "2026-11-27 20:00:00"));

  const batches = await db.InvoiceTrackerInboundBatch.findAll({ where: { invoiceId: inv.id }, raw: true });
  assert.equal(batches.length, 1);
  assert.equal((await db.InvoiceTrackerInvoice.findByPk(inv.id, { raw: true })).inboundStatus, "done");

  const prices = await db.ProductVendorPrice.findAll({ raw: true, order: [["sku", "ASC"]] });
  assert.equal(prices.length, 2);
  assert.ok(prices.every((p) => p.inboundCompositeSku && p.inboundCompositeSku.startsWith(`INVTRACK-${inv.id}-`)));
  assert.equal(Number(p1.averagePrice), 41.5);

  const logs = await db.Logs.findAll({ where: { type: "invoice_tracker_inbound" }, raw: true });
  assert.equal(logs.length, 2);
});

test("a row can't be received twice", async () => {
  const inv = await receivedInvoice();
  const review = (await call("POST", `/${inv.id}/inbound-review`, {})).body;
  await resolveAll(inv.id, review);
  const rowIds = review.rows.map((r) => r.id);
  assert.equal((await call("POST", `/${inv.id}/inbound-submit`, { rowIds })).status, 200);
  const again = await call("POST", `/${inv.id}/inbound-submit`, { rowIds });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /must be resolved before inbounding/);
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-ROSE-100" }, raw: true })).quantity), 9);
});

test("a quantity that differs from the invoice needs a reason", async () => {
  const inv = await receivedInvoice();
  const review = (await call("POST", `/${inv.id}/inbound-review`, {})).body;
  const res = await call("POST", `/${inv.id}/inbound-rows/resolve`, { rowId: review.rows[0].id, actualQty: 1 });
  assert.equal(res.status, 400);
  assert.match(res.body.error, /Mismatch reason is required/);
});

test("skip-quantity receipts record Inbound and price but leave stock alone", async () => {
  const inv = await receivedInvoice();
  const review = (await call("POST", `/${inv.id}/inbound-review`, { skipQuantityOnInbound: true })).body;
  await resolveAll(inv.id, review);
  assert.equal((await call("POST", `/${inv.id}/inbound-submit`, { rowIds: review.rows.map((r) => r.id) })).status, 200);
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-ROSE-100" }, raw: true })).quantity), 5);
  assert.equal(await db.Inbound.count(), 2);
  assert.equal(await db.ProductVendorPrice.count(), 2);
});

// Formerly "PINNED: if the vendor price fails after the commit, stock and Inbound stay but no price is
// recorded" (the invoice-288 defect: the employee was told it worked, stock and Inbound changed, and the
// receipt had no cost record and no average update). R1.2 fixed it on purpose: the price is now written in
// the receipt's transaction, so a pricing failure rolls everything back and the employee gets an error.
// The price no longer goes through PricingService.createPriceFromInbound, so the failure is injected in the
// database instead (a trigger that refuses the ProductVendorPrices insert for the second row's SKU, after
// the first row was fully written).
test("a vendor price failure rolls the whole receipt back and the employee gets an error (formerly PINNED, invoice 288)", async () => {
  const inv = await receivedInvoice();
  const review = (await call("POST", `/${inv.id}/inbound-review`, {})).body;
  await resolveAll(inv.id, review);
  const rowIds = review.rows.map((r) => r.id);
  const before = await snapshot(db.sequelize);

  const removeFault = await injectFault(db.sequelize, "price", { onlySku: "TST-ROSE-100" });
  let res;
  try {
    res = await call("POST", `/${inv.id}/inbound-submit`, { rowIds });
  } finally {
    await removeFault();
  }
  // The employee is told it failed.
  assert.equal(res.status, 500);
  assert.match(res.body.error, /injected fault: price/);
  // Nothing was written: stock, Inbound, prices, average, log, batch, rows and invoice status as before.
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-ROSE-100" }, raw: true })).quantity), 5);
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-CEDAR-50" }, raw: true })).quantity), 0);
  assert.equal(await db.Inbound.count(), 0);
  assert.equal(await db.ProductVendorPrice.count(), 0);
  assert.equal(await db.Logs.count({ where: { type: "invoice_tracker_inbound" } }), 0);
  assert.deepEqual(await snapshot(db.sequelize), before);

  // Trying again once the cause is gone receives everything, with its cost.
  const retry = await call("POST", `/${inv.id}/inbound-submit`, { rowIds });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-ROSE-100" }, raw: true })).quantity), 9);
  assert.equal(await db.ProductVendorPrice.count(), 2);
});

test("after receiving starts, an edit changes only payment fields and silently ignores the rest", async () => {
  const inv = await receivedInvoice();
  const review = (await call("POST", `/${inv.id}/inbound-review`, {})).body;
  await resolveAll(inv.id, review);
  await call("POST", `/${inv.id}/inbound-submit`, { rowIds: [review.rows[0].id] });
  const res = await call("PUT", `/${inv.id}`, {
    ...baseInvoice({ invoiceNumber: "CHANGED-NUMBER", items: [] }),
    paymentStatus: "paid",
    paymentDate: "2026-12-01",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.invoiceNumber, inv.invoiceNumber, "header change ignored");
  assert.equal(res.body.items.length, 3, "lines kept");
  assert.equal(res.body.paymentStatus, "paid");
  assert.equal(res.body.inboundStatus, "partial");
});
