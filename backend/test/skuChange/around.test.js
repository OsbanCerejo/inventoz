"use strict";

// Change a SKU everywhere: what surrounds a change. Purchasing's locked history, the nightly totals, packages still being
// packed, late rows, who may use it, and the check with Listing Management.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");
const { call } = require("../security/helpers");
const { createSkuChange, createSkuChangeService, createLinkedProducts } = require("../../modules/skuChange");
const { allPlaces } = require("../../modules/skuChange/places");
const schemaGuard = require("../../core/schema/schemaGuard");
const summaryRuns = require("../../core/summaryRuns");
const migration = require("../../migrations/20261218_skuchange_010_tables");
const { columnsOf, dump, insertRow } = require("./helpers");

const OLD = "DIO-FR-US-00012";
const NEW = "DIO-FR-SE-00077";
const OTHER = "DIO-FR-US-00013";
const REASON = "Wrong condition in the SKU";
const quiet = { log: () => {}, error: () => {} };
const linked = { knownOf: async () => new Set() };

let db;
let tables;
let service;
let followUp;
let rid = 0;
const requestId = () => `sku-around-${Date.now()}-${(rid += 1)}`;
const sqlTime = (date) => date.toISOString().slice(0, 19).replace("T", " ");

const q = async (sql, replacements = {}) => (await db.sequelize.query(sql, { replacements }))[0];
const one = async (sql, replacements) => (await q(sql, replacements))[0];
const product = (sku) => createProduct(db, { sku, quantity: 14, brand: "Dior", itemName: "Sauvage" });
const change = (from, to) => service.change({ changes: [{ from, to }], reason: REASON, stepsDone: true }, null, requestId());
const refused = (promise, code) => assert.rejects(promise, (e) => assert.equal(e.code, code, `${e.code}: ${e.message}`) === undefined);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await schemaGuard.check(db.sequelize, { models: db });
  tables = await columnsOf(db);
  ({ service, followUp } = createSkuChange({ sequelize: db.sequelize, linked, jobs: false, log: quiet }));
});
after(async () => {
  await require("../../utils/reportsDb").close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const PRIVATE = ["skuchanges"];
const mentions = (copy, sku) => Object.entries(copy).flatMap(([t, rows]) => rows.filter((r) => r.toLowerCase().includes(sku.toLowerCase())).map((r) => `${t}: ${r.slice(0, 300)}`));

test("Purchasing's history stays locked for everyone else, and a running change can only change the text", async () => {
  await product(OLD);
  await insertRow(db, "purchasingEvents", { action: "invoice.created", entityType: "product", entityId: OLD, afterJson: `{"sku": "${OLD}"}` }, tables);
  const { id } = await one("SELECT MAX(id) AS id FROM purchasingEvents");
  const edit = () => q("UPDATE purchasingEvents SET entityId = 'x' WHERE id = :id", { id });
  await assert.rejects(edit(), /append-only/);
  await change(OLD, NEW);
  assert.equal((await one("SELECT entityId FROM purchasingEvents WHERE id = :id", { id })).entityId, NEW);
  await assert.rejects(edit(), /append-only/, "it closed again");
  await assert.rejects(q("DELETE FROM purchasingEvents WHERE id = :id", { id }), /append-only/);

  const whileRunning = (sql, connection = "CONNECTION_ID()") =>
    db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(`UPDATE skuChanges SET status = 'running', connectionId = ${connection}`, { transaction });
      await db.sequelize.query(sql, { transaction });
    });
  for (const set of ["action = 'x'", "userId = 5", "occurredAt = NOW()", "invoiceId = 3", "vendorId = 3", "requestId = 'abc'", "entityType = 'y'", "id = id + 100"]) {
    await assert.rejects(whileRunning(`UPDATE purchasingEvents SET ${set} WHERE id = ${id}`), /append-only/, set);
  }
  await assert.rejects(whileRunning(`UPDATE purchasingEvents SET entityId = 'x' WHERE id = ${id}`, "CONNECTION_ID() + 1"), /append-only/, "another connection's change");
  await assert.rejects(whileRunning(`DELETE FROM purchasingEvents WHERE id = ${id}`), /append-only/, "never deleted");
  assert.deepEqual(await q("SELECT status, connectionId FROM skuChanges"), [{ status: "done", connectionId: null }]);
  // The lock names every column that may not change, so a new column can't slip through unnoticed.
  const open = ["entityId", "beforeJson", "afterJson", "reason"];
  assert.deepEqual(tables.get("purchasingevents").map((c) => c.c).filter((c) => !open.includes(c)).sort(), [...migration.FIXED].sort());
});

