"use strict";

// Migration 20261215_speed_010_sku_indexes: adds three indexes, changes no data, safe to run again, and adds none where
// an index already starts with the same columns.

const env = require("./support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const { prepareDatabase, loadModels } = require("./support/db");
const migration = require("../migrations/20261215_speed_010_sku_indexes");

let db;
let conn;
let qi;

const columnsOf = async (table, name) => {
  const [rows] = await conn.query(`SHOW INDEX FROM \`${table}\` WHERE Key_name = ?`, [name]);
  return rows.sort((a, b) => a.Seq_in_index - b.Seq_in_index).map((r) => r.Column_name);
};
const present = async () => Promise.all(migration.INDEXES.map(async (i) => (await columnsOf(i.table, i.name)).join(",")));

before(async () => {
  await prepareDatabase();
  db = loadModels();
  qi = db.sequelize.getQueryInterface();
  conn = await mysql.createConnection(env.url);
});

after(async () => {
  await migration.up(qi); // leave the test database as the other tests expect it
  await conn.end();
  await db.sequelize.close();
});

test("the three indexes exist, up can run again, and down takes out only them", async () => {
  const all = ["sku,status", "sku", "productSku"];
  assert.deepEqual(await present(), all);
  await migration.up(qi);
  assert.deepEqual(await present(), all);
  const [before1] = await conn.query("SHOW INDEX FROM whatnotShipmentScans");
  await migration.down(qi);
  assert.deepEqual(await present(), ["", "", ""]);
  const [after1] = await conn.query("SHOW INDEX FROM whatnotShipmentScans");
  assert.equal(after1.length, before1.length - 1);
  await migration.down(qi);
  await migration.up(qi);
  assert.deepEqual(await present(), all);
});

test("an index that already does the job is not doubled; one that keeps only part of the SKU doesn't count", async () => {
  await migration.down(qi);
  await conn.query("ALTER TABLE Inbounds ADD INDEX other_sku_date (sku, date)");
  await conn.query("ALTER TABLE whatnotShipmentScans ADD INDEX other_prefix (productSku(20))");
  await migration.up(qi);
  assert.deepEqual(await present(), ["sku,status", "", "productSku"]);
  await conn.query("ALTER TABLE Inbounds DROP INDEX other_sku_date");
  await conn.query("ALTER TABLE whatnotShipmentScans DROP INDEX other_prefix");
});
