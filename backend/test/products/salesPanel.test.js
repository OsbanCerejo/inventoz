"use strict";

// The product page's sales panel (GET /products/salesSummary/:sku). Its TikTok average used to count the scans and
// order lines of every shipment ever; it now counts only the shipments the SKU is in (speed fixes, group 1). The old
// query is kept here: the panel must give exactly its answer, for every kind of shipment.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");

const OLD_TIKTOK_AVERAGE = `SELECT AVG(CASE WHEN sc.tsi_count >= sc.scan_count THEN tss.soldPrice END) AS avg
  FROM tiktokShipmentScans tss
  JOIN (
    SELECT s.tiktokShowId, s.importId, s.shipmentId, s.scan_count, COALESCE(i.tsi_count, 1) AS tsi_count
    FROM (
      SELECT tiktokShowId, importId, shipmentId, COUNT(*) AS scan_count
      FROM tiktokShipmentScans
      WHERE result = 'matched' AND productSku IS NOT NULL AND productSku <> ''
        AND previousQuantity IS NOT NULL AND newQuantity = previousQuantity - 1
      GROUP BY tiktokShowId, importId, shipmentId
    ) s
    LEFT JOIN (
      SELECT tiktokShowId, importId, shipmentId, COUNT(*) AS tsi_count
      FROM tiktokShipmentItems GROUP BY tiktokShowId, importId, shipmentId
    ) i ON i.tiktokShowId = s.tiktokShowId AND i.importId = s.importId AND i.shipmentId = s.shipmentId
  ) sc ON sc.tiktokShowId = tss.tiktokShowId AND sc.importId = tss.importId AND sc.shipmentId = tss.shipmentId
  WHERE tss.result = 'matched' AND tss.productSku = :sku AND tss.soldPrice IS NOT NULL AND tss.soldPrice > 0
    AND tss.previousQuantity IS NOT NULL AND tss.newQuantity = tss.previousQuantity - 1`;

let db;
let app;
let token;
let shows;
let imports;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => a.use("/products", require("../../routes/Products")));
  token = (await createUser(db, { role: "admin" })).token;
  shows = [await db.TikTokShow.create({ name: "Show A" }), await db.TikTokShow.create({ name: "Show B" })];
  imports = [];
  for (const show of shows) {
    // eslint-disable-next-line no-await-in-loop
    imports.push(await db.TikTokShipmentImport.create({ tiktokShowId: show.id, fileName: "orders.csv" }));
  }
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const scan = (show, shipmentId, productSku, soldPrice, over = {}) =>
  db.TikTokShipmentScan.create({
    tiktokShowId: shows[show].id,
    importId: imports[show].id,
    shipmentId,
    tracking: `TR-${shipmentId}`,
    scannedValue: productSku || "x",
    productSku,
    previousQuantity: 10,
    newQuantity: 9,
    soldPrice,
    scanType: "item",
    result: "matched",
    ...over,
  });
const line = (show, shipmentId) =>
  db.TikTokShipmentItem.create({ tiktokShowId: shows[show].id, importId: imports[show].id, shipmentId, tracking: `TR-${shipmentId}` });

