"use strict";

// Characterization tests (R0.3): product edit and SKU merge as they work TODAY. Both change stock and cost
// records, which the costing workstream (C1) moves into CostService. "PINNED:" marks known problems.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");

let db;
let app;
let admin;
let clerk;
let PricingService;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  PricingService = require("../../Services/PricingService");
  app = await startApp((a) => {
    a.use("/products", require("../../routes/Products"));
    a.use("/sku-merge", require("../../routes/SkuMerge"));
  });
});

beforeEach(async () => {
  await reset();
  delete process.env.PRODUCT_QTY_PRECONDITION;
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

// The product page sends the whole product back; so do these tests.
const editBody = async (sku, changes) => ({ ...(await db.Products.findOne({ where: { sku }, raw: true })), ...changes });
const put = async (sku, changes, who = admin) =>
  app.request("PUT", "/products", { token: who.token, body: await editBody(sku, changes) });
const qty = async (sku) => Number((await db.Products.findOne({ where: { sku }, raw: true })).quantity);

const vendorPrice = (sku, price, quantity, n) =>
  db.ProductVendorPrice.create({ sku, vendorInvoiceNumber: `PV-${n}`, vendorName: "Cedar Bay Wholesale", price, quantity, isActive: true });

test("product edit: stock changes only from the quantity the page last saw (compare-and-set)", async () => {
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 5 });
  await db.Products.update({ verified: true }, { where: { sku: "TST-AMBER-30" } });
  const res = await put("TST-AMBER-30", { quantity: 8, expectedQuantity: 5 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await qty("TST-AMBER-30"), 8);
  // A verified product queues a marketplace stock update (sent later by the eBay job).
  const history = await db.StockUpdateHistory.findAll({ where: { sku: "TST-AMBER-30" }, raw: true });
  assert.equal(history.length, 1);
  assert.equal(Number(history[0].oldQuantity), 5);
  assert.equal(Number(history[0].newQuantity), 8);
});

test("product edit: a stale page is refused and nothing is saved", async () => {
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 5 });
  await db.Products.update({ quantity: 6 }, { where: { sku: "TST-AMBER-30" } }); // a sale happened meanwhile
  const res = await put("TST-AMBER-30", { quantity: 9, expectedQuantity: 5, itemName: "Renamed" });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, "QUANTITY_CHANGED");
  assert.equal(await qty("TST-AMBER-30"), 6);
  assert.notEqual((await db.Products.findOne({ where: { sku: "TST-AMBER-30" }, raw: true })).itemName, "Renamed");
});

test("product edit: a new quantity without the expected quantity is refused (enforce mode, the default)", async () => {
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 5 });
  const body = await editBody("TST-AMBER-30", { quantity: 7 });
  delete body.expectedQuantity;
  const res = await app.request("PUT", "/products", { token: admin.token, body });
  assert.equal(res.status, 428);
  assert.equal(await qty("TST-AMBER-30"), 5);
});

test("product edit: an unverified product changes stock without queueing a marketplace update", async () => {
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 5 });
  assert.equal((await put("TST-AMBER-30", { quantity: 4, expectedQuantity: 5 })).status, 200);
  assert.equal(await qty("TST-AMBER-30"), 4);
  assert.equal(await db.StockUpdateHistory.count({ where: { sku: "TST-AMBER-30" } }), 0);
});

test("product edit: the average cost can't be changed from the product page", async () => {
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 5 });
  await db.Products.update({ averagePrice: 12.5 }, { where: { sku: "TST-AMBER-30" } });
  assert.equal((await put("TST-AMBER-30", { averagePrice: 999 })).status, 200);
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-AMBER-30" }, raw: true })).averagePrice), 12.5);
});

test("SKU merge: only admins", async () => {
  await createProduct(db, { sku: "TST-OLD" });
  await createProduct(db, { sku: "TST-NEW" });
  const res = await app.request("POST", "/sku-merge", { token: clerk.token, body: { source: "TST-OLD", target: "TST-NEW" } });
  assert.equal(res.status, 403);
});

test("SKU merge: moves history and stock to the target; the stored average is NOT recalculated", async () => {
  await createProduct(db, { sku: "TST-OLD", quantity: 3 });
  await createProduct(db, { sku: "TST-NEW", quantity: 2 });
  await vendorPrice("TST-OLD", 10, 3, 1);
  await vendorPrice("TST-NEW", 20, 2, 2);
  await db.Products.update({ averagePrice: 10 }, { where: { sku: "TST-OLD" } });
  await db.Products.update({ averagePrice: 20 }, { where: { sku: "TST-NEW" } });
  await db.Inbound.create({ sku: "TST-OLD", quantity: "3", date: new Date("2026-11-01T00:00:00Z"), compositeSku: "MANUAL-OLD-1" });
  const inv = await db.InvoiceTrackerInvoice.create({
    vendorName: "Cedar Bay Wholesale",
    invoiceNumber: "MRG-1",
    orderDate: "2026-10-20",
    createdBy: admin.user.id,
  });
  await db.InvoiceTrackerInvoiceItem.create({ invoiceId: inv.id, sku: "TST-OLD", itemName: "Old", quantity: 3, unitPrice: 10 });

  const res = await app.request("POST", "/sku-merge", { token: admin.token, body: { source: "TST-OLD", target: "TST-NEW" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.equal(await qty("TST-NEW"), 5);
  assert.equal(await qty("TST-OLD"), 0);
  assert.equal(await db.ProductVendorPrice.count({ where: { sku: "TST-NEW" } }), 2);
  assert.equal(await db.Inbound.count({ where: { sku: "TST-NEW" } }), 1);
  // Invoice Tracker lines are rewritten to the new SKU too, so the invoice now lists a SKU it never had.
  assert.equal((await db.InvoiceTrackerInvoiceItem.findOne({ where: { invoiceId: inv.id }, raw: true })).sku, "TST-NEW");

  // PINNED: the stored average stays 20.00, while the live calculation the product page uses gives
  // (3 × 10 + 2 × 20) / 5 = 14.00. Two different "current costs" for one product (CostService recompute, C1).
  assert.equal(Number((await db.Products.findOne({ where: { sku: "TST-NEW" }, raw: true })).averagePrice), 20);
  assert.equal(await PricingService.getAveragePriceForSku("TST-NEW"), 14);
});