test("the database change can be taken back while no SKU was changed, and not after", async () => {
  const queryInterface = db.sequelize.getQueryInterface();
  await insertRow(db, "purchasingEvents", { action: "a", entityType: "b", entityId: "c" }, tables);
  await migration.down(queryInterface);
  await assert.rejects(q("UPDATE purchasingEvents SET entityId = 'x'"), /append-only/, "the lock of before is back");
  await migration.up(queryInterface);
  await assert.rejects(q("UPDATE purchasingEvents SET entityId = 'x'"), /append-only/);
  await migration.up(queryInterface);
  await product(OLD);
  await change(OLD, NEW);
  await assert.rejects(migration.down(queryInterface), /Not dropping it/);
});

test("a change waits for the nightly totals, and gives up with a clear message when they take too long", async () => {
  await product(OLD);
  let finish;
  summaryRuns.track("test", new Promise((r) => (finish = r)));
  const impatient = createSkuChangeService({ sequelize: db.sequelize, linked, summaries: { settled: () => summaryRuns.settled(50) }, log: quiet });
  await refused(impatient.change({ changes: [{ from: OLD, to: NEW }], reason: REASON, stepsDone: true }, null, requestId()), "summaries_running");
  const waiting = change(OLD, NEW);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(await db.Products.findByPk(OLD), "nothing yet");
  finish();
  await waiting;
  assert.ok(await db.Products.findByPk(NEW));
  assert.deepEqual(summaryRuns.running(), []);
});

test("the nightly sales totals and the TikTok totals agree with the new SKU at once and after the night", async () => {
  await product(OLD);
  const at = { createdAt: "2026-05-04 03:02:01", updatedAt: "2026-05-04 03:02:01" };
  const pkg = { tiktokShowId: 1, importId: 1, shipmentId: "S1", ...at };
  await insertRow(db, "tiktokShipmentScans", { ...pkg, productSku: OLD, scannedValue: OLD, auctionStickerNumber: "A1-5", previousQuantity: 5, newQuantity: 4, result: "matched", scanType: "item" }, tables);
  await insertRow(db, "tiktokShipmentItems", { ...pkg, stickerNumber: "A1-5", status: "completed", closedAt: "2026-05-05 10:00:00" }, tables);
  const cron = require("node-cron");
  const { schedule } = cron;
  cron.schedule = () => ({}); // the file schedules its job when it is loaded
  const { aggregateSalesSummary } = require("../../cron/salesSummary");
  cron.schedule = schedule;
  const tiktok = require("../../Services/TikTokAnalyticsSummary");
  const { log } = console;
  console.log = () => {};
  try {
    const totals = async () => ({ month: await q("SELECT sku, platform, year, month, qty FROM skuSalesSummary"), units: await q("SELECT scanId, productSku FROM tiktokAnalyticsUnits") });
    await aggregateSalesSummary();
    await tiktok.rebuildNow("test");
    const before = await totals();
    assert.deepEqual([before.month.length, before.units.length], [1, 1]);
    await change(OLD, NEW);
    const after = await totals();
    assert.deepEqual(after, JSON.parse(JSON.stringify(before).split(OLD).join(NEW)));
    await aggregateSalesSummary();
    await tiktok.rebuildNow("test");
    assert.deepEqual(await totals(), after);
    assert.deepEqual(summaryRuns.running(), []);
  } finally {
    console.log = log;
  }
});