const panel = async (sku) => {
  const r = await app.request("GET", `/products/salesSummary/${encodeURIComponent(sku)}`, { token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const oldAverage = async (sku) => {
  const [[row]] = await db.sequelize.query(OLD_TIKTOK_AVERAGE, { replacements: { sku } });
  return row.avg === null ? null : Number(Number(row.avg).toFixed(2));
};

test("every kind of shipment gives the old query's answer", async () => {
  // Two order lines, two scans: both count.
  await line(0, "S1"); await line(0, "S1");
  await scan(0, "S1", "TST-A", 20); await scan(0, "S1", "TST-B", 30);
  // A bundle: one order line, three scans. Left out for every SKU in it.
  await line(0, "S2");
  await scan(0, "S2", "TST-A", 99); await scan(0, "S2", "TST-B", 99); await scan(0, "S2", "TST-C", 99);
  // No order lines at all: one scan counts, two don't.
  await scan(0, "S3", "TST-A", 41.35);
  await scan(0, "S4", "TST-A", 77); await scan(0, "S4", "TST-B", 77);
  // The same shipment number in another show: counted apart.
  await line(1, "S2"); await line(1, "S2"); await line(1, "S2");
  await scan(1, "S2", "TST-A", 12.5);
  // Scans that don't count themselves, and don't make a bundle either.
  await line(1, "S5");
  await scan(1, "S5", "TST-A", 18);
  await scan(1, "S5", "TST-A", 500, { result: "duplicate" });
  await scan(1, "S5", "TST-B", 500, { previousQuantity: null, newQuantity: null });
  await scan(1, "S5", "TST-B", 500, { newQuantity: 10 });
  await scan(1, "S5", null, 500);
  await scan(1, "S5", "", 500);
  // No price or a zero price: not averaged, but the scan still counts towards a bundle.
  await line(1, "S6");
  await scan(1, "S6", "TST-A", 60); await scan(1, "S6", "TST-D", null);
  await line(1, "S7"); await line(1, "S7");
  await scan(1, "S7", "TST-D", 0); await scan(1, "S7", "TST-D", 33);
  // No import number or no shipment number: never counted.
  await scan(1, "S8", "TST-A", 700, { importId: null });
  await scan(1, null, "TST-A", 700);

  const expected = { "TST-A": 22.96, "TST-B": 30, "TST-C": null, "TST-D": 33, "TST-NONE": null };
  for (const [sku, avg] of Object.entries(expected)) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await oldAverage(sku), avg, `the old query for ${sku}`);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await panel(sku)).avgPrice.tiktok, avg, sku);
  }
  // SKUs are compared without upper or lower case, as before.
  assert.equal(await oldAverage("tst-a"), 22.96);
  assert.equal((await panel("tst-a")).avgPrice.tiktok, 22.96);
});

test("1,500 made-up scans: the same average for every SKU", async () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const scans = [];
  const lines = [];
  for (let i = 0; i < 1500; i += 1) {
    const show = rnd(2);
    const shipmentId = `R${rnd(420)}`;
    scans.push({
      tiktokShowId: shows[show].id,
      importId: rnd(40) === 0 ? null : imports[show].id,
      shipmentId: rnd(50) === 0 ? null : shipmentId,
      tracking: `TR-${shipmentId}`,
      scannedValue: "x",
      productSku: rnd(25) === 0 ? null : `RND-${rnd(60)}`,
      previousQuantity: rnd(20) === 0 ? null : 8,
      newQuantity: rnd(15) === 0 ? 8 : 7,
      soldPrice: rnd(18) === 0 ? null : rnd(9000) / 100,
      scanType: "item",
      result: rnd(12) === 0 ? "unexpected" : "matched",
    });
    if (rnd(10) < 7) lines.push({ tiktokShowId: shows[show].id, importId: imports[show].id, shipmentId, tracking: `TR-${shipmentId}` });
  }
  await db.TikTokShipmentScan.bulkCreate(scans);
  await db.TikTokShipmentItem.bulkCreate(lines);
  let withPrice = 0;
  for (let i = 0; i < 60; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const old = await oldAverage(`RND-${i}`);
    if (old !== null) withPrice += 1;
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await panel(`RND-${i}`)).avgPrice.tiktok, old, `RND-${i}`);
  }
  assert.ok(withPrice > 40, `only ${withPrice} SKUs had an average`);
});

test("the rest of the panel is unchanged", async () => {
  const now = new Date();
  await db.SkuSalesSummary.create({ sku: "TST-A", platform: "tiktok", year: now.getFullYear(), month: now.getMonth() + 1, qty: 12, updatedAt: now });
  const body = await panel("TST-A");
  assert.deepEqual(Object.keys(body), ["months", "tiktok", "whatnot", "ebay", "walmart", "avgPrice"]);
  assert.equal(body.months.length, 6);
  assert.deepEqual(body.tiktok, [0, 0, 0, 0, 0, 12]);
});
