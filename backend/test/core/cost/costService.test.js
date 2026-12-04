"use strict";

// CostService v0 (core/cost): PricingService.createPrice + recomputeAndPersistAveragePrice, inside the
// caller's transaction. Compared directly with PricingService on the same data.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const env = require("../../support/env");
const { prepareDatabase, reset, loadModels, connect } = require("../../support/db");
const { createProduct, createUser } = require("../../support/fixtures");
const { createCostService, weightedAverage } = require("../../../core/cost");

let db;
let sequelize;
let cost;
let PricingService;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  cost = createCostService({ sequelize });
  PricingService = require("../../../Services/PricingService");
});
beforeEach(() => reset());
after(() => sequelize.close());

const rng = (seed) => () => {
  // eslint-disable-next-line no-param-reassign
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

const product = async (sku) => (await sequelize.query("SELECT * FROM Products WHERE sku = ?", { replacements: [sku] }))[0][0];
const pricesOf = async (sku) =>
  (await sequelize.query("SELECT * FROM ProductVendorPrices WHERE sku = ? ORDER BY id", { replacements: [sku] }))[0].map(
    ({ id, sku: _s, createdAt, updatedAt, ...rest }) => ({ ...rest, createdAt: Boolean(createdAt), updatedAt: Boolean(updatedAt) })
  );

test("average: equals PricingService.getAveragePriceForSku to the cent on 300 random SKUs, ties included", async () => {
  const rand = rng(424242);
  const skus = Array.from({ length: 300 }, (_, i) => `TST-AVG-${i}`);
  await db.Products.bulkCreate(skus.map((sku) => ({ sku, brand: "Test Brand", itemName: sku, sizeOz: "1", sizeMl: "30", category: "Fragrance", quantity: 0 })));
  const rows = [];
  skus.forEach((sku, i) => {
    if (i % 10 === 0) {
      // Exact half-cent averages, where the rounding direction depends on floating point: 2.01 / 2, …
      const base = 1 + Math.floor(rand() * 500);
      rows.push({ sku, vendorInvoiceNumber: "T-1", price: (base / 100).toFixed(2), quantity: 1, isActive: true });
      rows.push({ sku, vendorInvoiceNumber: "T-2", price: ((base + 1) / 100).toFixed(2), quantity: 1, isActive: true });
      return;
    }
    const n = Math.floor(rand() * 7); // 0..6 rows; 0 means no average at all
    for (let k = 0; k < n; k += 1) {
      rows.push({
        sku,
        vendorInvoiceNumber: `R-${k}`,
        price: (Math.floor(rand() * 100000) / 100).toFixed(2),
        quantity: Math.floor(rand() * 12), // 0 counts as 1
        isActive: rand() > 0.15,
      });
    }
  });
  await db.ProductVendorPrice.bulkCreate(rows);

  let ties = 0;
  await sequelize.transaction(async (transaction) => {
    for (const sku of skus) {
      // eslint-disable-next-line no-await-in-loop
      const mine = await cost.averageFor(transaction, sku);
      // eslint-disable-next-line no-await-in-loop
      const theirs = await PricingService.getAveragePriceForSku(sku);
      assert.equal(mine, theirs, sku);
      if (sku.endsWith("0")) ties += 1;
    }
  });
  assert.ok(ties >= 30);
  // A known tie: (1.00 + 1.01) / 2 = 1.005 exactly, which the old formula rounds DOWN (float 1.00499…).
  assert.equal(weightedAverage([{ price: "1.00", quantity: 1 }, { price: "1.01", quantity: 1 }]), 1);
});

test("recordAcquisition writes the same price row and average as PricingService.createPrice", async () => {
  const user = await createUser(db, { role: "admin" });
  const inputs = [
    { vendorInvoiceNumber: "INV-1", vendorName: "Cedar Bay Wholesale", price: "41.50", quantity: 3, inboundCompositeSku: "X-1", notes: "n" },
    { vendorInvoiceNumber: "INV-2", price: 12.345, quantity: "2" }, // 3 decimals: MySQL rounds, both ways
    { vendor: "Legacy Vendor Field", price: "7" }, // quantity defaults to 1; vendor doubles as both fields
    { vendorInvoiceNumber: "INV-3", price: 0, quantity: 5, isActive: false },
    { vendorInvoiceNumber: "INV-4", price: "-3.10", quantity: 1 },
  ];
  await createProduct(db, { sku: "TST-OLD-WAY", quantity: 1 });
  await createProduct(db, { sku: "TST-NEW-WAY", quantity: 1 });
  for (const input of inputs) {
    // eslint-disable-next-line no-await-in-loop
    const old = await PricingService.createPrice({ ...input, sku: "TST-OLD-WAY" }, user.user);
    // eslint-disable-next-line no-await-in-loop
    const mine = await sequelize.transaction((t) => cost.recordAcquisition(t, { ...input, sku: "TST-NEW-WAY", userId: user.user.id }));
    assert.equal(mine.averagePrice, old.averagePrice, JSON.stringify(input));
  }
  assert.deepEqual(await pricesOf("TST-NEW-WAY"), await pricesOf("TST-OLD-WAY"));
  const a = await product("TST-OLD-WAY");
  const b = await product("TST-NEW-WAY");
  assert.equal(b.averagePrice, a.averagePrice);
  assert.equal(Boolean(b.lastPriceUpdate), Boolean(a.lastPriceUpdate));
  // lastPriceUpdate is stored in the connection's zone, like the model writes it (within a few seconds).
  assert.ok(Math.abs(new Date(b.lastPriceUpdate) - new Date(a.lastPriceUpdate)) < 10000);
});

test("recordAcquisition refuses what createPrice refuses, with the same messages, and writes nothing", async () => {
  await createProduct(db, { sku: "TST-BAD", quantity: 0 });
  const cases = [
    { price: 1, vendorInvoiceNumber: "A" }, // no sku
    { sku: "TST-BAD", price: 1 }, // no invoice number or vendor
    { sku: "TST-BAD", vendorInvoiceNumber: "A", price: null },
    { sku: "TST-BAD", vendorInvoiceNumber: "A", price: "abc" },
    { sku: "TST-BAD", vendorInvoiceNumber: "A", price: 1, quantity: 0 },
    { sku: "TST-BAD", vendorInvoiceNumber: "A", price: 1, quantity: "x" },
  ];
  for (const input of cases) {
    // eslint-disable-next-line no-await-in-loop
    const old = await PricingService.createPrice(input, null).then(() => null, (e) => e.message);
    assert.ok(old, `createPrice refuses ${JSON.stringify(input)}`);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      sequelize.transaction((t) => cost.recordAcquisition(t, input)),
      (e) => e.message === old && e.status === 400
    );
    assert.equal(cost.validateAcquisition(input), old);
  }
  assert.equal(await db.ProductVendorPrice.count(), 0);
});

