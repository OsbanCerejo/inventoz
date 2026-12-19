"use strict";

// Closing a package on the TikTok and Whatnot packing screens: the stock goes down once per scan, also when two packers
// close packages with the same products at the same moment, or when MySQL breaks one of them off (a deadlock).

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");
const { installAsyncErrors, answerAsyncErrors } = require("../../core/http/asyncErrors");

const X = "DIO-FR-SE-00001";
const Y = "DIO-FR-SE-00002";
const SCREENS = [
  { name: "TikTok", path: "/tiktok", showId: "tiktokShowId", Show: "TikTokShow", Import: "TikTokShipmentImport", Item: "TikTokShipmentItem", Scan: "TikTokShipmentScan" },
  { name: "Whatnot", path: "/whatnot", showId: "whatnotShowId", Show: "WhatnotShow", Import: "WhatnotShipmentImport", Item: "WhatnotShipmentItem", Scan: "WhatnotShipmentScan" },
];

let db;
let app;
let anna;
let ben;
let loggedErrors;
const realError = console.error;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  // As index.js does it: a request that fails unexpectedly gets an answer instead of stopping the server.
  installAsyncErrors();
  app = await startApp((a) => {
    a.use("/tiktok", require("../../routes/tiktokFulfillment"));
    a.use("/whatnot", require("../../routes/whatnotFulfillment"));
    a.use(answerAsyncErrors);
  });
});
after(async () => {
  console.error = realError;
  await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  anna = await createUser(db, { role: "admin" });
  ben = await createUser(db, { role: "admin" });
  loggedErrors = [];
  console.error = (...args) => loggedErrors.push(args.map((a) => a?.message || String(a)).join(" "));
});

const openShow = async (s) => {
  await db[s.Show].create({ id: 1, name: "Friday show" });
  await db[s.Import].create({ id: 1, [s.showId]: 1, fileName: "show.csv", isActive: true });
};

/** A package that is ready to be closed: one order per SKU, each with its product scanned, in this order. */
const pack = async (s, number, skus) => {
  const base = { [s.showId]: 1, importId: 1, shipmentId: `SHIP-${number}`, tracking: String(number) };
  for (const [i, sku] of skus.entries()) {
    const sticker = `${number}${i}`;
    await db[s.Item].create({ ...base, stickerNumber: sticker, isAuctionItem: true, expectedQty: 1, scannedQty: 1, status: "ready" });
    await db[s.Scan].create({ ...base, scanType: "item", result: "matched", scannedValue: sku, productSku: sku, auctionStickerNumber: sticker, createdAt: new Date(Date.UTC(2026, 11, 18, 10, 0, i)) });
  }
  return base.tracking;
};
const close = (s, who, tracking) => app.request("POST", `${s.path}/close-shipment`, { token: who.token, body: { showId: 1, tracking } });
const stock = async (sku) => Number((await db.Products.findOne({ where: { sku }, raw: true })).quantity);
const scans = async (s, where = {}) =>
  (await db[s.Scan].findAll({ where, order: [["id", "ASC"]], raw: true })).map((r) => [r.productSku, r.previousQuantity, r.newQuantity]);
const closedItems = (s, number) => db[s.Item].count({ where: { shipmentId: `SHIP-${number}`, status: "completed", closedBy: [String(anna.user.id), String(ben.user.id)] } });

