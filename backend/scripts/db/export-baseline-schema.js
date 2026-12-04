#!/usr/bin/env node
"use strict";

// Writes db/baseline/schema.sql: the structure of every table in a source database, with no rows except
// the SequelizeMeta migration names. Read-only against the source (a READ ONLY transaction).
//
// Use it on a local restored copy, never on production:
//   node scripts/db/export-baseline-schema.js --url mysql://root@127.0.0.1:3417/inv1130
//
// Production stores every table name in lower case (lower_case_table_names=1: all 68 tables in the Nov 30
// backup are lower case), and so does MySQL on Windows. The code spells them in mixed case ("Users",
// "invoiceTrackerInvoices") and works only because such a server ignores case. The baseline restores the
// spelling the code uses, recovered from the models and migrations, so it also loads on a case-sensitive
// server. The script stops if any table's spelling can't be found.

const fs = require("fs");
const path = require("path");
const mysql = require("mysql2/promise");
const { escape } = require("mysql2");
const { Sequelize, DataTypes } = require("sequelize");

const BACKEND = path.join(__dirname, "..", "..");
const OUT = path.join(BACKEND, "db", "baseline", "schema.sql");

const argValue = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
};

const isLocal = (host) => ["127.0.0.1", "localhost", "::1"].includes(String(host || "").toLowerCase());

// Real table names: every model's tableName, plus every table a migration creates or renames to.
const knownTableNames = () => {
  const names = new Map();
  const add = (name) => {
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  };
  add("SequelizeMeta");

  const sequelize = new Sequelize("x", "x", "x", { dialect: "mysql", logging: false });
  const modelsDir = path.join(BACKEND, "models");
  fs.readdirSync(modelsDir)
    .filter((f) => f.endsWith(".js") && f !== "index.js")
    .forEach((f) => {
      const model = require(path.join(modelsDir, f))(sequelize, DataTypes);
      const t = model.getTableName();
      add(typeof t === "string" ? t : t.tableName);
    });

  const migrationsDir = path.join(BACKEND, "migrations");
  const patterns = [
    /createTable\(\s*["'`]([A-Za-z0-9_]+)["'`]/g,
    /renameTable\(\s*["'`][A-Za-z0-9_]+["'`]\s*,\s*["'`]([A-Za-z0-9_]+)["'`]/g,
    /CREATE TABLE (?:IF NOT EXISTS )?`?([A-Za-z0-9_]+)`?/gi,
  ];
  fs.readdirSync(migrationsDir).forEach((f) => {
    const text = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    patterns.forEach((re) => {
      let m;
      // eslint-disable-next-line no-cond-assign
      while ((m = re.exec(text))) add(m[1]);
    });
  });
  return names;
};

const main = async () => {
  const url = argValue("--url");
  if (!url) throw new Error("Usage: --url mysql://user@127.0.0.1:PORT/database");
  const parsed = new URL(url);
  if (!isLocal(parsed.hostname)) throw new Error(`Refusing a non-local source (${parsed.hostname}). Use a local restored copy.`);
  const database = parsed.pathname.replace(/^\//, "");

  const names = knownTableNames();
  const conn = await mysql.createConnection({
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username || "root"),
    password: decodeURIComponent(parsed.password || ""),
    database,
  });
  await conn.query("SET SESSION TRANSACTION READ ONLY");
  await conn.query("START TRANSACTION");

  const [[server]] = await conn.query("SELECT VERSION() AS version, @@lower_case_table_names AS lctn");
  const [tables] = await conn.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME"
  );
  const [[objects]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()) AS views,
            (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()) AS triggers,
            (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()) AS routines`
  );
  if (Number(objects.views) || Number(objects.triggers) || Number(objects.routines)) {
    throw new Error("Views, triggers or routines exist; this script only exports tables. Extend it first.");
  }

  const unknown = tables.map((t) => t.name).filter((n) => !names.has(n.toLowerCase()));
  if (unknown.length) throw new Error(`No real-case name found for: ${unknown.join(", ")}`);

  const realName = (n) => names.get(String(n).toLowerCase());
  const renameAll = (sql) =>
    sql
      .replace(/^CREATE TABLE `([^`]+)`/, (_, n) => `CREATE TABLE \`${realName(n)}\``)
      .replace(/REFERENCES `([^`]+)`/g, (_, n) => `REFERENCES \`${realName(n) || n}\``)
      .replace(/CONSTRAINT `([^`]+)_ibfk_(\d+)`/g, (_, n, k) => `CONSTRAINT \`${realName(n) || n}_ibfk_${k}\``)
      .replace(/ AUTO_INCREMENT=\d+/, "");

  // Parents before children, so the file also loads with foreign key checks on.
  const ddl = {};
  const deps = {};
  for (const { name } of tables) {
    // eslint-disable-next-line no-await-in-loop
    const [[row]] = await conn.query(`SHOW CREATE TABLE \`${name}\``);
    const sql = renameAll(row["Create Table"]);
    const real = realName(name);
    ddl[real] = sql;
    deps[real] = [...sql.matchAll(/REFERENCES `([^`]+)`/g)].map((m) => m[1]).filter((d) => d !== real);
  }
  const ordered = [];
  const seen = new Set();
  const visit = (n, stack = []) => {
    if (seen.has(n)) return;
    if (stack.includes(n)) throw new Error(`Foreign key cycle: ${[...stack, n].join(" -> ")}`);
    (deps[n] || []).forEach((d) => ddl[d] && visit(d, [...stack, n]));
    seen.add(n);
    ordered.push(n);
  };
  Object.keys(ddl).sort().forEach((n) => visit(n));

  const [meta] = await conn.query("SELECT name FROM SequelizeMeta ORDER BY name");
  // Reference data the application needs to behave as in production: the permission catalog (keys and
  // labels only; who holds which permission is NOT copied). No business or personal data.
  const REFERENCE_TABLES = ["Permissions"];
  const reference = [];
  for (const table of REFERENCE_TABLES) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await conn.query(`SELECT * FROM \`${table}\` ORDER BY id`);
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);
    reference.push(
      "",
      `INSERT INTO \`${table}\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES`,
      `${rows.map((r) => `  (${cols.map((c) => escape(r[c])).join(", ")})`).join(",\n")};`
    );
  }
  await conn.query("ROLLBACK");
  await conn.end();

  const header = [
    "-- Inventoz baseline schema. Generated by scripts/db/export-baseline-schema.js; do not edit by hand.",
    `-- Source: a local restored copy (MySQL ${server.version}, lower_case_table_names=${server.lctn}); real table names restored from models and migrations.`,
    `-- ${ordered.length} tables, ${meta.length} applied migrations. Structure plus the permission catalog: no business or personal data.`,
    "-- Used by the test harness and by local development databases. Production is never built from this file.",
    "",
    "SET NAMES utf8mb4;",
    "SET FOREIGN_KEY_CHECKS = 0;",
    "",
  ];
  const body = ordered.map((n) => `${ddl[n]};\n`);
  const metaSql = [
    "",
    "INSERT INTO `SequelizeMeta` (`name`) VALUES",
    meta.map((m) => `  (${escape(m.name)})`).join(",\n") + ";",
    ...reference,
    "",
    "SET FOREIGN_KEY_CHECKS = 1;",
    "",
  ];
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, header.join("\n") + body.join("\n") + metaSql.join("\n"));
  console.log(`Wrote ${path.relative(BACKEND, OUT)}: ${ordered.length} tables, ${meta.length} migration names.`);
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
