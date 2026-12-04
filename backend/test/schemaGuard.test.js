"use strict";

// R0.4: the schema guard that replaces startup sequelize.sync().

require("./support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { prepareDatabase, loadModels } = require("./support/db");
const { startApp } = require("./support/http");
const { createUser } = require("./support/fixtures");
const schemaGuard = require("../core/schema/schemaGuard");

let db;
let app;
let admin;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  admin = await createUser(db, { role: "admin" });
  app = await startApp((a) => a.use("/api/purchasing", require("../modules/purchasing").router));
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

test("a current database passes, and every model's table exists", async () => {
  const report = await schemaGuard.check(db.sequelize, { models: db });
  assert.equal(report.ok, true, schemaGuard.describe(report));
  assert.deepEqual(report.pending, []);
  assert.deepEqual(report.missingTables, []);
  // Recorded in production's history but not in the repository (see the addendum, §24.4).
  assert.ok(report.unknownApplied.includes("20241201_add_name_to_users.js"));
});

test("a migration shipped with the build but not applied makes the schema not current", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-migrations-"));
  try {
    schemaGuard.listMigrationFiles().forEach((f) => fs.copyFileSync(path.join(__dirname, "..", "migrations", f), path.join(dir, f)));
    fs.writeFileSync(path.join(dir, "29991231_not_yet_applied.js"), "module.exports = { up() {}, down() {} };\n");
    const report = await schemaGuard.check(db.sequelize, { migrationsDir: dir, models: db });
    assert.equal(report.ok, false);
    assert.deepEqual(report.pending, ["29991231_not_yet_applied.js"]);
    assert.match(schemaGuard.describe(report), /1 pending migration/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a model whose table is missing is reported, never created", async () => {
  const fake = { getTableName: () => "tableThatDoesNotExist" };
  const report = await schemaGuard.check(db.sequelize, { models: { ...db, Fake: fake } });
  assert.equal(report.ok, false);
  assert.deepEqual(report.missingTables, ["tableThatDoesNotExist"]);
  const [rows] = await db.sequelize.query("SHOW TABLES LIKE 'tableThatDoesNotExist'");
  assert.equal(rows.length, 0);
});

test("Purchasing answers 503 while the schema is not current, and works once it is", async () => {
  schemaGuard.setReportForTests({ ok: false, pending: ["29991231_not_yet_applied.js"], missingTables: [], checkedAt: "x" });
  const blocked = await app.request("GET", "/api/purchasing/features", { token: admin.token });
  assert.equal(blocked.status, 503);
  assert.deepEqual(blocked.body.pendingMigrations, ["29991231_not_yet_applied.js"]);

  await schemaGuard.check(db.sequelize, { models: db });
  const open = await app.request("GET", "/api/purchasing/features", { token: admin.token });
  assert.equal(open.status, 200);
});

test("Purchasing answers 503 before the guard has run at all (database unreachable at startup)", async () => {
  schemaGuard.setReportForTests(null);
  const res = await app.request("GET", "/api/purchasing/features", { token: admin.token });
  assert.equal(res.status, 503);
  await schemaGuard.check(db.sequelize, { models: db });
});