test("the sticker of a package still being packed stays until it is packed; then the follow-up changes it", async () => {
  await product(OLD);
  const recently = sqlTime(new Date(Date.now() - 2 * 864e5));
  const pkg = { tiktokShowId: 1, importId: 2, shipmentId: "SHIP-1", createdAt: recently, updatedAt: recently };
  await insertRow(db, "tiktokShipmentItems", { ...pkg, stickerNumber: OLD, status: "in_progress", rawOrderData: `{"Seller SKU": "${OLD}"}` }, tables);
  await insertRow(db, "tiktokShipmentScans", { ...pkg, productSku: OLD, scannedValue: OLD, auctionStickerNumber: OLD, message: `Linked product ${OLD} to item #${OLD}.`, result: "matched" }, tables);
  await insertRow(db, "tiktokShipmentItems", { ...pkg, shipmentId: "SHIP-2", stickerNumber: OLD, status: "completed" }, tables);
  await insertRow(db, "tiktokShipmentScans", { ...pkg, shipmentId: "SHIP-2", productSku: OLD, scannedValue: OLD, auctionStickerNumber: OLD }, tables);
  const seen = await service.preview({ changes: [{ from: OLD, to: NEW }] });
  assert.equal(seen.changes[0].keptStickers, 1);
  const { changes } = await change(OLD, NEW);
  const items = async () => (await q("SELECT stickerNumber FROM tiktokShipmentItems ORDER BY shipmentId")).map((r) => r.stickerNumber);
  const scans = async () => (await q("SELECT auctionStickerNumber, productSku FROM tiktokShipmentScans ORDER BY shipmentId")).map((r) => [r.auctionStickerNumber, r.productSku]);
  assert.deepEqual(await items(), [OLD, NEW]);
  assert.deepEqual(await scans(), [[OLD, NEW], [NEW, NEW]], "an item and its scan keep the same sticker, or the package can't be closed");
  const left = await service.left(changes[0].id);
  assert.deepEqual([left.left, left.stickers], [[], 1]);

  await followUp.run();
  assert.deepEqual(await items(), [OLD, NEW], "still being packed");
  await q("UPDATE tiktokShipmentItems SET closedAt = NOW(), status = 'completed' WHERE shipmentId = 'SHIP-1'");
  await followUp.run();
  assert.deepEqual(await items(), [NEW, NEW]);
  assert.deepEqual(await scans(), [[NEW, NEW], [NEW, NEW]]);
  assert.equal((await service.left(changes[0].id)).stickers, 0);

  await insertRow(db, "tiktokShipmentItems", { ...pkg, shipmentId: "SHIP-3", stickerNumber: NEW, status: "ready" }, tables);
  await product(OTHER);
  await refused(service.change({ changes: [{ from: NEW, to: OTHER }, { from: OTHER, to: NEW }], reason: REASON, stepsDone: true }, null, requestId()), "open_packages");
});

test("late rows of the old SKU get the new one; a SKU that a product has again is left alone", async () => {
  await product(OLD);
  const { changes } = await change(OLD, NEW);
  const now = sqlTime(new Date());
  // As they arrive: new rows with today's date, in the places that can still get the old SKU.
  for (const p of allPlaces().filter((x) => !["ProductDetails", "Listings", "product_fragrance_notes", "Products"].includes(x.table))) {
    const values = Object.fromEntries(
      Object.entries(p.fields)
        .filter(([, f]) => f.kind !== "typed")
        .map(([c, f]) => [c, { json: `{"sku": "${OLD}"}`, textJson: `{"m":"${OLD}"}` }[f.kind] || OLD])
    );
    if (!Object.keys(values).length) continue;
    if (p.recent) values[p.recent] = now;
    if (/ShipmentItems$/.test(p.table)) Object.assign(values, { status: "completed", closedAt: now });
    await insertRow(db, p.table, values, tables);
  }
  await insertRow(db, "whatnotLogs", { barcode: `3614272${OLD}`, createdAt: now }, tables);
  const before = await dump(db, { skip: ["skusalessummary", ...PRIVATE] });
  assert.ok(mentions(before, OLD).length > 20, "the test data covers the list");
  const result = await followUp.run({ ids: [changes[0].id] });
  assert.equal(result.failed, 0);
  const after = await dump(db, { skip: PRIVATE });
  assert.deepEqual(mentions(after, OLD), []);
  for (const t of Object.keys(before)) assert.deepEqual(after[t], before[t].map((r) => r.split(OLD).join(NEW)).sort(), t);
  assert.equal(after.skusalessummary, undefined, "its old totals go; the sales are added up again that night");
  assert.ok(result.moved > 20);
  assert.equal((await service.recent()).changes[0].lateRows, result.moved);
  assert.deepEqual(await followUp.run(), { changes: 1, moved: 0, failed: 0 });

  await product(OLD);
  await insertRow(db, "marketplaceSales", { sku: OLD, createdAt: now }, tables);
  assert.deepEqual(await followUp.run(), { changes: 0, moved: 0, failed: 0 });
  assert.equal((await one("SELECT COUNT(*) AS n FROM marketplaceSales WHERE sku = :s", { s: OLD })).n, 1);
});

