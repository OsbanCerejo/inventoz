"use strict";

// Price List step 2 (Dec 9, 2026): offers matched to our products (by UPC with leading zeros ignored, or by a link
// made by hand that outlives the vendor's next list), our stock and sales beside each offer, cost figures only for
// users with the pricing permission, and the Reorder list. Every vendor, product and figure here is invented.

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
const stock = require("../../Services/PriceListStock");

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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pricelist-stock-test-"));
});

beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
  // A buyer who may use the Price List but may not see pricing (cost figures).
  staff = await createUser(db, { role: "listing" });
  await db.sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: staff.user.id, keys: ["pricelist.view", "pricelist.create", "pricelist.edit", "menu.priceList"] } }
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
  const file = path.join(tmpDir, `stock-${fileCount}.xlsx`);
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
  return body;
};

/** { year, month } for `n` full months before the current one (1 = last month). */
const monthsAgo = (n) => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
};

const sold = (sku, perMonthAgo, platform = "tiktok") =>
  db.SkuSalesSummary.bulkCreate(
    Object.entries(perMonthAgo).map(([n, qty]) => ({ sku, platform, ...monthsAgo(Number(n)), qty, updatedAt: new Date() }))
  );

const product = (sku, fields) =>
  db.Products.create({ sku, brand: "Test House", itemName: sku, sizeOz: "3.4", sizeMl: "100", category: "Fragrance", isActive: true, ...fields });

const paid = (sku, price, vendorName, invoice) =>
  db.sequelize.query(
    "INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES (:sku, :invoice, :vendorName, :price, 1, 1, NOW(), NOW())",
    { replacements: { sku, invoice, vendorName, price } }
  );

const search = async (who, query) => {
  const res = await as(who).get(`/api/price-list/search?query=${encodeURIComponent(query)}`);
  assert.equal(res.status, 200);
  return res.body.offers;
};

test("UPC keys ignore leading zeros and spacing; short codes never match", () => {
  assert.equal(stock.upcKey("012345678905"), "12345678905");
  assert.equal(stock.upcKey("12345678905"), "12345678905");
  assert.equal(stock.upcKey(" 0-12345-67890-5 "), "12345678905");
  assert.equal(stock.upcKey("0"), "");
  assert.equal(stock.upcKey("N/A"), "");
  assert.ok(stock.upcVariants("12345678905").includes("012345678905"));
  assert.ok(stock.upcVariants("012345678905").includes("12345678905"));
  assert.deepEqual(stock.upcVariants("0"), []);
});

test("suggested quantity covers the weeks of sales; no sales, nothing to buy", () => {
  const plan = (weeks) => stock.reorderNeed({ onHand: 3, soldPerMonth: 30, weeks });
  assert.equal(plan(4).suggested, 27);
  assert.equal(plan(2).suggested, 12);
  assert.equal(plan(8).suggested, 57);
  assert.equal(plan(4).weeksLeft, 0.4);
  assert.deepEqual(Object.keys(plan(4)).sort(), ["suggested", "weeksLeft"]);

  // 4 left, about 13 a month: runs out within 4 weeks, buy 9.
  const khamrah = stock.reorderNeed({ onHand: 4, soldPerMonth: 13, weeks: 4 });
  assert.deepEqual([khamrah.suggested, khamrah.weeksLeft], [9, 1.2]);
  // ...but not within 1 week (needs 4, has 4).
  assert.equal(stock.reorderNeed({ onHand: 4, soldPerMonth: 13, weeks: 1 }), null);

  // No sales: never listed, however little is left.
  assert.equal(stock.reorderNeed({ onHand: 2, soldPerMonth: 0, weeks: 4 }), null);
  assert.equal(stock.reorderNeed({ onHand: 0, soldPerMonth: 0, weeks: 4 }), null);
  // Enough stock: nothing to buy.
  assert.equal(stock.reorderNeed({ onHand: 50, soldPerMonth: 13, weeks: 4 }), null);

  assert.equal(stock.clampWeeks("0"), 1);
  assert.equal(stock.clampWeeks("99"), 26);
  assert.equal(stock.clampWeeks("x"), 4);
});

