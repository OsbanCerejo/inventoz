"use strict";

// ReceivingService called directly: input checks, and receiving before the Purchasing migrations are
// applied (legacy features must keep working then, core/schema/schemaGuard.js): still atomic, no
// idempotency, no audit event.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { createUser, createProduct } = require("../../support/fixtures");
const { createReceivingService, createPurchasingTablesProbe } = require("../../../modules/purchasing/receiving/ReceivingService");
const { mountReceivingApps, receivableInvoice } = require("./helpers");
const { injectFault, clearFaults, snapshot } = require("./faults");

let db;
let app;
let admin;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await mountReceivingApps();
  await clearFaults(db.sequelize);
});
beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
  await createProduct(db, { sku: "TST-ROSE-100", quantity: 5 });
  await createProduct(db, { sku: "TST-CEDAR-50", quantity: 0 });
});
after(async () => {
  await clearFaults(db.sequelize);
  await app.close();
  await db.sequelize.close();
});

const LINES = [
  { sku: "TST-ROSE-100", quantity: 4, unitPrice: 41.5 },
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 18.25 },
];
const count = async (table) => Number((await db.sequelize.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);
const qty = async (sku) => Number((await db.sequelize.query("SELECT quantity FROM Products WHERE sku = ?", { replacements: [sku] }))[0][0].quantity);

test("input: an invalid invoice id or no usable row id is refused before any database work", async () => {
  const service = createReceivingService({ sequelize: db.sequelize });
  await assert.rejects(service.submitInboundRows({ invoiceId: "x", rowIds: [1] }), { status: 400, message: "Invalid invoice id" });
  await assert.rejects(service.submitInboundRows({ invoiceId: 1, rowIds: [] }), { status: 400, message: "Select at least one resolved row to inbound" });
  await assert.rejects(service.submitInboundRows({ invoiceId: 1 }), { status: 400 });
});

test("before the Purchasing migrations: receipts are atomic, without idempotency or audit event", async () => {
  const service = createReceivingService({ sequelize: db.sequelize, purchasingTablesPresent: async () => false });
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const rowIds = rows.map((r) => r.id);

  // A failure still rolls everything back.
  const before = await snapshot(db.sequelize);
  const remove = await injectFault(db.sequelize, "log", { when: "NEW.entityId LIKE 'INVTRACK-%'" });
  try {
    await assert.rejects(service.submitInboundRows({ invoiceId: invoice.id, rowIds, actor: admin.user, requestId: "pre-migration-0001" }), /injected fault: log/);
  } finally {
    await remove();
  }
  assert.deepEqual(await snapshot(db.sequelize), before);

  const result = await service.submitInboundRows({ invoiceId: invoice.id, rowIds, actor: admin.user, requestId: "pre-migration-0001" });
  assert.equal(result.replayed, false);
  assert.equal(result.rowCount, 2);
  assert.equal(await qty("TST-ROSE-100"), 9);
  assert.equal(await count("ProductVendorPrices"), 2);
  assert.equal(await count("purchasingRequests"), 0);
  assert.equal(await count("purchasingEvents"), 0);
  // Without idempotency a repeat gets the legacy answer: the rows are already received. Stock is unchanged.
  await assert.rejects(
    service.submitInboundRows({ invoiceId: invoice.id, rowIds, actor: admin.user, requestId: "pre-migration-0001" }),
    { status: 400, message: /must be resolved before inbounding/ }
  );
  assert.equal(await qty("TST-ROSE-100"), 9);

  const manual = await service.receiveManualInbound({ item: {}, sku: "TST-CEDAR-50", compositeSku: "MANUAL-1", quantity: 1, date: new Date(), actor: admin.user });
  assert.equal(manual.created, true);
  assert.equal(await count("purchasingEvents"), 0);
});

test("the tables probe: present in a migrated database; absent → false, one warning, re-checked after a minute", async () => {
  assert.equal(await createPurchasingTablesProbe(db.sequelize)(), true);

  let queries = 0;
  const warnings = [];
  const fake = {
    query: async () => {
      queries += 1;
      return [];
    },
  };
  const probe = createPurchasingTablesProbe(fake, { warn: (line) => warnings.push(line) });
  assert.equal(await probe(), false);
  assert.equal(await probe(), false);
  assert.equal(queries, 1, "cached for a minute");
  assert.equal(warnings.length, 1);
});