test("an order that comes in with the old SKU later: its item and its scans get the new one together, once it is packed", async () => {
  await product(OLD);
  const { changes } = await change(OLD, NEW);
  const DAY = 864e5;
  let today = Date.now();
  const { service: later, followUp: nightly } = createSkuChange({ sequelize: db.sequelize, linked, jobs: false, log: quiet, now: () => new Date(today) });
  assert.ok(later);
  const at = (t) => ({ createdAt: sqlTime(new Date(t)), updatedAt: sqlTime(new Date(t)) });
  const pkg = { tiktokShowId: 1, importId: 9, shipmentId: "LATE" };
  await insertRow(db, "tiktokShipmentItems", { ...pkg, stickerNumber: OLD, status: "ready", ...at(today) }, tables);
  await insertRow(db, "tiktokShipmentScans", { ...pkg, productSku: null, scannedValue: OLD, auctionStickerNumber: OLD, result: "matched", ...at(today + DAY) }, tables);
  for (let night = 1; night <= 9; night += 1) {
    today += DAY;
    await nightly.run();
  }
  const both = async () => [(await one("SELECT stickerNumber AS v FROM tiktokShipmentItems")).v, (await one("SELECT auctionStickerNumber AS v FROM tiktokShipmentScans")).v];
  assert.deepEqual(await both(), [OLD, OLD]);
  assert.equal((await one("SELECT keptStickers AS n FROM skuChanges WHERE id = :id", { id: changes[0].id })).n, 1);
  await q("UPDATE tiktokShipmentItems SET closedAt = NOW(), status = 'completed'");
  today += DAY;
  await nightly.run();
  assert.deepEqual(await both(), [NEW, NEW]);
  assert.equal((await one("SELECT keptStickers AS n FROM skuChanges WHERE id = :id", { id: changes[0].id })).n, 0);
});

test("late rows follow a SKU that changed twice, and one that can't move doesn't stop the others", async () => {
  const [A, B, C] = ["DIO-FR-SE-00001", "DIO-FR-SE-00002", "DIO-FR-SE-00003"];
  await product(A);
  await change(A, B);
  await change(B, C);
  const now = sqlTime(new Date());
  await insertRow(db, "marketplaceSales", { sku: A, createdAt: now }, tables);
  await insertRow(db, "Inbounds", { sku: C, compositeSku: `${C}-9-3-2026-a`, date: now }, tables);
  await insertRow(db, "Inbounds", { sku: B, compositeSku: `${B}-9-3-2026-a`, date: now }, tables);
  await insertRow(db, "whatnotLogs", { sku: B, barcode: B, createdAt: now }, tables);
  const result = await followUp.run();
  assert.equal(result.failed, 0);
  assert.deepEqual(await q("SELECT sku FROM marketplaceSales"), [{ sku: C }]);
  assert.deepEqual(await q("SELECT sku, barcode FROM whatnotLogs"), [{ sku: C, barcode: C }]);
  assert.equal((await one("SELECT COUNT(*) AS n FROM Inbounds WHERE sku = :s", { s: B })).n, 1, "that stock-in number exists already");
  assert.equal((await one("SELECT COUNT(*) AS n FROM skuChanges WHERE status <> 'done' OR connectionId IS NOT NULL")).n, 0);
});