test("recordAcquisition needs a transaction and rolls back with it", async () => {
  await createProduct(db, { sku: "TST-RB", quantity: 0 });
  await assert.rejects(cost.recordAcquisition(null, { sku: "TST-RB", vendorInvoiceNumber: "A", price: 1 }), /inside the caller's transaction/);
  await assert.rejects(
    sequelize.transaction(async (t) => {
      await cost.recordAcquisition(t, { sku: "TST-RB", vendorInvoiceNumber: "A", price: 9, quantity: 2 });
      throw new Error("the business transaction fails later");
    }),
    /fails later/
  );
  assert.equal(await db.ProductVendorPrice.count(), 0);
  assert.equal((await product("TST-RB")).averagePrice, null);
});

test("an inactive product keeps its stored average, as with Products.update's default scope", async () => {
  await createProduct(db, { sku: "TST-INACTIVE", quantity: 0 });
  await sequelize.query("UPDATE Products SET isActive = 0, averagePrice = 3.00 WHERE sku = 'TST-INACTIVE'");
  await sequelize.transaction((t) => cost.recordAcquisition(t, { sku: "TST-INACTIVE", vendorInvoiceNumber: "A", price: 9 }));
  assert.equal((await product("TST-INACTIVE")).averagePrice, "3.00");
  assert.equal(await db.ProductVendorPrice.count(), 1);
});

test("recordAcquisition takes the product lock itself: it waits for another connection holding it", async () => {
  await createProduct(db, { sku: "TST-LOCK", quantity: 0 });
  const other = await connect(env.database);
  let done = false;
  let pending;
  try {
    await other.query("START TRANSACTION");
    await other.query("SELECT sku FROM Products WHERE sku = 'TST-LOCK' FOR UPDATE");
    pending = sequelize
      .transaction((t) => cost.recordAcquisition(t, { sku: "TST-LOCK", vendorInvoiceNumber: "A", price: 5 }))
      .then((r) => {
        done = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(done, false);
    await other.query("COMMIT");
  } finally {
    if (!done) await other.query("ROLLBACK").catch(() => {});
    await other.end();
  }
  const result = await pending;
  assert.equal(result.averagePrice, 5);
});
