"use strict";
// Price List: vendor price history (Dec 10, 2026). A row per price change, the same price moving lastSeen forward,
// a gap when an item was missing from a list, the "since" change on search results, removing a list undoing what it
// recorded, the graph's data per card, and uploads and searches carrying on when the table is missing (the backend
// deployed before `npm run migrate`). Every vendor, product and price here is invented.
require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const xlsx = require("xlsx");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const PermissionService = require("../../Services/PermissionService");

let db;
let app;
let admin;
let staff;
let tmpDir;
let fileCount = 0;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/api/price-list", require("../../routes/priceList"));
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pricelist-history-test-"));
});

beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
  // A buyer who may use the Price List but may not see pricing (what we paid).
  staff = await createUser(db, { role: "listing" });
  await db.sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: staff.user.id, keys: ["pricelist.view", "pricelist.create", "pricelist.edit", "pricelist.delete", "menu.priceList"] } }
  );
  PermissionService.clearUserCache(staff.user.id);
});

after(async () => {
  const kept = await db.PriceListUpload.findAll({ attributes: ["filePath"], raw: true });
  kept.forEach(({ filePath }) => {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await app.close();
  await db.sequelize.close();
});

const as = (user) => ({
  get: (url) => app.request("GET", url, { token: user.token }),
  post: (url, body) => app.request("POST", url, { token: user.token, body }),
  del: (url) => app.request("DELETE", url, { token: user.token }),
});

const HEADINGS = ["UPC", "Description", "Brand", "Cost", "Avail"];
const COLUMNS = { upc: "UPC", name: "Description", brand: "Brand", price: "Cost", qty: "Avail" };

const upload = async (vendorName, rows) => {
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet([HEADINGS, ...rows]), "List");
  fileCount += 1;
  const file = path.join(tmpDir, `history-${fileCount}.xlsx`);
  xlsx.writeFile(wb, file);
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(file)]), path.basename(file));
  form.append("vendorName", vendorName);
  form.append("columnMapping", JSON.stringify(COLUMNS));
  const res = await fetch(`${app.base}/api/price-list/upload`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin.token}` },
    body: form,
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body.upload.id;
};

const search = async (who, query) => {
  const res = await as(who).get(`/api/price-list/search?query=${encodeURIComponent(query)}`);
  assert.equal(res.status, 200);
  return res.body.offers;
};

/** History rows for an item name's UPC, oldest first, with dates as days before today (0 = today). */
const rowsFor = async (upc) =>
  (
    await db.sequelize.query(
      `SELECT price, DATEDIFF(CURDATE(), DATE(firstSeenAt)) AS fromDaysAgo, DATEDIFF(CURDATE(), DATE(lastSeenAt)) AS toDaysAgo,
              followsGap, firstUploadId, lastUploadId, prevLastUploadId
         FROM priceListPriceHistory WHERE upc = :upc ORDER BY id`,
      { type: db.Sequelize.QueryTypes.SELECT, replacements: { upc } }
    )
  ).map((row) => ({ ...row, price: Number(row.price), fromDaysAgo: Number(row.fromDaysAgo), toDaysAgo: Number(row.toDaysAgo), followsGap: Number(row.followsGap) }));

/** Moves every recorded date back, as if the lists so far came `days` earlier. */
const ageHistory = (days) =>
  db.sequelize.query(
    `UPDATE priceListPriceHistory SET firstSeenAt = firstSeenAt - INTERVAL ${days} DAY, lastSeenAt = lastSeenAt - INTERVAL ${days} DAY,
            prevLastSeenAt = prevLastSeenAt - INTERVAL ${days} DAY`
  );

const A = "111111111111";
const B = "222222222222";
const C = "333333333333";

test("a row per price change: the same price moves lastSeen, a new price starts a row, an item back after a gap breaks", async () => {
  const first = await upload("Alder Supply", [
    [A, "Amber Mist", "Test House", 10, 5],
    [B, "Birch Soap", "Test House", 5, 5],
    [B, "Birch Soap (case)", "Test House", 4.5, 5], // listed twice: the lowest price counts
  ]);
  assert.deepEqual(await rowsFor(B), [
    { price: 4.5, fromDaysAgo: 0, toDaysAgo: 0, followsGap: 0, firstUploadId: first, lastUploadId: first, prevLastUploadId: null },
  ]);
  await ageHistory(20);

  // Same price for A; B missing; C new.
  const second = await upload("Alder Supply", [[A, "Amber Mist", "Test House", 10, 5], [C, "Cedar Balm", "Test House", 7, 5]]);
  assert.deepEqual(await rowsFor(A), [
    { price: 10, fromDaysAgo: 20, toDaysAgo: 0, followsGap: 0, firstUploadId: first, lastUploadId: second, prevLastUploadId: first },
  ]);
  assert.equal((await rowsFor(B))[0].toDaysAgo, 20, "B wasn't on the second list");
  await ageHistory(10);

  // A changes price; B is back at the same price after missing a list; C is the same.
  const third = await upload("Alder Supply", [
    [A, "Amber Mist", "Test House", 11, 5],
    [B, "Birch Soap", "Test House", 4.5, 5],
    [C, "Cedar Balm", "Test House", 7, 5],
  ]);
  assert.deepEqual(
    (await rowsFor(A)).map((r) => [r.price, r.fromDaysAgo, r.toDaysAgo, r.followsGap]),
    [[10, 30, 10, 0], [11, 0, 0, 0]],
    "$10 from 30 to 10 days ago, then $11 from today"
  );
  assert.deepEqual(
    (await rowsFor(B)).map((r) => [r.price, r.fromDaysAgo, r.toDaysAgo, r.followsGap]),
    [[4.5, 30, 30, 0], [4.5, 0, 0, 1]],
    "back after a gap: a new row, even at the same price"
  );
  assert.deepEqual((await rowsFor(C)).map((r) => [r.price, r.fromDaysAgo, r.toDaysAgo, r.lastUploadId]), [[7, 10, 0, third]]);

  // Search: only A's price changed with this list; B is back at its old price.
  const offers = await search(staff, "test house");
  const byName = Object.fromEntries(offers.map((o) => [o.productName, o.priceChange]));
  assert.equal(byName["Amber Mist"].previousPrice, 10);
  const since = new Date(byName["Amber Mist"].previousSeenAt);
  assert.ok(Math.abs(Date.now() - since.getTime() - 10 * 86400000) < 2 * 86400000, "the date of the list before (10 days ago)");
  assert.equal(byName["Birch Soap"], null);
  assert.equal(byName["Cedar Balm"], null);

  // Another vendor's list never touches Alder's history.
  await upload("Northwind Fragrance Supply", [[A, "Amber Mist 100ml", "Test House", 9.5, 2]]);
  assert.equal((await rowsFor(A)).length, 3);
  assert.deepEqual((await rowsFor(A)).slice(0, 2).map((r) => r.price), [10, 11], "Alder's rows are unchanged");
});

test("removing a vendor's current list takes out the prices it started and puts back what it only confirmed", async () => {
  const first = await upload("Alder Supply", [[A, "Amber Mist", "Test House", 10, 5]]);
  await ageHistory(15);
  const second = await upload("Alder Supply", [[A, "Amber Mist", "Test House", 10, 5], [C, "Cedar Balm", "Test House", 7, 5]]);
  assert.equal((await rowsFor(A))[0].lastUploadId, second);

  const removed = await as(staff).del(`/api/price-list/uploads/${second}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(await rowsFor(C), [], "Cedar Balm came only with the removed list");
  assert.deepEqual(
    (await rowsFor(A)).map((r) => [r.price, r.fromDaysAgo, r.toDaysAgo, r.lastUploadId, r.prevLastUploadId]),
    [[10, 15, 15, first, null]],
    "back to what the first list said"
  );

  // The next list follows a time with no list: a new row, marked as after a gap.
  await upload("Alder Supply", [[A, "Amber Mist", "Test House", 10, 5]]);
  assert.deepEqual((await rowsFor(A)).map((r) => [r.price, r.followsGap]), [[10, 0], [10, 1]]);
});

