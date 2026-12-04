"use strict";

// R1.2 on the Inbound page (routes/Inbound.js POST): same answers and same rows as before, now in one
// transaction. Each scenario runs through the pre-R1.2 code (reference/legacy.js) and, on a freshly reset
// database, through the real route; responses and rows must be identical. Then failure injection,
// parallel posts and a receipt racing the page on one product.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { createUser, createProduct } = require("../../support/fixtures");
const { mountReceivingApps, send, receivableInvoice, dumpTables } = require("./helpers");
const { injectFault, clearFaults, snapshot } = require("./faults");
const legacyFactory = require("./reference/legacy");

const TABLES = [
  ["Products", "sku"],
  ["Inbounds", "compositeSku"],
  ["ProductVendorPrices", "id"],
  ["Logs", "id"],
];

let db;
let app;
let legacy;
let PermissionService;
let admin;
let clerk;

const ROSE = "TST-ROSE-100";

const world = async () => {
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
  const [[perm]] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` = 'inbound.create'");
  await db.UserPermission.create({ userId: clerk.user.id, permissionId: perm.id, allowed: true });
  PermissionService.clearUserCache(clerk.user.id);
  await createProduct(db, { sku: ROSE, quantity: 5, itemName: "Rose Oud Eau de Parfum" });
  await db.ProductVendorPrice.create({ sku: ROSE, vendorInvoiceNumber: "OLD-1", vendorName: "Cedar Bay Wholesale", price: 40.1, quantity: 3, isActive: true });
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  PermissionService = require("../../../Services/PermissionService");
  app = await mountReceivingApps();
  legacy = legacyFactory(db);
  await clearFaults(db.sequelize);
});

beforeEach(async () => {
  await reset();
  await world();
});

after(async () => {
  await clearFaults(db.sequelize);
  await app.close();
  await db.sequelize.close();
});

// What the Inbound page sends (pages/InboundProduct.tsx).
const pageBody = (overrides = {}) => ({
  sku: ROSE,
  vendor: "Cedar Bay Wholesale",
  vendorInvoiceNumber: "CBW-1001",
  quantity: "3",
  date: "2026-11-28T15:30:00.000Z",
  batch: "",
  compositeSku: `${ROSE}-11-28-2026-`,
  unitCost: "12.5",
  price: "12.5",
  ...overrides,
});

const post = (body, who) => send(app, "POST", "/inbound", { token: who.token, body });
const qty = async (sku) => Number((await db.sequelize.query("SELECT quantity FROM Products WHERE sku = ?", { replacements: [sku] }))[0][0].quantity);
const count = async (sql) => Number((await db.sequelize.query(sql))[0][0].n);

const SCENARIOS = [
  ["an admin with a price and an invoice number", () => ({ body: pageBody({ priceNotes: "first lot" }), who: "admin" })],
  ["an admin with a price but no vendor or invoice number (price skipped, as before)", () => ({ body: pageBody({ vendor: "", vendorInvoiceNumber: "" }), who: "admin" })],
  ["an admin with only a vendor (it doubles as the invoice number)", () => ({ body: pageBody({ vendorInvoiceNumber: "" }), who: "admin" })],
  ["an admin with a price that is not a number (price skipped, as before)", () => ({ body: pageBody({ price: "abc" }), who: "admin" })],
  ["an admin without a price", () => ({ body: pageBody({ price: "", unitCost: "" }), who: "admin" })],
  ["an employee who isn't an admin (vendor and price ignored)", () => ({ body: pageBody({ vendor: "", vendorInvoiceNumber: "" }), who: "clerk" })],
  [
    "a compositeSku that already exists",
    async () => {
      await db.Inbound.create({ sku: ROSE, quantity: "2", date: new Date("2026-11-20T00:00:00Z"), compositeSku: `${ROSE}-11-28-2026-`, batch: "" });
      return { body: pageBody(), who: "admin" };
    },
  ],
  ["an unknown SKU", () => ({ body: pageBody({ sku: "TST-NOPE" }), who: "admin" })],
  [
    "a deactivated product",
    async () => {
      await db.sequelize.query("UPDATE Products SET isActive = 0 WHERE sku = ?", { replacements: [ROSE] });
      return { body: pageBody(), who: "admin" };
    },
  ],
  ["no compositeSku", () => ({ body: pageBody({ compositeSku: "" }), who: "admin" })],
  ["a quantity of 0", () => ({ body: pageBody({ quantity: "0" }), who: "admin" })],
  ["an invalid date", () => ({ body: pageBody({ date: "not a date" }), who: "admin" })],
];

for (const [label, prepare] of SCENARIOS) {
  test(`parity: ${label} → same answer and same rows as before`, async () => {
    const a = await prepare();
    const old = await legacy.legacyInboundPost({ body: a.body, user: a.who === "admin" ? admin.user : clerk.user });
    const expected = await dumpTables(TABLES);

    await reset();
    await world();
    const b = await prepare();
    const res = await post(b.body, b.who === "admin" ? admin : clerk);
    assert.equal(res.status, old.status);
    assert.deepEqual(res.body, old.body);
    assert.deepEqual(await dumpTables(TABLES), expected);
  });
}

test("a created inbound: stock, Inbound, price, average and log", async () => {
  const res = await post(pageBody(), admin);
  assert.equal(res.status, 200);
  assert.equal(res.body, "Created New");
  assert.equal(await qty(ROSE), 8);
  const [[price]] = await db.sequelize.query("SELECT vendorInvoiceNumber, vendorName, price, quantity, inboundCompositeSku FROM ProductVendorPrices WHERE inboundCompositeSku IS NOT NULL");
  assert.deepEqual(price, { vendorInvoiceNumber: "CBW-1001", vendorName: "Cedar Bay Wholesale", price: "12.50", quantity: 3, inboundCompositeSku: `${ROSE}-11-28-2026-` });
  const [[p]] = await db.sequelize.query("SELECT averagePrice FROM Products WHERE sku = ?", { replacements: [ROSE] });
  assert.equal(Number(p.averagePrice), 26.3); // (40.10 × 3 + 12.50 × 3) / 6
  assert.equal(await count("SELECT COUNT(*) AS n FROM Logs WHERE type = 'inbound'"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'receiving.manual_inbound'"), 1);
});

for (const [step, where] of [
  ["inbound", {}],
  ["quantity", {}],
  ["price", {}],
  ["average", {}],
  ["log", {}],
  ["event", {}],
]) {
  test(`failure injection: ${step} fails → "Internal server error", nothing written, and a retry works`, async () => {
    const before = await snapshot(db.sequelize);
    const remove = await injectFault(db.sequelize, step, where);
    let res;
    try {
      res = await post(pageBody(), admin);
    } finally {
      await remove();
    }
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: "Internal server error" });
    assert.deepEqual(await snapshot(db.sequelize), before);
    const retry = await post(pageBody(), admin);
    assert.equal(retry.body, "Created New");
    assert.equal(await qty(ROSE), 8);
    assert.equal(await count("SELECT COUNT(*) AS n FROM ProductVendorPrices WHERE inboundCompositeSku IS NOT NULL"), 1);
  });
}

test("concurrency: the same inbound posted twice in parallel is received once", async () => {
  const results = await Promise.all([post(pageBody(), admin), post(pageBody(), admin)]);
  assert.deepEqual(results.map((r) => r.body).sort(), ["Already Exists", "Created New"]);
  assert.equal(await qty(ROSE), 8);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Inbounds"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ProductVendorPrices WHERE inboundCompositeSku IS NOT NULL"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Logs WHERE type = 'inbound'"), 2, "one created, one duplicate attempt");
});

test("concurrency: the Inbound page and an Invoice Tracker receipt on one product, in parallel: both count", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: [{ sku: ROSE, quantity: 4, unitPrice: 41.5 }] });
  const pages = Array.from({ length: 4 }, (_, i) => post(pageBody({ compositeSku: `${ROSE}-11-28-2026-${i}`, price: String(10 + i) }), admin));
  const receipt = send(app, "POST", `/invoice-tracker/${invoice.id}/inbound-submit`, { token: admin.token, body: { rowIds: rows.map((r) => r.id) } });
  const results = await Promise.all([...pages, receipt]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(results.map((r) => r.body)));
  assert.equal(await qty(ROSE), 5 + 4 * 3 + 4);
  const [[p]] = await db.sequelize.query("SELECT averagePrice FROM Products WHERE sku = ?", { replacements: [ROSE] });
  // eslint-disable-next-line global-require
  assert.equal(Number(p.averagePrice), await require("../../../Services/PricingService").getAveragePriceForSku(ROSE));
});