test("sales window is the last 3 full months", () => {
  assert.deepEqual(stock.salesWindow(new Date(2026, 11, 9)).fromLabel, "2026-09");
  assert.deepEqual(stock.salesWindow(new Date(2026, 11, 9)).toLabel, "2026-11");
  assert.deepEqual(stock.salesWindow(new Date(2027, 0, 15)).fromLabel, "2026-10");
  assert.deepEqual(stock.salesWindow(new Date(2027, 0, 15)).toLabel, "2026-12");
  // The months named one by one for the sales query (it reads only these months through the month index).
  assert.deepEqual(stock.salesWindow(new Date(2027, 0, 15)).months, [
    { year: 2026, month: 10 },
    { year: 2026, month: 11 },
    { year: 2026, month: 12 },
  ]);
  assert.deepEqual(stock.salesWindow(new Date(2027, 1, 1)).months.map((m) => `${m.year}-${m.month}`), ["2026-11", "2026-12", "2027-1"]);
});

test("search shows our product beside each offer; cost figures only with the pricing permission", async () => {
  await product("RO-100", { upc: "12345678905", quantity: 4, averagePrice: 19.1 });
  await product("RO-OLD", { upc: "012345678905", quantity: 9, isActive: false });
  // 3 full months: 30 + 9 + 0 = 39 -> 13 a month. Four months ago and this month are outside the window.
  await sold("RO-100", { 1: 30, 2: 9, 4: 100, 0: 50 });
  await paid("RO-100", 21, "Old Vendor", "INV-1");
  await paid("RO-100", 19.7, "Northwind Fragrance Supply", "INV-2");
  await upload("Northwind Fragrance Supply", [
    ["012345678905", "Rose Oud 100ml", "Test House", 18.5, 40],
    ["", "Cedar Balm", "Test Skin", 9.25, 100],
  ]);

  const [rose] = await search(admin, "rose");
  assert.equal(rose.linkId, null);
  assert.equal(rose.ours.length, 1, "the inactive product with the same UPC is left out");
  const ours = rose.ours[0];
  assert.deepEqual([ours.sku, ours.onHand, ours.soldPerMonth], ["RO-100", 4, 13]);
  assert.equal("minimum" in ours, false);
  assert.equal(ours.lastPaid.price, 19.7);
  assert.equal(ours.lastPaid.vendorName, "Northwind Fragrance Supply");
  assert.equal(ours.averageCost, 19.1);

  const [roseForStaff] = await search(staff, "rose");
  assert.equal(roseForStaff.ours[0].sku, "RO-100");
  assert.equal("lastPaid" in roseForStaff.ours[0], false);
  assert.equal("averageCost" in roseForStaff.ours[0], false);

  const [balm] = await search(admin, "cedar balm");
  assert.deepEqual(balm.ours, [], "no UPC, no link: not matched");
});

