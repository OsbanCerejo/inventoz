"use strict";

// Change a SKU everywhere: test data in every place of the list, and a copy of the whole database as text to compare.

const { QueryTypes } = require("sequelize");
const { allPlaces } = require("../../modules/skuChange/places");

const columnsOf = async (db) => {
  const rows = await db.sequelize.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS type, COLUMN_TYPE AS full, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS def, EXTRA AS extra, COLUMN_KEY AS k, CHARACTER_MAXIMUM_LENGTH AS len
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    { type: QueryTypes.SELECT }
  );
  const tables = new Map();
  for (const r of rows) {
    const t = r.t.toLowerCase();
    if (t.startsWith("zz")) continue;
    if (!tables.has(t)) tables.set(t, []);
    tables.get(t).push(r);
  }
  return tables;
};

/** Every table as text: table → rows, each column → exact text (dates with their fractions, JSON as MySQL prints it). */
const dump = async (db, { skip = [] } = {}) => {
  const tables = await columnsOf(db);
  const out = {};
  for (const [t, columns] of tables) {
    if (skip.includes(t)) continue;
    // eslint-disable-next-line no-await-in-loop
    const rows = await db.sequelize.query(`SELECT ${columns.map((c) => `CAST(\`${c.c}\` AS CHAR CHARACTER SET utf8mb4) AS \`${c.c}\``).join(", ")} FROM \`${t}\``, { type: QueryTypes.SELECT });
    if (rows.length) out[t] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
};

// Columns that the database only accepts certain values in.
const ACCEPTED = { paymentholds: { reason: "other" } };

let n = 1000;
/** Inserts one row, filling every column that must have a value with something harmless. No foreign key is checked. */
const insertRow = async (db, table, values, tables) => {
  const columns = tables.get(table.toLowerCase());
  if (!columns) throw new Error(`No table ${table}`);
  n += 1;
  const row = {};
  for (const c of columns) {
    if (values[c.c] !== undefined) row[c.c] = values[c.c];
    else if (ACCEPTED[table.toLowerCase()]?.[c.c]) row[c.c] = ACCEPTED[table.toLowerCase()][c.c];
    else if (/auto_increment/i.test(c.extra) || /GENERATED/.test(c.extra.replace("DEFAULT_GENERATED", ""))) continue;
    else if (c.nullable === "YES" || c.def !== null) continue;
    else if (["int", "bigint", "smallint", "tinyint", "decimal", "double", "float"].includes(c.type)) row[c.c] = c.type === "tinyint" ? 0 : n;
    else if (c.type === "datetime" || c.type === "timestamp") row[c.c] = "2026-05-04 03:02:01";
    else if (c.type === "date") row[c.c] = "2026-05-04";
    else if (c.type === "year") row[c.c] = 2026;
    else if (c.type === "json") row[c.c] = "{}";
    else if (c.type === "enum") row[c.c] = /^enum\('([^']*)'/.exec(c.full)[1];
    else row[c.c] = `t${n}`.slice(0, Number(c.len) || 10);
  }
  const names = Object.keys(row);
  await db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query("SET FOREIGN_KEY_CHECKS = 0", { transaction });
    await db.sequelize.query(`INSERT INTO \`${table}\` (${names.map((c) => `\`${c}\``).join(", ")}) VALUES (${names.map((c) => `:${c}`).join(", ")})`, { replacements: row, transaction });
    await db.sequelize.query("SET FOREIGN_KEY_CHECKS = 1", { transaction });
  });
  return row;
};

/** What a field of this kind looks like in real life, with the SKU in it. */
const sample = (column, field, sku) => {
  if (column === "compositeSku" || column === "inboundCompositeSku") return `${sku}-9-3-2026-a`;
  if (column === "compositeSalesSku") return `${sku}-12-31-2025`;
  return {
    sku,
    scan: sku,
    text: `Linked product ${sku} to item #${sku}.`,
    typed: `should be\n${sku}\nsaid the vendor (${sku})`,
    json: `{"sku": "${sku}", "big": 12345678901234567890, "stock": {"${sku}": 3}, "list": ["${sku}_lot_of_3", null, 1.5], "note": "line\\n${sku}"}`,
    textJson: `{"errors":[{"message":"SKU ${sku} not found"}],"n":12345678901234567890}`,
  }[field.kind];
};

/** One row for every place, with the SKU in every field of it. Returns table → what was inserted. */
const seedEverywhere = async (db, sku, { skipTables = [] } = {}) => {
  const tables = await columnsOf(db);
  const seeded = {};
  for (const place of allPlaces()) {
    if (["Products", ...skipTables].includes(place.table)) continue;
    const columns = tables.get(place.table.toLowerCase());
    const values = {};
    for (const [c, f] of Object.entries(place.fields)) {
      const max = Number(columns.find((x) => x.c === c)?.len) || Infinity;
      let v = sample(c, f, sku);
      if (v.length > max) v = f.kind === "typed" ? `see ${sku}` : sku;
      values[c] = v;
    }
    if (place.table === "tiktokShipmentItems" || place.table === "whatnotShipmentItems") Object.assign(values, { status: "completed", closedAt: "2026-05-05 10:00:00" });
    if (place.table === "product_fragrance_notes") {
      // This one's keys are real foreign keys, so its note has to exist.
      await insertRow(db, "fragrance_notes", {}, tables); // eslint-disable-line no-await-in-loop
      const [[note]] = await db.sequelize.query("SELECT MAX(id) AS id FROM fragrance_notes"); // eslint-disable-line no-await-in-loop
      values.noteId = note.id;
    }
    // eslint-disable-next-line no-await-in-loop
    seeded[place.table] = await insertRow(db, place.table, values, tables);
  }
  return seeded;
};

module.exports = { columnsOf, dump, insertRow, seedEverywhere, sample };
