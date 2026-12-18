"use strict";

// Change a SKU everywhere, release 1 (docs/sku-change/SKU-CHANGE-PLAN.md): after a change nothing but the private record
// knows the old SKU, nothing else moves, and it is all or nothing.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createProduct } = require("../support/fixtures");
const { createSkuChange } = require("../../modules/skuChange");
const { allPlaces } = require("../../modules/skuChange/places");
const { createReplacer } = require("../../modules/skuChange/replace");
const { columnsOf, dump, insertRow, seedEverywhere, sample } = require("./helpers");

const OLD = "DIO-FR-US-00012";
const NEW = "DIO-FR-SE-00077";
const OTHER = "DIO-FR-US-00013";
const quiet = { log: () => {}, error: () => {} };
const REASON = "Wrong condition in the SKU";

let db;
let tables;
let service;
let changed;
const linkedSkus = new Set();
const linked = { knownOf: async (skus) => new Set(skus.map((s) => s.toUpperCase()).filter((s) => linkedSkus.has(s))) };
let rid = 0;
const requestId = () => `sku-test-${Date.now()}-${(rid += 1)}`;

const q = async (sql, replacements = {}) => (await db.sequelize.query(sql, { replacements }))[0];
const one = async (sql, replacements) => (await q(sql, replacements))[0];
const product = (sku, extra = {}) => createProduct(db, { sku, quantity: 14, brand: "Dior", itemName: "Sauvage", ...extra });
const change = (from, to, extra = {}) => service.change({ changes: [{ from, to }], reason: REASON, stepsDone: true, ...extra }, null, requestId());
const refused = (promise, code) =>
  assert.rejects(promise, (e) => {
    assert.equal(e.code, code, `${e.code}: ${e.message}`);
    assert.ok(e.status >= 400 && e.status < 500, String(e.status));
    return true;
  });

before(async () => {
  await prepareDatabase();
  db = loadModels();
  tables = await columnsOf(db);
  ({ service } = createSkuChange({ sequelize: db.sequelize, linked, jobs: false, log: quiet, onChanged: (c) => changed.push(...c) }));
});
after(async () => {
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  linkedSkus.clear();
  changed = [];
});

const PRIVATE = ["skuchanges"];
const mentions = (copy, sku) => Object.entries(copy).flatMap(([t, rows]) => rows.filter((r) => r.toLowerCase().includes(sku.toLowerCase())).map((r) => `${t}: ${r.slice(0, 300)}`));
/** The copy of the database with one SKU written in the place of another. */
const swapped = (copy, from, to) => Object.fromEntries(Object.entries(copy).map(([t, rows]) => [t, rows.map((r) => r.split(from).join(to)).sort()]));
const sameDatabase = (actual, expected) => {
  for (const t of new Set([...Object.keys(expected), ...Object.keys(actual)])) assert.deepEqual(actual[t], expected[t], t);
};