test("a link made by hand matches an item, wins over the UPC, and survives the vendor's next list", async () => {
  await product("CB-1", { itemName: "Cedar Balm 2oz", upc: "777777777777", quantity: 3 });
  await product("RO-100", { upc: "012345678905", quantity: 4 });
  await product("RO-TESTER", { upc: "999999999999", quantity: 1 });
  await upload("Northwind Fragrance Supply", [
    ["012345678905", "Rose Oud 100ml", "Test House", 18.5, 40],
    ["", "Cedar Balm", "Test Skin", 9.25, 100],
  ]);

  // The picker finds our products by name, by SKU, and by UPC without its leading zero.
  const byName = await as(staff).get("/api/price-list/products?query=cedar%20balm");
  assert.deepEqual(byName.body.products.map((p) => p.sku), ["CB-1"]);
  const bySku = await as(staff).get("/api/price-list/products?query=RO-100");
  assert.equal(bySku.body.products[0].sku, "RO-100");
  const byUpc = await as(staff).get("/api/price-list/products?query=12345678905");
  assert.deepEqual(byUpc.body.products.map((p) => p.sku), ["RO-100"]);

  const [balm] = await search(staff, "cedar balm");
  const linked = await as(staff).post("/api/price-list/links", { offerId: balm.id, sku: "CB-1" });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.match(linked.body.message, /Linked Northwind Fragrance Supply's "Cedar Balm" to CB-1/);

  const [balmAfter] = await search(staff, "cedar balm");
  assert.equal(balmAfter.linkId, linked.body.link.id);
  assert.deepEqual(balmAfter.ours.map((p) => [p.sku, p.onHand]), [["CB-1", 3]]);

  // A link replaces the UPC match: Rose Oud linked to the tester SKU shows only that.
  const [rose] = await search(staff, "rose");
  assert.equal(rose.ours[0].sku, "RO-100");
  await as(staff).post("/api/price-list/links", { offerId: rose.id, sku: "RO-TESTER" });
  assert.deepEqual((await search(staff, "rose"))[0].ours.map((p) => p.sku), ["RO-TESTER"]);

  // The vendor's next list: the hand link still applies to the same item.
  await upload("Northwind Fragrance Supply", [
    ["012345678905", "Rose Oud 100ml", "Test House", 17.9, 30],
    ["", "Cedar Balm", "Test Skin", 9.5, 80],
  ]);
  const [balmNewList] = await search(staff, "cedar balm");
  assert.notEqual(balmNewList.id, balm.id, "a new list has new offer rows");
  assert.deepEqual(balmNewList.ours.map((p) => p.sku), ["CB-1"]);

  // Removing the link puts the item back to UPC matching (none, for Cedar Balm).
  const removed = await as(staff).del(`/api/price-list/links/${balmNewList.linkId}`);
  assert.equal(removed.status, 200);
  assert.deepEqual((await search(staff, "cedar balm"))[0].ours, []);

  // Refusals.
  assert.equal((await as(staff).post("/api/price-list/links", { offerId: balm.id, sku: "CB-1" })).status, 404, "old offer");
  assert.equal((await as(staff).post("/api/price-list/links", { offerId: balmNewList.id, sku: "NOPE" })).status, 404);
});

test("a card that isn't matched links every vendor's item at once; search carries the list date and our photo", async () => {
  await product("GT-1", { itemName: "Green Tea Mist", upc: "555555555555", quantity: 2, image: "https://images.example.test/gt-1.jpg" });
  await sold("GT-1", { 1: 30 });
  // Two vendors sell it under a UPC we don't have on file, so neither matches by UPC.
  await upload("Alder Supply", [["444444444444", "Green Tea Mist 50ml", "Test House", 8.1, 10]]);
  await upload("Northwind Fragrance Supply", [["444444444444", "Green Tea Mist", "Test House", 7.9, 5]]);

  const before = await search(staff, "green tea");
  assert.deepEqual(before.map((o) => o.vendorName), ["Northwind Fragrance Supply", "Alder Supply"], "cheapest first");
  assert.ok(before.every((o) => o.ours.length === 0));
  assert.ok(
    before.every((o) => typeof o.listDate === "string" && Math.abs(Date.now() - Date.parse(o.listDate)) < 10 * 60 * 1000),
    "each offer says when its list was uploaded"
  );

  const linked = await as(staff).post("/api/price-list/links", { offerIds: before.map((o) => o.id), sku: "GT-1" });
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  assert.equal(linked.body.links.length, 2);
  assert.equal(linked.body.message, "Linked 2 vendors' items (Alder Supply, Northwind Fragrance Supply) to GT-1.");
  const after = await search(staff, "green tea");
  assert.deepEqual(after.map((o) => o.ours.map((p) => p.sku)), [["GT-1"], ["GT-1"]]);
  assert.ok(after.every((o) => o.linkId), "each vendor's item has its own link");
  assert.equal(after[0].ours[0].image, "https://images.example.test/gt-1.jpg", "our photo's address (shown on click)");

  // Each link is kept for its own vendor: Alder's next list still matches.
  await upload("Alder Supply", [["444444444444", "Green Tea Mist 50ml", "Test House", 8.0, 10]]);
  assert.deepEqual((await search(staff, "green tea")).map((o) => o.ours[0]?.sku), ["GT-1", "GT-1"]);

  // The Reorder list doesn't carry photos.
  const reorder = await as(staff).get("/api/price-list/reorder");
  const row = reorder.body.rows.find((r) => r.sku === "GT-1");
  assert.ok(row, "GT-1 runs out at its sales rate");
  assert.equal("image" in row, false);

  // An item no longer on an active list is skipped and named; when none is left, 404; too many at once, 400.
  const alderOld = before.find((o) => o.vendorName === "Alder Supply").id;
  const northwind = before.find((o) => o.vendorName !== "Alder Supply").id;
  const partly = await as(staff).post("/api/price-list/links", { offerIds: [northwind, alderOld], sku: "GT-1" });
  assert.equal(partly.status, 200);
  assert.equal(partly.body.message, 'Linked Northwind Fragrance Supply\'s "Green Tea Mist" to GT-1. 1 no longer on an active list was skipped.');
  assert.equal((await as(staff).post("/api/price-list/links", { offerIds: [alderOld], sku: "GT-1" })).status, 404);
  const tooMany = await as(staff).post("/api/price-list/links", { offerIds: Array.from({ length: 51 }, (_, i) => i + 1), sku: "GT-1" });
  assert.equal(tooMany.status, 400);
});

test("reorder lists products running out at their sales rate, cheapest offer first, minus what the cart holds", async () => {
  // 4 left, 13 a month: runs out within 4 weeks, buy 9. Two vendors have it.
  await product("KHAMRAH", { upc: "012345678905", quantity: 4 });
  await sold("KHAMRAH", { 1: 13, 2: 13, 3: 13 });
  // Sold out and selling: most urgent.
  await product("SOLD-OUT", { upc: "222222222222", quantity: 0 });
  await sold("SOLD-OUT", { 1: 6, 2: 6, 3: 6 }, "ebay");
  // Plenty on hand: not listed.
  await product("PLENTY", { upc: "333333333333", quantity: 500 });
  await sold("PLENTY", { 1: 13 });
  // Little stock but no sales: not listed.
  await product("NO-SALES", { upc: "444444444444", quantity: 1 });
  // Inactive, selling: not listed.
  await product("GONE", { upc: "555555555555", quantity: 0, isActive: false });
  await sold("GONE", { 1: 40 });
  await paid("KHAMRAH", 20, "Alder Supply", "INV-9");

  await upload("Northwind Fragrance Supply", [["012345678905", "Khamrah 100ml", "Test House", 18.5, 40]]);
  await upload("Alder Supply", [["12345678905", "KHAMRAH EDP 100ML", "Test House", 17.25, 6]]);

  const res = await as(admin).get("/api/price-list/reorder?weeks=4");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.weeks, 4);
  assert.equal(res.body.sales.months, 3);
  assert.deepEqual(res.body.rows.map((r) => r.sku), ["SOLD-OUT", "KHAMRAH"]);

  const [soldOut, khamrah] = res.body.rows;
  assert.deepEqual([soldOut.suggested, soldOut.weeksLeft, soldOut.offers.length], [6, 0, 0]);
  assert.deepEqual([khamrah.suggested, khamrah.toBuy, khamrah.weeksLeft], [9, 9, 1.2]);
  assert.equal("belowMinimum" in khamrah || "minimum" in khamrah, false);
  assert.deepEqual(khamrah.offers.map((o) => [o.vendorName, o.price]), [["Alder Supply", 17.25], ["Northwind Fragrance Supply", 18.5]]);
  assert.equal(khamrah.lastPaid.price, 20);

  // 3 already in the cart (from Alder): still listed, 6 more to buy.
  await as(admin).post("/api/price-list/cart/items", { offerId: khamrah.offers[0].offerId, quantity: 3 });
  const afterCart = await as(staff).get("/api/price-list/reorder?weeks=4");
  const khamrahAfter = afterCart.body.rows.find((r) => r.sku === "KHAMRAH");
  assert.deepEqual([khamrahAfter.inCart, khamrahAfter.toBuy], [3, 6]);
  assert.equal("lastPaid" in khamrahAfter, false, "no cost figures without the pricing permission");

  // One week: Khamrah (4 left, needs 4) drops off; the sold-out one stays.
  const oneWeek = await as(admin).get("/api/price-list/reorder?weeks=1");
  assert.deepEqual(oneWeek.body.rows.map((r) => r.sku), ["SOLD-OUT"]);
});

