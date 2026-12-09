"use strict";

// The price scanner's expected selling price (owner, Dec 9 2026): a markup on what we paid, taken from
// PRICE_SCANNER_MARGIN_PERCENT (default 30). Bought for $100 at 30% -> $130, rounded up to a whole dollar.

require("../support/env");
const { test, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");

let db;
let app;
let PricingService;
const saved = {};
const ENV = ["PRICE_SCANNER_MARGIN_PERCENT", "PRICE_SCANNER_FIXED_FEE"];

before(async () => {
  await prepareDatabase();
  db = loadModels();
  PricingService = require("../../Services/PricingService");
  app = await startApp((a) => a.use("/products", require("../../routes/Products")));
});

beforeEach(async () => {
  ENV.forEach((k) => {
    saved[k] = process.env[k];
    delete process.env[k];
  });
});

afterEach(() => {
  ENV.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  });
});

after(async () => {
  if (app) await app.close();
  if (db) await db.sequelize.close();
});

const price = (cost) => PricingService.calculateExpectedSellingPrice(cost).expectedPrice;

test("30% markup by default: what we paid × 1.30, rounded up to a whole dollar", () => {
  assert.equal(price(100), 130); // exactly $130, not $131 (100 × 1.3 is 130.00000000000003 in JavaScript)
  assert.equal(price(20), 26);
  assert.equal(price(50), 65);
  assert.equal(price(10), 13);
  assert.equal(price(8.1), 11); // 10.53 -> 11
  assert.equal(price(21.98), 29); // 28.574 -> 29
  assert.equal(price("35.50"), 47); // 46.15 -> 47
});

test("the percentage comes from PRICE_SCANNER_MARGIN_PERCENT", () => {
  process.env.PRICE_SCANNER_MARGIN_PERCENT = "50";
  assert.equal(price(100), 150);
  process.env.PRICE_SCANNER_MARGIN_PERCENT = "25";
  assert.equal(price(20), 25);
  process.env.PRICE_SCANNER_MARGIN_PERCENT = "0";
  assert.equal(price(19.2), 20); // no markup: what we paid, rounded up
  process.env.PRICE_SCANNER_MARGIN_PERCENT = "not a number";
  assert.equal(price(100), 130);
  process.env.PRICE_SCANNER_MARGIN_PERCENT = "-10";
  assert.equal(price(100), 100); // never below what we paid
});

test("the fixed fee is added after the markup", () => {
  process.env.PRICE_SCANNER_FIXED_FEE = "2";
  assert.equal(price(100), 132);
});

test("no price without a cost", () => {
  assert.equal(price(null), null);
  assert.equal(price(0), null);
  assert.equal(price(-5), null);
});

test("the scanner shows the markup price on the item's average cost", async () => {
  await reset();
  const admin = await createUser(db, { role: "admin" });
  await createProduct(db, { sku: "TST-SCAN-1" });
  // Bought 10 at $18 and 10 at $22: average $20 -> $26.
  await PricingService.createPrice({ sku: "TST-SCAN-1", vendorInvoiceNumber: "INV-SCAN-1", price: 18, quantity: 10 }, admin.user);
  await PricingService.createPrice({ sku: "TST-SCAN-1", vendorInvoiceNumber: "INV-SCAN-2", price: 22, quantity: 10 }, admin.user);
  await createProduct(db, { sku: "TST-SCAN-2" }); // no vendor price

  const one = await app.request("GET", "/products/price-scanner/TST-SCAN-1", { token: admin.token });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.matches.length, 1);
  assert.equal(one.body.matches[0].expectedPrice, 26);

  const two = await app.request("GET", "/products/price-scanner/TST-SCAN-2", { token: admin.token });
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.equal(two.body.matches[0].expectedPrice, null);
});