test("a SKU in every place of the list becomes the new one, and nothing else in the database moves", async () => {
  await product(OLD);
  await product(OTHER);
  await q("UPDATE Products SET itemName = :n, alternativeSku = :a WHERE sku = :s", { n: `Sauvage (${OLD})`, a: OLD, s: OTHER });
  await q("UPDATE Products SET itemName = :n WHERE sku = :s", { n: `Sauvage (${OLD})`, s: OLD });
  await seedEverywhere(db, OLD);
  await seedEverywhere(db, OTHER);
  const before = await dump(db, { skip: PRIVATE });
  assert.ok(mentions(before, OLD).length > 40, "the test data covers the list");

  const seen = await service.preview({ changes: [{ from: OLD, to: NEW }] });
  sameDatabase(await dump(db), before); // a preview leaves nothing behind, not even a private record
  const result = await change(OLD, NEW);

  const after = await dump(db, { skip: PRIVATE });
  assert.deepEqual(mentions(after, OLD), [], "nothing shows the old SKU");
  // The whole database as text: the same as before, with the new SKU where the old one was. Dates included.
  sameDatabase(after, swapped(before, OLD, NEW));

  assert.equal(result.changes.length, 1);
  assert.deepEqual(result.changes[0].counts, seen.changes[0].counts, "the preview shows what happens");
  assert.equal(result.changes[0].total, seen.changes[0].total);
  const labels = new Set(result.changes[0].counts.map((c) => c.label));
  for (const p of allPlaces()) if (!p.derived && p.table !== "Products") assert.ok(labels.has(p.label), `${p.table} is counted as ${p.label}`);
  assert.deepEqual(changed.map((c) => [c.from, c.to]), [[OLD, NEW]]);

  const left = await service.left(result.changes[0].id);
  assert.deepEqual(left, { id: result.changes[0].id, from: OLD, to: NEW, usedAgain: false, left: [], stickers: 0 });

  // Changing it back gives exactly the database of before.
  await change(NEW, OLD);
  sameDatabase(await dump(db, { skip: PRIVATE }), before);
});

test("the full search finds the old SKU in a table nobody listed", async () => {
  await product(OLD);
  const { changes } = await change(OLD, NEW);
  await insertRow(db, "opexExpenses", { name: `Sample of ${OLD}` }, tables);
  const { left } = await service.left(changes[0].id);
  assert.deepEqual(left.map((l) => [l.table.toLowerCase(), l.column, l.rows]), [["opexexpenses", "name", 1]]);
  await refused(service.left(9999), "not_found");
});

test("what people see: the pages find the new SKU and know nothing of the old one", async () => {
  await product(OLD);
  await db.Logs.create({ timestamp: new Date(), type: "Product", action: "create", entityType: "product", entityId: OLD, changes: [{ sku: OLD }], newState: { sku: OLD, quantity: 3 } });
  await change(OLD, NEW);
  assert.equal(await db.Products.findByPk(OLD), null);
  const now = await db.Products.findByPk(NEW, { raw: true });
  assert.deepEqual([now.itemName, now.quantity, now.brand], ["Sauvage", "14", "Dior"]);
  const [log] = await db.Logs.findAll({ where: { entityId: NEW }, raw: true });
  assert.equal(log.newState.sku, NEW);
  assert.equal(await db.Logs.count(), 1, "the change itself isn't in the history");
  const recent = await service.recent();
  assert.deepEqual(recent.changes.map((c) => [c.from, c.to, c.reason, c.name]), [[OLD, NEW, REASON, "Dior Sauvage 3.4 oz"]]);
});

test("a brand's number counter goes above the new number, so it is never given out twice", async () => {
  await q("INSERT INTO Brands (brand, abbreviation, nextNumber) VALUES ('Dior', 'DIO', '77'), ('Chanel', 'CHA', '5')");
  await product(OLD);
  const { changes } = await change(OLD, NEW);
  assert.deepEqual(changes[0].counter, [{ brand: "Dior", from: 77, to: 78 }]);
  assert.deepEqual((await q("SELECT nextNumber FROM Brands ORDER BY id")).map((b) => b.nextNumber), ["78", "5"]);
  await change(NEW, "DIO-FR-SE-00003");
  assert.equal((await one("SELECT nextNumber FROM Brands WHERE abbreviation = 'DIO'")).nextNumber, "78", "never goes down");
});