/** Waits until someone else holds this product (a try from another connection is refused at once). */
const untilHeld = async (sku) => {
  for (let i = 0; i < 400; i += 1) {
    const held = await db.sequelize
      .transaction((t) => db.sequelize.query("SELECT sku FROM Products WHERE sku = ? FOR UPDATE NOWAIT", { replacements: [sku], transaction: t }))
      .then(() => false, (e) => e.original?.errno === 3572);
    if (held) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Nobody took ${sku}`);
};

for (const s of SCREENS) {
  test(`${s.name}: closing a package takes one off the stock per scan, in the order of the scans`, async () => {
    await openShow(s);
    await createProduct(db, { sku: X, quantity: 10 });
    await createProduct(db, { sku: Y, quantity: 5 });
    const tracking = await pack(s, 1000000001, [Y, X, Y]);
    const answer = await close(s, anna, tracking);
    assert.deepEqual([answer.status, answer.body.success, answer.body.message], [200, true, "Shipment closed successfully."]);
    assert.deepEqual([await stock(X), await stock(Y)], [9, 3]);
    assert.deepEqual(await scans(s), [[Y, 5, 4], [X, 10, 9], [Y, 4, 3]]);
    assert.equal(await closedItems(s, 1000000001), 3);
    const again = await close(s, anna, tracking);
    assert.equal(again.status, 409, "a closed package is not closed twice");
    assert.deepEqual([await stock(X), await stock(Y)], [9, 3]);
  });

  test(`${s.name}: a product that no longer exists is named, and nothing is taken off the stock`, async () => {
    await openShow(s);
    await createProduct(db, { sku: X, quantity: 10 });
    const tracking = await pack(s, 1000000001, [X, "GONE-2", "GONE-1"]);
    const answer = await close(s, anna, tracking);
    assert.equal(answer.status, 400);
    assert.equal(answer.body.error, "Cannot close shipment because SKU GONE-2 no longer exists in Products.");
    assert.equal(await stock(X), 10);
    assert.deepEqual(await scans(s), [[X, null, null], ["GONE-2", null, null], ["GONE-1", null, null]]);
  });

  test(`${s.name}: two packers close packages with the same two products, scanned in opposite order, at the same moment`, async () => {
    await openShow(s);
    await createProduct(db, { sku: X, quantity: 1000 });
    await createProduct(db, { sku: Y, quantity: 500 });
    const rounds = 25;
    const refused = [];
    for (let n = 0; n < rounds; n += 1) {
      const a = await pack(s, 2000000000 + n, [X, Y]);
      const b = await pack(s, 3000000000 + n, [Y, X]);
      const answers = await Promise.all([close(s, anna, a), close(s, ben, b)]);
      refused.push(...answers.filter((r) => r.status !== 200).map((r) => `${r.status} ${r.body?.error}`));
    }
    assert.deepEqual(refused, [], `${refused.length} of ${rounds * 2} packages were refused`);
    assert.deepEqual([await stock(X), await stock(Y)], [1000 - rounds * 2, 500 - rounds * 2]);
    for (const [sku, start] of [[X, 1000], [Y, 500]]) {
      const steps = (await scans(s, { productSku: sku })).map(([, from, to]) => [from, to]).sort((p, q) => q[0] - p[0]);
      assert.deepEqual(steps, Array.from({ length: rounds * 2 }, (_, i) => [start - i, start - i - 1]), "every scan has its own step");
    }
  });

  test(`${s.name}: when MySQL breaks the closing off, it is done again, and the stock goes down once`, async () => {
    await openShow(s);
    await createProduct(db, { sku: X, quantity: 10 });
    await createProduct(db, { sku: Y, quantity: 5 });
    for (let i = 0; i < 60; i += 1) await createProduct(db, { sku: `ZZ-${i}`, quantity: 1 });
    const tracking = await pack(s, 1000000001, [X, Y]);
    // Someone else has Y and wants X, while the packer has X and wants Y. They changed more rows, so MySQL breaks off
    // the packer.
    const other = await db.sequelize.transaction();
    let answer;
    try {
      await db.sequelize.query("UPDATE Products SET quantity = 2 WHERE sku LIKE 'ZZ-%'", { transaction: other });
      await db.sequelize.query("UPDATE Products SET quantity = 4 WHERE sku = ?", { replacements: [Y], transaction: other });
      const closing = close(s, anna, tracking);
      await untilHeld(X);
      await db.sequelize.query("UPDATE Products SET quantity = 9 WHERE sku = ?", { replacements: [X], transaction: other });
      await other.commit();
      answer = await closing;
    } finally {
      if (!other.finished) await other.rollback();
    }
    assert.deepEqual([answer.status, answer.body.error], [200, undefined]);
    assert.deepEqual([await stock(X), await stock(Y)], [8, 3]);
    assert.deepEqual(await scans(s), [[X, 9, 8], [Y, 4, 3]], "from the stock the other one left");
    assert.equal(await closedItems(s, 1000000001), 2);
  });

  test(`${s.name}: a link that can't be removed because MySQL broke it off gets its own answer, and the log has the reason`, async () => {
    await openShow(s);
    await createProduct(db, { sku: X, quantity: 10 });
    const tracking = await pack(s, 1000000001, [X]);
    for (let i = 0; i < 60; i += 1) await createProduct(db, { sku: `ZZ-${i}`, quantity: 1 });
    const [scan] = await db[s.Scan].findAll();
    const [item] = await db[s.Item].findAll();
    const other = await db.sequelize.transaction();
    let answer;
    try {
      await db.sequelize.query("UPDATE Products SET quantity = 2 WHERE sku LIKE 'ZZ-%'", { transaction: other });
      await db[s.Scan].findByPk(scan.id, { transaction: other, lock: other.LOCK.UPDATE });
      const removing = app.request("POST", `${s.path}/delete-link`, { token: anna.token, body: { showId: 1, tracking, auctionStickerNumber: scan.auctionStickerNumber, sku: X, scanId: scan.id } });
      for (let held = false; !held; ) {
        held = await db.sequelize
          .transaction((t) => db.sequelize.query(`SELECT id FROM ${db[s.Item].tableName} WHERE id = ? FOR UPDATE NOWAIT`, { replacements: [item.id], transaction: t }))
          .then(() => false, (e) => e.original?.errno === 3572);
      }
      await db[s.Item].findByPk(item.id, { transaction: other, lock: other.LOCK.UPDATE });
      await other.commit();
      answer = await removing;
    } finally {
      if (!other.finished) await other.rollback();
    }
    assert.deepEqual([answer.status, answer.body.error], [500, "Failed to delete linked product from shipment context"]);
    assert.ok(loggedErrors.some((line) => /Deadlock found/.test(line)), `logged: ${loggedErrors.join(" | ")}`);
    assert.deepEqual(await scans(s), [[X, null, null]]);
  });
}
