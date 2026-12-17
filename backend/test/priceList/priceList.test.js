"use strict";

// Price List step 1 (Dec 9, 2026): remembered columns per vendor, every tab read, vendor names matched to the
// Purchasing vendor list, a new list re-checks only that vendor's cart lines (no whole-cart lock), and search
// (products A to Z since Dec 17, each product's vendors cheapest first) with vendor and brand filters. Every vendor and
// item here is invented.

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
const parser = require("../../Services/PriceListFileParser");

let db;
let app;
let admin;
let tmpDir;
let fileCount = 0;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/api/price-list", require("../../routes/priceList"));
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pricelist-test-"));
});

beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
});

after(async () => {
  // Files the route kept in uploads/pricelists for lists still active at the end.
  const kept = await db.PriceListUpload.findAll({ attributes: ["filePath"], raw: true });
  kept.forEach(({ filePath }) => {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  await app.close();
  await db.sequelize.close();
});

/** Writes an .xlsx with one tab per entry: { "Tab name": [[headings...], [row...], ...] }. */
const workbookFile = (tabs) => {
  const wb = xlsx.utils.book_new();
  Object.entries(tabs).forEach(([name, rows]) => xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), name));
  fileCount += 1;
  const file = path.join(tmpDir, `list-${fileCount}.xlsx`);
  xlsx.writeFile(wb, file);
  return file;
};