test("refused, and nothing changes: unknown, taken, odd, linked or used SKUs", async () => {
  await product(OLD);
  await product(OTHER);
  await q("UPDATE Products SET upc = 'UPC-LIKE-1', alternativeSku = 'ALT-SKU-1' WHERE sku = :s", { s: OTHER });
  const before = await dump(db);
  await refused(change("DIO-FR-US-99999", NEW), "old_sku_unknown");
  await refused(change(OLD, OTHER), "is_merge");
  await refused(change(OLD, OTHER.toLowerCase()), "is_merge");
  await refused(change(OLD, "upc-like-1"), "used_elsewhere");
  await refused(change(OLD, "ALT-SKU-1"), "used_elsewhere");
  for (const bad of ["DIO FR SE 00077", "DIOFRSE00077", "DIO-FR-SE-00077!", "DIO-FR/SE-00077", "A-B", `DIO-${"X".repeat(60)}`, "DIO--FR", "DIO-FR-SE-1-2-2026"]) {
    await refused(change(OLD, bad), "new_sku_form");
  }
  for (const bad of ["A12-FR-00001", "AUC3-00001", "NON-AUCTION-ITEMS"]) await refused(change(OLD, bad), "new_sku_sticker");
  await refused(change(OLD, ""), "new_sku_missing");
  await refused(change("", NEW), "old_sku_missing");
  await refused(change(OLD, OLD), "same_sku");
  await refused(change(OLD.toLowerCase(), OLD), "same_sku");
  await refused(change(OLD, `${OLD}-B`), "new_contains_old");
  await refused(change(OLD, NEW, { reason: "x" }), "reason_missing");
  await refused(change(OLD, NEW, { stepsDone: false }), "steps_not_done");
  await refused(service.change({ changes: [{ from: OLD, to: NEW }], reason: REASON, stepsDone: true }, null, "x"), "request_id_required");
  linkedSkus.add(OLD);
  await refused(change(OLD, NEW), "linked");
  await refused(service.preview({ changes: [{ from: OLD, to: NEW }] }), "linked");
  linkedSkus.clear();
  linkedSkus.add(NEW);
  await refused(change(OLD, NEW), "linked");
  linkedSkus.clear();
  await insertRow(db, "marketplaceSales", { sku: NEW }, tables);
  await refused(change(OLD, NEW), "new_sku_has_records");
  await q("DELETE FROM marketplaceSales WHERE sku = :s", { s: NEW });
  sameDatabase(await dump(db), before);
});

test("orders, scans and notes that already mention the new SKU don't stand in the way; its old totals go", async () => {
  await product(OLD);
  await insertRow(db, "tiktokShipmentScans", { scannedValue: NEW, message: `No product found for ${NEW}`, result: "unexpected", productSku: null }, tables);
  await insertRow(db, "tiktokShipmentItems", { stickerNumber: NEW, status: "ready" }, tables);
  await insertRow(db, "skuSalesSummary", { sku: NEW, platform: "tiktok", year: 2025, month: 3, qty: 9 }, tables);
  await insertRow(db, "skuSalesSummary", { sku: OLD, platform: "tiktok", year: 2025, month: 3, qty: 2 }, tables);
  await change(OLD, NEW);
  assert.deepEqual((await q("SELECT sku, qty FROM skuSalesSummary")).map((r) => [r.sku, r.qty]), [[NEW, 2]]);
});

test("only the capitals change", async () => {
  await product("dio-fr-us-00012");
  await seedEverywhere(db, "dio-fr-us-00012");
  const before = await dump(db, { skip: PRIVATE });
  await change("DIO-fr-US-00012", OLD);
  sameDatabase(await dump(db, { skip: PRIVATE }), swapped(before, "dio-fr-us-00012", OLD));
  assert.equal((await db.Products.findByPk(OLD, { raw: true })).sku, OLD);
});

