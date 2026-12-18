"use strict";

// Change a SKU everywhere: the list of places is complete. When this fails because a new table stores a SKU, add the
// table to modules/skuChange/places.js (or the module's own skuPlaces.js); when its field only sounds like a SKU, say so
// in notSkus there.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../support/db");
const { allPlaces, notSkus } = require("../../modules/skuChange/places");
const { columnsOf } = require("./helpers");

let db;
let tables;
before(async () => {
  await prepareDatabase();
  db = loadModels();
  tables = await columnsOf(db);
});
after(async () => {
  await db.sequelize.close();
});

const listed = () => new Map(allPlaces().map((p) => [p.table.toLowerCase(), p]));

test("every field that holds a SKU, a sticker or JSON is in the list, or is known not to hold one", () => {
  const places = listed();
  const ruledOut = notSkus();
  const missing = [];
  for (const [table, columns] of tables) {
    for (const c of columns) {
      const looksLikeSku = /sku|sticker|barcode|scannedvalue/i.test(c.c) && ["varchar", "char", "text", "mediumtext", "longtext"].includes(c.type);
      if (!looksLikeSku && c.type !== "json") continue;
      const inList = places.get(table) && Object.keys(places.get(table).fields).some((f) => f.toLowerCase() === c.c.toLowerCase());
      const known = ruledOut[`${table}.${c.c.toLowerCase()}`] || ruledOut[`${table}.*`];
      if (!inList && !known) missing.push(`${table}.${c.c}`);
    }
  }
  assert.deepEqual(missing, [], `Add these to modules/skuChange/places.js:\n${missing.join("\n")}`);
});

test("every place in the list exists, with its key, and no date moves by itself", () => {
  const wrong = [];
  const seen = new Set();
  for (const p of allPlaces()) {
    const columns = tables.get(p.table.toLowerCase());
    if (seen.has(p.table.toLowerCase())) wrong.push(`${p.table} is in the list twice`);
    seen.add(p.table.toLowerCase());
    if (!columns) {
      wrong.push(`${p.table} is not a table`);
      continue;
    }
    const has = new Map(columns.map((c) => [c.c, c]));
    for (const c of [...p.key, ...p.still, ...p.packages, ...(p.recent ? [p.recent] : []), ...Object.keys(p.fields)]) if (!has.has(c)) wrong.push(`${p.table}.${c} does not exist`);
    for (const [c, f] of Object.entries(p.fields)) {
      if (has.get(c) && (has.get(c).type === "json") !== (f.kind === "json")) wrong.push(`${p.table}.${c} is ${has.get(c).type}, listed as ${f.kind}`);
      if (f.with && !p.fields[f.with]) wrong.push(`${p.table}.${c} goes with an unknown field`);
    }
    for (const c of columns) if (/on update/i.test(c.extra) && !p.still.includes(c.c)) wrong.push(`${p.table}.${c.c} would move by itself: add it to still`);
    const key = columns.filter((c) => c.k === "PRI").map((c) => c.c);
    if (key.length && key.join() !== p.key.join()) wrong.push(`${p.table}: the key is ${key}, listed as ${p.key}`);
  }
  assert.deepEqual(wrong, []);
});

test("a table that only a foreign key ties to a product's SKU is marked as such", async () => {
  const [rows] = await db.sequelize.query(
    `SELECT LOWER(k.TABLE_NAME) AS t, r.UPDATE_RULE AS rule FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA = DATABASE() AND LOWER(k.REFERENCED_TABLE_NAME) = 'products' AND LOWER(k.TABLE_NAME) NOT LIKE 'zz%'`
  );
  const places = listed();
  assert.deepEqual(rows.map((r) => `${r.t} ${r.rule}`), ["product_fragrance_notes CASCADE"]);
  assert.equal(places.get("product_fragrance_notes").cascade, true);
});