const uploadList = async (file, fields) => {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(file)]), path.basename(file));
  Object.entries(fields).forEach(([key, value]) => form.append(key, typeof value === "string" ? value : JSON.stringify(value)));
  const res = await fetch(`${app.base}/api/price-list/upload`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin.token}` },
    body: form,
  });
  return { status: res.status, body: await res.json() };
};

const get = (url) => app.request("GET", url, { token: admin.token });
const post = (url, body) => app.request("POST", url, { token: admin.token, body });
const del = (url) => app.request("DELETE", url, { token: admin.token });

const CEDAR_HEADINGS = ["UPC", "Description", "Brand", "MSRP", "Cost", "Avail"];
const CEDAR_COLUMNS = { upc: "UPC", name: "Description", brand: "Brand", price: "Cost", qty: "Avail" };
const cedarFile = ({ rose = 18.5, amber = 22, extraTab = true } = {}) =>
  workbookFile({
    Fragrance: [
      ["Cedar Bay price list, December"],
      CEDAR_HEADINGS,
      ["012345678905", "Rose Oud 100ml", "Test House", 95, rose, 40],
      ["012345678912", "Amber Night 50ml", "Test House", 70, amber, 12],
    ],
    ...(extraTab ? { Skincare: [CEDAR_HEADINGS, ["012345678929", "Cedar Balm", "Test Skin", 30, 9.25, 100]] } : {}),
    Notes: [["Terms: net 30"], ["Prices in USD"]],
  });

const pendingFiles = () => (fs.existsSync(path.join(__dirname, "../../uploads/pricelists"))
  ? fs.readdirSync(path.join(__dirname, "../../uploads/pricelists"))
  : []);

test("parser: headings normalize, cost is suggested before MSRP, special before plain price", () => {
  assert.equal(parser.normalizeHeader("Unit Price ($)"), "UNIT_PRICE");
  assert.equal(parser.normalizeHeader("UPC#"), "UPC");
  const suggest = (headings, row) =>
    parser.suggestMapping({ headers: headings.map(parser.normalizeHeader), originalHeaders: headings, dataRows: [row] });
  assert.equal(suggest(["UPC", "Name", "MSRP", "Cost"], ["012345678905", "A", 90, 20]).price, "Cost");
  assert.equal(suggest(["UPC", "Name", "Price", "Special Price"], ["012345678905", "A", 30, 25]).price, "Special Price");
  // No price-like heading: the numeric column that is not the barcode.
  const plain = suggest(["Code", "Item", "Amount"], ["012345678905", "A", "12.50"]);
  assert.equal(plain.upc, "Code");
  assert.equal(plain.price, "Amount");
});

test("parser: rows without a price above 0 are skipped", () => {
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(
    wb,
    xlsx.utils.aoa_to_sheet([["UPC", "Name", "Cost"], ["012345678905", "A", 10], ["012345678912", "B", 0], ["012345678929", "C", ""]]),
    "List"
  );
  const { offers } = parser.offersFromWorkbook(wb, { vendorName: "Vendor", mapping: { upc: "UPC", name: "Name", price: "Cost" } });
  assert.deepEqual(offers.map((o) => o.productName), ["A"]);
});

test("a vendor's first list asks for the columns, suggests Cost, and saves nothing", async () => {
  const before = new Set(pendingFiles());
  const res = await uploadList(cedarFile(), { vendorName: "Cedar Bay Wholesale" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.needsMapping, true);
  assert.equal(res.body.reason, "first_upload");
  assert.equal(res.body.preview.suggestions.price, "Cost");
  assert.equal(res.body.preview.suggestions.upc, "UPC");
  assert.equal(res.body.preview.suggestions.name, "Description");
  assert.deepEqual(res.body.preview.tabs, ["Fragrance", "Skincare", "Notes"]);
  assert.equal(await db.PriceListUpload.count(), 0);
  assert.deepEqual(pendingFiles().filter((f) => !before.has(f)), [], "the unsaved file is removed");
});

test("confirmed columns read every tab, are remembered, and the next list goes straight in", async () => {
  const first = await uploadList(cedarFile(), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.upload.productCount, 3, "Fragrance (2) + Skincare (1); Notes has no Cost column");
  assert.deepEqual(first.body.tabs, [
    { name: "Fragrance", items: 2, skipped: false },
    { name: "Skincare", items: 1, skipped: false },
    { name: "Notes", items: 0, skipped: true },
  ]);
  assert.match(first.body.message, /from 2 tabs/);
  assert.equal(first.body.uploads[0].columnsSaved, true);
  const rose = await db.PriceListOffer.findOne({ where: { upc: "012345678905" }, raw: true });
  assert.equal(Number(rose.price), 18.5, "Cost, not MSRP");
  assert.equal(rose.availableQty, 40);

  const setting = await db.PriceListVendorSetting.findOne({ where: { normalizedVendorName: "cedar bay wholesale" }, raw: true });
  const saved = typeof setting.columnMapping === "string" ? JSON.parse(setting.columnMapping) : setting.columnMapping;
  assert.deepEqual(saved, CEDAR_COLUMNS);

  // Same headings, different spacing and case in the vendor name: read without asking, replaces the old list.
  const second = await uploadList(cedarFile({ rose: 17.25 }), { vendorName: "  cedar bay   WHOLESALE " });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.needsMapping, undefined);
  assert.equal(await db.PriceListUpload.count(), 1, "the vendor's previous list is replaced");
  const offers = await db.PriceListOffer.findAll({ raw: true });
  assert.equal(offers.length, 3);
  assert.equal(Number(offers.find((o) => o.upc === "012345678905").price), 17.25);

  // "Review column mapping" shows the saved columns.
  const review = await uploadList(cedarFile(), { vendorName: "Cedar Bay Wholesale", review: "true" });
  assert.equal(review.body.reason, "review");
  assert.equal(review.body.preview.suggestions.price, "Cost");
  assert.equal(review.body.preview.suggestions.brand, "Brand");
});

test("a file whose headings changed asks again instead of reading the wrong column", async () => {
  await uploadList(cedarFile(), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  const changed = workbookFile({ List: [["UPC", "Item", "Net Price"], ["012345678905", "Rose Oud 100ml", 17]] });
  const res = await uploadList(changed, { vendorName: "Cedar Bay Wholesale" });
  assert.equal(res.status, 200);
  assert.equal(res.body.needsMapping, true);
  assert.equal(res.body.reason, "columns_changed");
  assert.equal(res.body.preview.suggestions.price, "Net Price");
  const offers = await db.PriceListOffer.findAll({ raw: true });
  assert.equal(offers.length, 3, "the current list is untouched");
});

test("a vendor in the Purchasing list keeps that spelling and is linked", async () => {
  const vendor = await db.InvoiceTrackerVendor.create({ name: "Northwind Fragrance Supply", normalizedName: "northwind fragrance supply" });
  const res = await uploadList(cedarFile({ extraTab: false }), {
    vendorName: "northwind fragrance supply",
    columnMapping: CEDAR_COLUMNS,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.upload.vendorName, "Northwind Fragrance Supply");
  const setting = await db.PriceListVendorSetting.findOne({ where: { normalizedVendorName: "northwind fragrance supply" }, raw: true });
  assert.equal(setting.vendorId, vendor.id);
});

test("vendors: the Purchasing list (active and prospective) plus vendors with a list, one entry per name", async () => {
  await db.InvoiceTrackerVendor.create({ name: "Northwind Fragrance Supply", normalizedName: "northwind fragrance supply" });
  const gone = await db.InvoiceTrackerVendor.create({ name: "Old Harbor Imports", normalizedName: "old harbor imports" });
  await db.sequelize.query("UPDATE invoiceTrackerVendors SET status = 'inactive' WHERE id = ?", { replacements: [gone.id] });
  await uploadList(cedarFile({ extraTab: false }), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  await uploadList(cedarFile({ extraTab: false }), { vendorName: "NORTHWIND fragrance supply", columnMapping: CEDAR_COLUMNS });

  const res = await get("/api/price-list/vendors");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(
    res.body.map((v) => [v.name, v.inPurchasing, Boolean(v.priceList), v.columnsSaved]),
    [
      ["Cedar Bay Wholesale", false, true, true],
      ["Northwind Fragrance Supply", true, true, true],
    ]
  );
});

test("a new list re-checks only that vendor's cart lines, and the cart never locks", async () => {
  await uploadList(cedarFile({ extraTab: false }), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  const otherFile = workbookFile({ List: [["UPC", "Name", "Cost"], ["099999999990", "Lotus Mist", 12]] });
  await uploadList(otherFile, { vendorName: "Lotus Lane Supply", columnMapping: { upc: "UPC", name: "Name", price: "Cost" } });

  const offer = (upc) => db.PriceListOffer.findOne({ where: { upc }, raw: true });
  assert.equal((await post("/api/price-list/cart/items", { offerId: (await offer("012345678905")).id, quantity: 6 })).status, 200);
  assert.equal((await post("/api/price-list/cart/items", { offerId: (await offer("012345678912")).id, quantity: 20 })).status, 200);
  assert.equal((await post("/api/price-list/cart/items", { offerId: (await offer("099999999990")).id, quantity: 3 })).status, 200);
  const amberBefore = await db.PriceListCartItem.findOne({ where: { upc: "012345678912" }, raw: true });
  assert.equal(amberBefore.quantity, 12, "capped to the 12 available when added");

  // Cedar Bay's new list: Rose Oud cheaper, Amber Night gone.
  const newList = workbookFile({
    Fragrance: [CEDAR_HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 17.9, 5]],
  });
  const res = await uploadList(newList, { vendorName: "Cedar Bay Wholesale" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.cartCheck, { lines: 2, priceChanged: 1, missing: 1 });
  assert.match(res.body.message, /1 cart line changed price\. 1 cart line is not on the new list\./);
  assert.equal(res.body.cartFrozen, undefined, "no whole-cart lock any more");

  const lines = await db.PriceListCartItem.findAll({ raw: true });
  const rose = lines.find((l) => l.upc === "012345678905");
  assert.equal(Number(rose.price), 17.9);
  assert.equal(Number(rose.previousPrice), 18.5);
  assert.ok(rose.priceChangedAt);
  assert.equal(rose.missingFromListAt, null);
  assert.equal(rose.availableQty, 5, "the new availability; the line keeps its 6 so the screen can warn");
  assert.equal(rose.quantity, 6);
  const amber = lines.find((l) => l.upc === "012345678912");
  assert.ok(amber.missingFromListAt, "stays in the cart, marked");
  assert.equal(Number(amber.price), 22);
  const lotus = lines.find((l) => l.upc === "099999999990");
  assert.equal(Number(lotus.price), 12);
  assert.equal(lotus.previousPrice, null, "another vendor's line is untouched");
  assert.equal(lotus.missingFromListAt, null);

  // Adding still works right after another vendor's upload.
  const again = await post("/api/price-list/cart/items", { offerId: (await offer("099999999990")).id, quantity: 1 });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((await db.PriceListCartItem.findOne({ where: { upc: "099999999990" }, raw: true })).quantity, 4);
});

test("a vendor's list can't be removed while its items are in the cart; removing another doesn't lock anything", async () => {
  await uploadList(cedarFile({ extraTab: false }), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  const otherFile = workbookFile({ List: [["UPC", "Name", "Cost"], ["099999999990", "Lotus Mist", 12]] });
  await uploadList(otherFile, { vendorName: "Lotus Lane Supply", columnMapping: { upc: "UPC", name: "Name", price: "Cost" } });
  const rose = await db.PriceListOffer.findOne({ where: { upc: "012345678905" }, raw: true });
  await post("/api/price-list/cart/items", { offerId: rose.id, quantity: 1 });

  const cedar = await db.PriceListUpload.findOne({ where: { vendorName: "Cedar Bay Wholesale" }, raw: true });
  const lotus = await db.PriceListUpload.findOne({ where: { vendorName: "Lotus Lane Supply" }, raw: true });
  assert.equal((await del(`/api/price-list/uploads/${cedar.id}`)).status, 409);
  assert.equal((await del(`/api/price-list/uploads/${lotus.id}`)).status, 200);
  const add = await post("/api/price-list/cart/items", { offerId: rose.id, quantity: 1 });
  assert.equal(add.status, 200, JSON.stringify(add.body));
});

test("search: products A to Z, each one's vendors cheapest first, filters by vendor and brand, with totals", async () => {
  const mapping = { upc: "UPC", name: "Name", brand: "Brand", price: "Cost" };
  const list = (rows) => workbookFile({ List: [["UPC", "Name", "Brand", "Cost"], ...rows] });
  await uploadList(list([["012345678905", "Rose Oud 100ml", "Test House", 19]]), { vendorName: "Alder Supply", columnMapping: mapping });
  await uploadList(list([["012345678905", "Rose Oud 100ml", "Test House", 17.5], ["012345678912", "Rose Water", "Other Brand", 4]]), {
    vendorName: "Zephyr Wholesale",
    columnMapping: mapping,
  });

  const all = await get("/api/price-list/search?query=rose");
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.deepEqual([all.body.total, all.body.products, all.body.offset, all.body.nextOffset], [3, 2, 0, null]);
  // "Other Brand Rose Water" before "Test House Rose Oud".
  assert.deepEqual(all.body.offers.map((o) => [o.productName, o.vendorName, o.price]), [
    ["Rose Water", "Zephyr Wholesale", 4],
    ["Rose Oud 100ml", "Zephyr Wholesale", 17.5],
    ["Rose Oud 100ml", "Alder Supply", 19],
  ]);

  const byVendor = await get(`/api/price-list/search?query=rose&vendors[]=${encodeURIComponent("Alder Supply")}`);
  assert.deepEqual(byVendor.body.offers.map((o) => o.vendorName), ["Alder Supply"]);

  const byBrand = await get(`/api/price-list/search?brand=${encodeURIComponent("Test House")}`);
  assert.deepEqual(byBrand.body.offers.map((o) => o.price), [17.5, 19]);

  const nothing = await get("/api/price-list/search?query=");
  assert.deepEqual(nothing.body, { offers: [], total: 0, products: 0, limit: 200, offset: 0, nextOffset: null });

  const brands = await get("/api/price-list/brands");
  assert.deepEqual(brands.body, ["Other Brand", "Test House"]);
});

test("search A to Z: by the name on the card (our product's when matched), capitals and marks ignored, sizes by number, dear items included", async () => {
  await db.Products.create({ sku: "ZT-1", brand: "Amber Lane", itemName: "Night", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", upc: "12345678905", quantity: 3 });
  await db.Products.create({ sku: "ZT-2", brand: "Amber Lane", itemName: "Night", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", upc: "012345678912", quantity: 3 });
  const mapping = { upc: "UPC", name: "Name", brand: "Brand", price: "Cost" };
  const list = (rows) => workbookFile({ List: [["UPC", "Name", "Brand", "Cost"], ...rows] });
  await uploadList(
    list([
      // The vendor's own names would sort these last; our products' names ("Amber Lane Night 50 ml") put them first.
      ["012345678912", "ZZ night edp 100", "", 30],
      ["012345678905", "ZZ night edp 50", "", 90],
      ["", "zebra edp", "", 1],
      ["", "Lancôme edp", "", 500],
      ["", "lancome edp two", "", 2],
      ["", "\"Bold\" edp", "", 3],
      ["", "212 edp", "", 400],
      ["", "9 am edp", "", 5],
      ["000012340000", "Cedar edp dear", "", 70],
    ]),
    { vendorName: "Alder Supply", columnMapping: mapping }
  );
  // The same barcode written without its zeros, under a name that would sort elsewhere: one card, named by the cheapest.
  await uploadList(list([["12340000", "Yew edp cheap", "", 60]]), { vendorName: "Zephyr Wholesale", columnMapping: mapping });

  const res = await get("/api/price-list/search?query=edp");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.offers.map((o) => o.productName), [
    "9 am edp",
    "212 edp",
    "ZZ night edp 50",
    "ZZ night edp 100",
    '"Bold" edp',
    "Lancôme edp",
    "lancome edp two",
    "Yew edp cheap",
    "Cedar edp dear",
    "zebra edp",
  ]);
  assert.deepEqual([res.body.total, res.body.products], [10, 9]);

  // Linked by hand to our product: sorted under our product's name from then on.
  const zebra = res.body.offers.find((o) => o.productName === "zebra edp");
  assert.equal((await post("/api/price-list/links", { offerId: zebra.id, sku: "ZT-1" })).status, 200);
  const after = await get("/api/price-list/search?query=edp");
  assert.deepEqual(after.body.offers.slice(2, 5).map((o) => o.productName), ["zebra edp", "ZZ night edp 50", "ZZ night edp 100"]);
  assert.equal(after.body.products, 8);
});

test("search A to Z: a long result comes in batches that never skip, repeat or split a product", async () => {
  const mapping = { upc: "UPC", name: "Name", price: "Cost" };
  const list = (rows) => workbookFile({ List: [["UPC", "Name", "Cost"], ...rows] });
  const upc = (i) => String(700000000000 + i);
  // 450 products: the first in the alphabet is the dearest. Every third one is also on a second vendor's list, cheaper.
  const rows = [...Array(450)].map((_, i) => [upc(i), `Batch Item ${i + 1}`, 1000 - i]);
  await uploadList(list([...rows].reverse()), { vendorName: "Alder Supply", columnMapping: mapping });
  await uploadList(list(rows.filter((_, i) => i % 3 === 0).map(([code, name, cost]) => [code, name, cost - 5])), {
    vendorName: "Zephyr Wholesale",
    columnMapping: mapping,
  });

  const seen = [];
  const sizes = [];
  let offset = 0;
  while (offset !== null) {
    const res = await get(`/api/price-list/search?query=batch&offset=${offset}`);
    assert.deepEqual([res.body.total, res.body.products, res.body.offset], [600, 450, offset]);
    sizes.push(new Set(res.body.offers.map((o) => o.upc)).size);
    seen.push(...res.body.offers);
    offset = res.body.nextOffset;
  }
  assert.deepEqual(sizes, [200, 200, 50]);
  const expected = rows.flatMap(([code, name], i) => (i % 3 === 0 ? [[code, name, "Zephyr Wholesale"], [code, name, "Alder Supply"]] : [[code, name, "Alder Supply"]]));
  assert.deepEqual(seen.map((o) => [o.upc, o.productName, o.vendorName]), expected);

  const past = await get("/api/price-list/search?query=batch&offset=9000");
  assert.deepEqual([past.body.offers.length, past.body.nextOffset, past.body.products], [0, null, 450]);
  const odd = await get("/api/price-list/search?query=batch&offset=-5");
  assert.equal(odd.body.offset, 0);
});

test("Add selected: many lines in one go, quantities capped, an item from a replaced list skipped and named", async () => {
  await uploadList(cedarFile({ extraTab: false }), { vendorName: "Cedar Bay Wholesale", columnMapping: CEDAR_COLUMNS });
  const otherFile = workbookFile({ List: [["UPC", "Name", "Cost", "Avail"], ["099999999990", "Lotus Mist", 12, 50]] });
  await uploadList(otherFile, { vendorName: "Lotus Lane Supply", columnMapping: { upc: "UPC", name: "Name", price: "Cost", qty: "Avail" } });
  const offer = (upc) => db.PriceListOffer.findOne({ where: { upc }, raw: true });
  const rose = await offer("012345678905");
  const amber = await offer("012345678912");
  const lotus = await offer("099999999990");
  await post("/api/price-list/cart/items", { offerId: rose.id, quantity: 2 });

  const res = await post("/api/price-list/cart/items/bulk", {
    items: [
      { offerId: rose.id, quantity: 3 },
      { offerId: amber.id, quantity: 20 },
      { offerId: lotus.id, quantity: 4 },
      { offerId: lotus.id, quantity: 1 },
    ],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.message, "Added 3 lines from 2 vendors to the cart.");
  assert.equal(res.body.warning, "Capped to what the vendor has: Amber Night 50ml (Cedar Bay Wholesale has 12).");
  assert.deepEqual(res.body.skipped, []);
  assert.equal(res.body.cartItems.length, 3, "the answer carries the cart, as for one item");
  const qty = async (upc) => (await db.PriceListCartItem.findOne({ where: { upc }, raw: true })).quantity;
  assert.equal(await qty("012345678905"), 5, "added to the line already there");
  assert.equal(await qty("012345678912"), 12);
  assert.equal(await qty("099999999990"), 5, "the same item twice adds up");

  // Cedar Bay uploads a new list: its old offers are gone. Lotus still goes in; Rose Oud is named as skipped.
  await uploadList(workbookFile({ Fragrance: [CEDAR_HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 17.9, 40]] }), {
    vendorName: "Cedar Bay Wholesale",
  });
  const later = await post("/api/price-list/cart/items/bulk", { items: [{ offerId: rose.id, quantity: 1 }, { offerId: lotus.id, quantity: 1 }] });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  assert.equal(later.body.message, "Added 1 line from 1 vendor to the cart.");
  assert.deepEqual(later.body.skipped, [rose.id]);
  assert.match(later.body.warning, /1 item is no longer on an active price list and was not added/);
  assert.equal(await qty("099999999990"), 6);

  const none = await post("/api/price-list/cart/items/bulk", { items: [{ offerId: rose.id, quantity: 1 }] });
  assert.equal(none.status, 404);
  assert.equal((await post("/api/price-list/cart/items/bulk", { items: [] })).status, 400);
  assert.equal((await post("/api/price-list/cart/items/bulk", { items: [{ offerId: lotus.id, quantity: 0 }] })).status, 400);
  assert.equal(await qty("099999999990"), 6, "a refused request adds nothing");
});