test("several that depend on each other are done together: a chain, a swap, a circle of three", async () => {
  const [A, B, C, D] = ["DIO-FR-SE-00001", "DIO-FR-SE-00002", "DIO-FR-SE-00003", "DIO-FR-SE-00004"];
  const names = async () => Object.fromEntries((await q("SELECT sku, itemName FROM Products")).map((p) => [p.sku, p.itemName]));
  const salesOf = async () => Object.fromEntries((await q("SELECT sku, orderId FROM marketplaceSales")).map((p) => [p.sku, p.orderId]));
  for (const [sku, name] of [[A, "a"], [B, "b"], [C, "c"]]) {
    await product(sku, { itemName: name });
    await insertRow(db, "marketplaceSales", { sku, orderId: `sold ${name}` }, tables);
  }
  const go = (...pairs) => service.change({ changes: pairs.map(([from, to]) => ({ from, to })), reason: REASON, stepsDone: true }, null, requestId());

  const checked = await service.check({ changes: [{ from: A, to: B }, { from: B, to: C }, { from: C, to: D }] });
  assert.deepEqual(checked.groups, [[2, 1, 0]]);
  assert.ok(checked.lines.every((l) => !l.error), JSON.stringify(checked));
  await refused(go([A, B]), "is_merge");
  await go([A, B], [B, C], [C, D]);
  assert.deepEqual(await names(), { [B]: "a", [C]: "b", [D]: "c" });
  assert.deepEqual(await salesOf(), { [B]: "sold a", [C]: "sold b", [D]: "sold c" });

  const seen = await service.preview({ changes: [{ from: B, to: C }, { from: C, to: B }] });
  assert.deepEqual(seen.changes.map((c) => [c.from, c.to, c.total, c.product.name]), [[B, C, 1, "Dior a 3.4 oz"], [C, B, 1, "Dior b 3.4 oz"]]);
  await go([B, C], [C, B]);
  assert.deepEqual(await names(), { [C]: "a", [B]: "b", [D]: "c" });
  assert.deepEqual(await salesOf(), { [C]: "sold a", [B]: "sold b", [D]: "sold c" });

  await go([C, B], [B, D], [D, C]);
  assert.deepEqual(await names(), { [B]: "a", [D]: "b", [C]: "c" });
  assert.deepEqual(await salesOf(), { [B]: "sold a", [D]: "sold b", [C]: "sold c" });
  assert.deepEqual(mentions(await dump(db, { skip: PRIVATE }), "ZZTMP"), [], "the parking name is gone");
  const list = await service.recent();
  assert.equal(list.changes.length, 8);
  assert.equal(JSON.stringify(list).includes("ZZTMP"), false);
  await refused(go([B, OLD], [D, NEW]), "not_one_group");
  assert.equal((await service.left(list.changes[0].id)).usedAgain, true, "a swapped SKU belongs to the other product now");
});

test("a swap of two SKUs in every place of the list: each row goes to the other SKU, and nothing else moves", async () => {
  const [A, B] = ["DIO-FR-SE-00001", "DIO-FR-SE-00002"];
  await product(A, { itemName: "a" });
  await product(B, { itemName: "b" });
  await seedEverywhere(db, A);
  await seedEverywhere(db, B);
  const before = await dump(db, { skip: PRIVATE });
  await service.change({ changes: [{ from: A, to: B }, { from: B, to: A }], reason: REASON, stepsDone: true }, null, requestId());
  sameDatabase(await dump(db, { skip: PRIVATE }), swapped(swapped(swapped(before, A, "<a>"), B, A), "<a>", B));
});

test("a swap keeps notes apart that mention both SKUs", async () => {
  const [A, B] = ["DIO-FR-SE-00001", "DIO-FR-SE-00002"];
  await product(A);
  await product(B);
  await insertRow(db, "invoiceTrackerInvoices", { notes: `${A} came instead of ${B}` }, tables);
  const swap = { changes: [{ from: A, to: B }, { from: B, to: A }] };
  const seen = await service.preview(swap);
  assert.equal(JSON.stringify(seen).includes("ZZTMP"), false, "the parking name is never shown");
  await service.change({ ...swap, reason: REASON, stepsDone: true }, null, requestId());
  assert.equal((await one("SELECT notes FROM invoiceTrackerInvoices")).notes, `${B} came instead of ${A}`);
});