test("reorder: an offer linked by hand counts for the linked product only", async () => {
  await product("MIN-A", { upc: "111111111116", quantity: 0 });
  await product("MIN-B", { upc: "666666666666", quantity: 0 });
  await sold("MIN-A", { 1: 6, 2: 6, 3: 6 });
  await sold("MIN-B", { 1: 6, 2: 6, 3: 6 });
  await upload("Northwind Fragrance Supply", [["111111111116", "Item A", "Test House", 5, 10]]);
  const [offer] = await search(admin, "item a");
  assert.equal(offer.ours[0].sku, "MIN-A");
  await as(admin).post("/api/price-list/links", { offerId: offer.id, sku: "MIN-B" });

  const res = await as(admin).get("/api/price-list/reorder");
  const bySku = Object.fromEntries(res.body.rows.map((r) => [r.sku, r.offers.map((o) => o.offerId)]));
  assert.deepEqual(bySku["MIN-A"], []);
  assert.deepEqual(bySku["MIN-B"], [offer.id]);
});

test("reorder count (the tab's number) matches the list; only the last 3 full months count; offers carry only what the tab shows", async () => {
  await product("CNT-A", { upc: "121212121212", quantity: 0 });
  await sold("CNT-A", { 1: 3, 2: 3, 3: 3 });
  await product("CNT-C", { upc: "131313131313", quantity: 1 });
  await sold("CNT-C", { 3: 30 }, "whatnot");
  // Sales only this month and 4 months ago: outside the window, so not listed.
  await product("CNT-B", { upc: "141414141414", quantity: 2 });
  await sold("CNT-B", { 0: 300, 4: 300 });
  await upload("Northwind Fragrance Supply", [["121212121212", "Count Item A", "Test House", 7.5, 12]]);

  const list = await as(staff).get("/api/price-list/reorder?weeks=4");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.rows.map((r) => r.sku).sort(), ["CNT-A", "CNT-C"]);
  const count = await as(staff).get("/api/price-list/reorder/count?weeks=4");
  assert.equal(count.status, 200, JSON.stringify(count.body));
  assert.deepEqual(count.body, { weeks: 4, total: list.body.total });
  assert.equal(count.body.total, 2);
  assert.deepEqual((await as(staff).get("/api/price-list/reorder/count?weeks=99")).body.weeks, 26);

  // The vendor's item name and UPC are not sent: the tab shows the vendor, price and how many they have.
  const [offer] = list.body.rows.find((r) => r.sku === "CNT-A").offers;
  assert.deepEqual(Object.keys(offer).sort(), ["availableQty", "offerId", "price", "vendorName"]);
  assert.deepEqual([offer.vendorName, offer.price, offer.availableQty], ["Northwind Fragrance Supply", 7.5, 12]);
});