test("a card's history: each vendor's steps, other vendors with the same UPC, links by hand, and what we paid for pricing only", async () => {
  const G = "555555555555";
  await db.Products.create({ sku: "GT-1", brand: "Test House", itemName: "Green Tea Mist", upc: G, quantity: 2, sizeOz: "1.7", sizeMl: "50", category: "Fragrance", isActive: true });
  await db.Products.create({ sku: "OTHER-1", brand: "Test House", itemName: "Other", upc: "666666666666", quantity: 1, sizeOz: "1.7", sizeMl: "50", category: "Fragrance", isActive: true });
  await db.sequelize.query(
    "INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES ('GT-1', 'INV-7', 'Alder Supply', 8.4, 1, 1, NOW() - INTERVAL 400 DAY, NOW())"
  );
  await upload("Alder Supply", [[G, "Green Tea Mist", "Test House", 8.1, 10]]);
  await upload("Northwind Fragrance Supply", [[G, "Green Tea Mist 50ml", "Test House", 7.9, 5]]);
  await upload("Cedar Lane", [[G, "Green Tea Mist Tester", "Test House", 3, 5]]);
  // Cedar Lane's item is really another product of ours.
  const cedar = (await search(staff, "tester"))[0];
  assert.equal((await as(staff).post("/api/price-list/links", { offerId: cedar.id, sku: "OTHER-1" })).status, 200);
  await ageHistory(5);
  await upload("Northwind Fragrance Supply", [[G, "Green Tea Mist 50ml", "Test House", 7.5, 5]]);
  await ageHistory(5);
  // Northwind's latest list no longer has it.
  await upload("Northwind Fragrance Supply", [["999999999999", "Something Else", "Test House", 1, 5]]);

  const alder = (await search(staff, "green tea"))[0];
  const params = (extra) => `/api/price-list/history?keys[]=${encodeURIComponent(alder.identityKey)}&upc=${G}&skus[]=GT-1${extra || ""}`;
  const forAdmin = await as(admin).get(params());
  assert.equal(forAdmin.status, 200, JSON.stringify(forAdmin.body));
  const { series, paid, since } = forAdmin.body;
  assert.deepEqual(series.map((s) => s.vendorName), ["Alder Supply", "Northwind Fragrance Supply"], "Cedar Lane's item is linked to another product");
  // Each vendor's place in the order vendors first sent a list (Alder, Northwind, Cedar Lane), for a fixed colour.
  assert.deepEqual(series.map((s) => s.vendorNumber), [0, 1]);
  assert.deepEqual(series[0].segments.map((s) => [s.price, s.current]), [[8.1, true]]);
  assert.deepEqual(series[1].segments.map((s) => [s.price, s.current]), [[7.9, false], [7.5, false]], "Northwind's item is no longer listed");
  assert.ok(new Date(since) < new Date(Date.now() - 9 * 86400000), "since the first list (10 days ago)");
  assert.deepEqual(paid.map((p) => [p.sku, p.price, p.invoice]), [["GT-1", 8.4, "INV-7"]]);

  const forStaff = await as(staff).get(params());
  assert.equal(forStaff.status, 200);
  assert.equal(forStaff.body.series.length, 2);
  assert.equal("paid" in forStaff.body, false, "what we paid needs the pricing permission");

  // Cedar Lane's own card (OTHER-1) shows Cedar Lane's item.
  const other = await as(staff).get(`/api/price-list/history?keys[]=${encodeURIComponent(cedar.identityKey)}&skus[]=OTHER-1`);
  assert.deepEqual(other.body.series.map((s) => [s.vendorName, s.vendorNumber]), [["Cedar Lane", 2]]);

  // Refusals.
  assert.equal((await as(staff).get("/api/price-list/history")).status, 400);
  const tooMany = Array.from({ length: 51 }, (_, i) => `keys[]=k${i}`).join("&");
  assert.equal((await as(staff).get(`/api/price-list/history?${tooMany}`)).status, 400);
});

test("with the history table missing (deployed before the migration), uploads, searches and removals still work", async () => {
  await db.sequelize.query("RENAME TABLE priceListPriceHistory TO priceListPriceHistoryAway");
  const quiet = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const id = await upload("Alder Supply", [[A, "Amber Mist", "Test House", 10, 5]]);
    const [offer] = await search(staff, "amber");
    assert.equal(offer.priceChange, null);
    assert.equal((await as(staff).del(`/api/price-list/uploads/${id}`)).status, 200);
    assert.ok(logged.some((line) => line.includes("Price history:")), "the problem is logged");
  } finally {
    console.error = quiet;
    await db.sequelize.query("RENAME TABLE priceListPriceHistoryAway TO priceListPriceHistory");
  }
});