test("checking a list: each line says what is wrong with it, and what depends on it", async () => {
  await product(OLD);
  await product(OTHER);
  linkedSkus.add("DIO-FR-US-00050");
  await product("DIO-FR-US-00050");
  const { lines, groups } = await service.check({
    changes: [
      { from: OLD.toLowerCase(), to: NEW.toLowerCase() },
      { from: "NOPE-FR-US-00001", to: "DIO-FR-SE-00100" },
      { from: OTHER, to: "bad sku" },
      { from: "DIO-FR-US-00050", to: "DIO-FR-SE-00050" },
      { from: "X-1", to: "" },
    ],
  });
  assert.deepEqual(lines.map((l) => l.error?.code ?? null), [null, "old_sku_unknown", "new_sku_form", "linked", "new_sku_missing"]);
  assert.deepEqual([lines[0].from, lines[0].to, lines[0].product.stock], [OLD, NEW, 14], "as the product writes it; the new one in capitals");
  assert.deepEqual(groups, [[0]]);
  const twice = await service.check({ changes: [{ from: OLD, to: NEW }, { from: OTHER, to: NEW }] });
  assert.deepEqual(twice.lines.map((l) => l.error.code), ["is_merge", "is_merge"]);
  const same = await service.check({ changes: [{ from: OLD, to: NEW }, { from: OLD, to: "DIO-FR-SE-00100" }] });
  assert.deepEqual(same.lines.map((l) => l.error.code), ["listed_twice", "listed_twice"]);
  const waits = await service.check({ changes: [{ from: OLD, to: OTHER }, { from: OTHER, to: "bad sku" }] });
  assert.deepEqual(waits.lines.map((l) => l.error.code), ["depends", "new_sku_form"]);
  await refused(service.check({ changes: [] }), "nothing_to_check");
  await refused(service.check({ changes: Array.from({ length: 201 }, () => ({ from: OLD, to: NEW })) }), "list_too_long");
});

test("when one place can't be changed, nothing is", async () => {
  await product(OLD);
  await seedEverywhere(db, OLD);
  const before = await dump(db);
  await q("CREATE TRIGGER zz_block BEFORE UPDATE ON whatnotLogs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'blocked by the test'");
  try {
    await assert.rejects(change(OLD, NEW), /blocked by the test/);
  } finally {
    await q("DROP TRIGGER zz_block");
  }
  sameDatabase(await dump(db), before);
  await change(OLD, NEW);
});

test("a row that can't let go of the old SKU cancels the change, and the message says where", async () => {
  await product(OLD);
  await insertRow(db, "priceListProductLinks", { sku: OLD }, tables);
  const before = await dump(db);
  await q("CREATE TRIGGER zz_stubborn BEFORE UPDATE ON priceListProductLinks FOR EACH ROW SET NEW.sku = OLD.sku");
  try {
    await assert.rejects(change(OLD, NEW), (e) => e.code === "old_sku_left" && /Price List links/.test(e.message));
  } finally {
    await q("DROP TRIGGER zz_stubborn");
  }
  sameDatabase(await dump(db), before);
});

test("a double click makes one change; the same request for another change is refused", async () => {
  await product(OLD);
  await product(OTHER);
  const id = requestId();
  const body = { changes: [{ from: OLD, to: NEW }], reason: REASON, stepsDone: true };
  const answers = await Promise.all([service.change(body, null, id).catch((e) => e), service.change(body, null, id).catch((e) => e)]);
  for (const a of answers) assert.ok(a.changes, a.message);
  assert.deepEqual(answers.map((a) => a.replayed).sort(), [false, true]);
  assert.equal((await one("SELECT COUNT(*) AS n FROM skuChanges")).n, 1);
  const again = await service.change(body, null, id);
  assert.equal(again.replayed, true);
  assert.deepEqual([again.changes[0].from, again.changes[0].to], [OLD, NEW]);
  await refused(service.change({ ...body, changes: [{ from: OTHER, to: "DIO-FR-SE-00500" }] }, null, id), "request_id_reused");
  assert.equal(changed.length, 1, "what follows a change happens once");
});

