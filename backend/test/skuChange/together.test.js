"use strict";

// Change a SKU everywhere: what happens when others are working at the same moment, and going back to the SKU a product
// had before. A change must never make someone else's work fail: it lets go of everything and tries again.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createProduct } = require("../support/fixtures");
const { createSkuChange } = require("../../modules/skuChange");
const { columnsOf, dump, insertRow, seedEverywhere } = require("./helpers");

const OLD = "DIO-FR-US-00012";
const NEW = "DIO-FR-SE-00077";
const OTHER = "DIO-FR-US-00013";
const LOCK = "inventoz_sku_change";
const REASON = "Wrong condition in the SKU";
const quiet = { log: () => {}, error: () => {} };
const linked = { knownOf: async () => new Set() };
const PRIVATE = ["skuchanges"];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

let db;
let tables;
let service;
let followUp;
let rid = 0;
const requestId = () => `sku-together-${Date.now()}-${(rid += 1)}`;
const q = async (sql, replacements = {}, transaction = null) => (await db.sequelize.query(sql, { replacements, transaction }))[0];
const one = async (sql, replacements, transaction) => (await q(sql, replacements, transaction))[0];
const product = (sku, extra = {}) => createProduct(db, { sku, quantity: 14, brand: "Dior", itemName: "Sauvage", ...extra });
const body = (...pairs) => ({ changes: pairs.map(([from, to]) => ({ from, to })), reason: REASON, stepsDone: true });
const change = (from, to) => service.change(body([from, to]), null, requestId());
const refused = (promise, code) => assert.rejects(promise, (e) => assert.equal(e.code, code, `${e.code}: ${e.message}`) === undefined);
const lockIsFree = async () => Number((await one("SELECT IS_FREE_LOCK(:l) AS f", { l: LOCK })).f) === 1;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  tables = await columnsOf(db);
  ({ service, followUp } = createSkuChange({ sequelize: db.sequelize, linked, jobs: false, log: quiet }));
});
after(async () => {
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const scan = (extra = {}) => insertRow(db, "tiktokShipmentScans", { tiktokShowId: 1, importId: 1, shipmentId: "S", productSku: OLD, scannedValue: OLD, result: "matched", ...extra }, tables);

for (const [what, work] of [
  ["a change", () => change(OLD, NEW)],
  ["a preview", () => service.preview({ changes: [{ from: OLD, to: NEW }] })],
]) {
  test(`a package that is closed during ${what}: the packer's work is never broken off, and both come out right`, async () => {
    await product(OLD);
    await scan();
    // As the packing screens do it: the package's scans first, then the product, then the stock goes down.
    const packer = await db.sequelize.transaction();
    await q("SELECT id FROM tiktokShipmentScans WHERE shipmentId = 'S' FOR UPDATE", {}, packer);
    const changing = work();
    changing.catch(() => {});
    await pause(400); // the change has the product or is trying for it
    await q("SELECT sku FROM Products WHERE sku = :s FOR UPDATE", { s: OLD }, packer);
    await q("UPDATE tiktokShipmentScans SET previousQuantity = 14, newQuantity = 13 WHERE shipmentId = 'S'", {}, packer);
    await q("UPDATE Products SET quantity = 13 WHERE sku = :s", { s: OLD }, packer);
    await packer.commit();
    const { changes } = await changing;
    assert.equal(changes[0].total, 1);
    assert.equal(changes[0].product.stock, 13, "it starts over with the stock the packer left");
    const now = what === "a change" ? NEW : OLD;
    assert.deepEqual(await q("SELECT sku, quantity FROM Products"), [{ sku: now, quantity: "13" }]);
    assert.deepEqual(await q("SELECT productSku, previousQuantity AS p, newQuantity AS n FROM tiktokShipmentScans"), [{ productSku: now, p: 14, n: 13 }]);
    assert.ok(await lockIsFree());
  });
}

test("when someone keeps a row for long, the change gives up, changes nothing, and nobody had to wait for it", async () => {
  await product(OLD);
  await scan();
  const before = await dump(db);
  const packer = await db.sequelize.transaction();
  try {
    await q("SELECT id FROM tiktokShipmentScans FOR UPDATE", {}, packer);
    const changing = change(OLD, NEW).then(() => null, (e) => e);
    let longest = 0;
    for (let i = 0; i < 10; i += 1) {
      const t = Date.now();
      await db.sequelize.transaction((t2) => q("SELECT sku FROM Products WHERE sku = :s FOR UPDATE", { s: OLD }, t2));
      longest = Math.max(longest, Date.now() - t);
      await pause(50);
    }
    assert.ok(longest < 3000, `someone waited ${longest} ms for the product`);
    const error = await changing;
    assert.deepEqual([error?.code, error?.status], ["busy", 409]);
  } finally {
    await packer.rollback();
  }
  assert.ok(await lockIsFree());
  assert.deepEqual(await dump(db), before);
  await change(OLD, NEW);
});

test("the next change starts only when the one before is saved, also after a failed one", async () => {
  // Asks from another connection, right before each change is saved, whether the next one could start already.
  const heldAtCommit = [];
  const watched = {
    query: (...args) => db.sequelize.query(...args),
    transaction: (options, fn) =>
      fn
        ? db.sequelize.transaction(options, async (t) => {
            const result = await fn(t);
            heldAtCommit.push(!(await lockIsFree()));
            return result;
          })
        : db.sequelize.transaction(options),
  };
  const { service: seen } = createSkuChange({ sequelize: watched, linked, jobs: false, log: quiet });
  await product(OLD);
  await seen.change(body([OLD, NEW]), null, requestId());
  assert.deepEqual(heldAtCommit, [true]);
  assert.ok(await lockIsFree());
  await refused(seen.change(body([OLD, NEW]), null, requestId()), "old_sku_unknown");
  await seen.preview({ changes: [{ from: NEW, to: OLD }] });
  assert.ok(await lockIsFree());
});

test("late rows wait for a change that is being made, and then go to the SKU the product has by then", async () => {
  const [A, B, C] = ["DIO-FR-SE-00001", "DIO-FR-SE-00002", "DIO-FR-SE-00003"];
  await product(A);
  await change(A, B);
  await insertRow(db, "marketplaceSales", { sku: A, createdAt: new Date().toISOString().slice(0, 19).replace("T", " ") }, tables);
  // Another change (B to C) has its turn while the tidy-up starts.
  const other = await db.sequelize.transaction();
  await q("DO GET_LOCK(:l, 5)", { l: LOCK }, other);
  const tidying = followUp.run();
  await pause(400);
  await q("UPDATE Products SET sku = :c WHERE sku = :b", { b: B, c: C });
  await q("INSERT INTO skuChanges (oldSku, newSku, status, reason, requestId, createdAt) VALUES (:b, :c, 'done', 'test', 'other-change', NOW(3))", { b: B, c: C });
  await q("DO RELEASE_LOCK(:l)", { l: LOCK }, other);
  await other.commit();
  assert.deepEqual(await tidying, { changes: 1, moved: 0, failed: 0 });
  assert.deepEqual(await q("SELECT sku FROM marketplaceSales"), [{ sku: A }], "never to B, which no product has any more");
  assert.equal((await followUp.run()).moved, 1);
  assert.deepEqual(await q("SELECT sku FROM marketplaceSales"), [{ sku: C }]);
});

test("a product can always go back to the SKU it had before, whatever that looks like", async () => {
  for (const odd of ["3614272225695", "dio-fr-us-00012", "DIO-**-US-1234", "KIT&2-FR"]) {
    await reset();
    await product(odd);
    await product(OTHER);
    await q("UPDATE Products SET upc = :u WHERE sku = :s", { u: odd, s: OTHER });
    await seedEverywhere(db, odd);
    const before = await dump(db, { skip: PRIVATE });
    await change(odd, NEW);
    const { lines } = await service.check({ changes: [{ from: NEW, to: odd }] });
    assert.deepEqual([lines[0].error, lines[0].to], [null, odd]);
    assert.equal((await service.preview({ changes: [{ from: NEW, to: odd }] })).changes[0].to, odd);
    if (odd !== odd.toUpperCase() || !/^[A-Z0-9]+(-[A-Z0-9]+)+$/.test(odd)) await assert.rejects(change(OTHER, odd.includes("-") ? `${odd}!` : odd), (e) => /^new_sku_form$|^is_merge$/.test(e.code), "only the product that had it");
    await change(NEW, odd);
    assert.deepEqual(await dump(db, { skip: PRIVATE }), before, odd);
  }
});

test("a SKU that could be mistaken for the number of an order, an invoice or a sticker isn't changed", async () => {
  for (const short of ["1097", "123456789", "AB12", "a", "TEST"]) {
    await product(short);
    await refused(change(short, NEW), "old_sku_short");
    await refused(service.preview({ changes: [{ from: short, to: NEW }] }), "old_sku_short");
  }
  const { lines } = await service.check({ changes: [{ from: "1097", to: NEW }] });
  assert.equal(lines[0].error.code, "old_sku_short");
});