test("the nightly job does nothing before the database change, and never throws", async () => {
  const cron = require("node-cron");
  const { schedule } = cron;
  const planned = [];
  cron.schedule = (...args) => planned.push(args);
  const job = require("../../cron/skuChangeFollowUp");
  cron.schedule = schedule;
  assert.deepEqual([planned[0][0], planned[0][2]], ["45 1 * * *", { timezone: "America/New_York" }]);
  assert.deepEqual(await job.runOnce({ log: quiet, schema: () => ({ ok: false }), followUp: { run: () => assert.fail("must not run") } }), { skipped: "schema_not_current" });
  assert.deepEqual(await job.runOnce({ log: quiet, schema: () => ({ ok: true }), followUp: { run: async () => ({ moved: 3 }) } }), { moved: 3 });
  assert.deepEqual(await job.runOnce({ log: quiet, schema: () => ({ ok: true }), followUp: { run: async () => Promise.reject(new Error("no")) } }), { error: "no" });
});

test("only the owner: admins and staff are refused, and without Listing Management's answer nothing changes", async () => {
  const errorLog = console.error;
  console.error = () => {};
  const app = await startApp((a) => a.use("/sku-changes", require("../../routes/SkuChange")));
  try {
    const owner = await createUser(db, { role: "admin" });
    const admin = await createUser(db, { role: "admin" });
    const staff = await createUser(db, { role: "listing" });
    await q("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { id: owner.user.id });
    await product(OLD);
    for (const [method, path] of [["GET", "/sku-changes"], ["POST", "/sku-changes/check"], ["POST", "/sku-changes/preview"], ["POST", "/sku-changes"], ["GET", "/sku-changes/1/left"]]) {
      const body = method === "POST" ? { body: {} } : {};
      for (const who of [admin, staff]) assert.equal((await call(app, method, path, { token: who.token, ...body })).status, 403, `${method} ${path}`);
      assert.equal((await call(app, method, path, body)).status, 401, `${method} ${path} signed out`);
    }
    const list = await call(app, "GET", "/sku-changes", { token: owner.token });
    assert.deepEqual([list.status, list.body], [200, { changes: [] }]);
    const res = await call(app, "POST", "/sku-changes", { token: owner.token, body: { changes: [{ from: OLD, to: NEW }], reason: REASON, stepsDone: true, requestId: requestId() } });
    assert.deepEqual([res.status, res.body.code], [409, "linked_unreadable"]);
    assert.ok(await db.Products.findByPk(OLD));
    const bad = await call(app, "POST", "/sku-changes", { token: owner.token, body: { changes: [{ from: OLD, to: NEW }], requestId: requestId() } });
    assert.deepEqual([bad.status, bad.body.code, bad.body.field], [400, "reason_missing", "reason"]);
    schemaGuard.setReportForTests({ ok: false, pending: ["x"], missingTables: [], unknownApplied: [] });
    assert.equal((await call(app, "GET", "/sku-changes", { token: owner.token })).status, 503, "before the database change");
  } finally {
    await schemaGuard.check(db.sequelize, { models: db });
    console.error = errorLog;
    await app.close();
  }
});

test("the check with Listing Management: linked products are found, whatever the capitals; 'off' is for an Inventoz without it", async () => {
  const name = `${db.sequelize.config.database.replace(/_test$/, "")}_lm_test`;
  await q(`DROP DATABASE IF EXISTS \`${name}\``);
  await q(`CREATE DATABASE \`${name}\``);
  const using = (database) => createLinkedProducts({ sequelize: db.sequelize, database, log: quiet });
  try {
    await q(`CREATE TABLE \`${name}\`.managed_products (sku VARCHAR(255) NOT NULL PRIMARY KEY) COLLATE utf8mb4_unicode_ci`);
    await q(`INSERT INTO \`${name}\`.managed_products VALUES ('dio-FR-US-00012')`);
    assert.deepEqual([...(await using(name).knownOf([OLD, OTHER]))], [OLD]);
    await refused(using("no_such_database").knownOf([OLD]), "linked_unreadable");
    await refused(using("x`; DROP").knownOf([OLD]), "linked_unreadable");
    assert.equal((await using("off").knownOf([OLD])).size, 0);
  } finally {
    await q(`DROP DATABASE IF EXISTS \`${name}\``);
  }
});