test("a plain number as a SKU: its UPC fields and people's notes stay, and the preview says so", async () => {
  const number = "3614272225695";
  await product(number);
  await product(OTHER);
  await q("UPDATE Products SET upc = :n WHERE sku = :s", { n: number, s: OTHER });
  await insertRow(db, "marketplaceSales", { sku: number }, tables);
  await insertRow(db, "whatnotLogs", { barcode: number, sku: OTHER }, tables);
  await insertRow(db, "invoiceTrackerInvoices", { notes: `UPC ${number} short` }, tables);
  const seen = await service.preview({ changes: [{ from: number, to: NEW }] });
  assert.ok(seen.changes[0].warnings.some((w) => /plain number/.test(w)));
  await change(number, NEW);
  assert.deepEqual(await q("SELECT sku FROM marketplaceSales"), [{ sku: NEW }]);
  assert.deepEqual(await q("SELECT barcode, sku FROM whatnotLogs"), [{ barcode: number, sku: OTHER }]);
  assert.equal((await one("SELECT notes FROM invoiceTrackerInvoices")).notes, `UPC ${number} short`);
  assert.equal((await db.Products.findByPk(OTHER, { raw: true })).upc, number);
});

test("the preview says what doesn't fit, where the product is listed, and what people typed", async () => {
  await q("INSERT INTO Brands (brand, abbreviation, nextNumber) VALUES ('Dior', 'DIO', '100'), ('Chanel', 'CHA', '5')");
  await product(OLD);
  const image = `https://img.example.test/${OLD}.jpg`;
  await q("UPDATE Products SET category = 'Fragrance', `condition` = 'Unsealed', image = :image WHERE sku = :s", { image, s: OLD });
  await insertRow(db, "Listings", { sku: OLD, ebayBuy4LessToday: 3, walmartOneLifeLuxuries: 2 }, tables);
  const day = new Date().toISOString().slice(0, 10);
  for (const orderId of ["1", "2"]) await insertRow(db, "marketplaceSales", { sku: OLD, orderId, storeName: "Buy4LessToday", marketplace: "ebay", saleDate: day }, tables);
  await insertRow(db, "invoiceTrackerInvoices", { notes: `The vendor sent ${OLD} twice` }, tables);
  const [p] = (await service.preview({ changes: [{ from: OLD, to: "CHA-FR-SE-00012" }] })).changes;
  assert.deepEqual(p.warnings, [
    "CHA is the code of Chanel, but the product's brand is Dior.",
    "The SKU says Sealed, but the product says Unsealed.",
    "The address of the product's picture contains the old SKU and stays. Upload the picture again to change it.",
  ]);
  assert.deepEqual(p.listings, [{ name: "eBay Buy4LessToday", orders: 2 }, { name: "Walmart OneLifeLuxuries", orders: 0 }]);
  assert.deepEqual(p.typed, [{ label: "Invoice notes", from: `The vendor sent ${OLD} twice`, to: "The vendor sent CHA-FR-SE-00012 twice" }]);
  assert.equal(p.product.stock, 14);
  await change(OLD, "CHA-FR-SE-00012");
  assert.equal((await db.Products.findByPk("CHA-FR-SE-00012", { raw: true })).image, image);
});

test("the matcher and the search agree: a value that was changed is never found again", () => {
  const r = createReplacer({ oldSku: OLD, newSku: NEW });
  for (const p of allPlaces()) {
    for (const [c, f] of Object.entries(p.fields)) {
      const to = r.apply(f.kind, sample(c, f, OLD));
      assert.equal(r.apply(f.kind, to), to, `${p.table}.${c}`);
      assert.equal(to.includes(OLD), false, `${p.table}.${c}`);
    }
  }
});
