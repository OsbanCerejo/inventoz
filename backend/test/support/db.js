"use strict";

// Builds and resets the test database.
//
// Build (only when the baseline or the migrations changed): drop and recreate the *_test database, load
// db/baseline/schema.sql, run every migration not in the baseline exactly as sequelize-cli would, then
// snapshot the rows those migrations seeded. Reset (before each test file): empty every table and put
// the seeded rows back. Nothing here can reach another database: env.js already refused anything else.

const env = require("./env");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mysql = require("mysql2/promise");
const { Sequelize } = require("sequelize");

const BACKEND = path.join(__dirname, "..", "..");
const SCHEMA_FILE = path.join(BACKEND, "db", "baseline", "schema.sql");
const MIGRATIONS_DIR = path.join(BACKEND, "migrations");
const MARKER = "zzTestHarness";
const SEED_PREFIX = "zzSeed_";

const connect = (database) =>
  mysql.createConnection({
    host: env.host,
    port: env.port,
    user: env.user,
    password: env.password,
    database,
    multipleStatements: true,
    dateStrings: true,
  });

const migrationFiles = () =>
  fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".js"))
    .sort();

const fingerprint = () => {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(SCHEMA_FILE));
  migrationFiles().forEach((f) => {
    hash.update(f);
    hash.update(fs.readFileSync(path.join(MIGRATIONS_DIR, f)));
  });
  return hash.digest("hex");
};

const runPendingMigrations = async () => {
  const sequelize = new Sequelize(env.database, env.user, env.password, {
    host: env.host,
    port: env.port,
    dialect: "mysql",
    logging: false,
    timezone: process.env.DB_TIMEZONE || "-04:00",
  });
  try {
    const [rows] = await sequelize.query("SELECT name FROM SequelizeMeta");
    const applied = new Set(rows.map((r) => r.name));
    const ran = [];
    for (const file of migrationFiles()) {
      if (applied.has(file)) continue;
      // eslint-disable-next-line global-require, import/no-dynamic-require
      const migration = require(path.join(MIGRATIONS_DIR, file));
      // eslint-disable-next-line no-await-in-loop
      await migration.up(sequelize.getQueryInterface(), Sequelize);
      // eslint-disable-next-line no-await-in-loop
      await sequelize.query("INSERT INTO SequelizeMeta (name) VALUES (?)", { replacements: [file] });
      ran.push(file);
    }
    return ran;
  } finally {
    await sequelize.close();
  }
};

const tablesOf = async (conn) => {
  const [rows] = await conn.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
  );
  return rows.map((r) => r.name);
};

const build = async (print) => {
  const admin = await connect(undefined);
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${env.database}\``);
    await admin.query(`CREATE DATABASE \`${env.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await admin.end();
  }
  const conn = await connect(env.database);
  try {
    await conn.query(fs.readFileSync(SCHEMA_FILE, "utf8"));
  } finally {
    await conn.end();
  }
  const ran = await runPendingMigrations();
  const after = await connect(env.database);
  try {
    // Snapshot whatever the migrations seeded, so a reset can restore it.
    for (const table of await tablesOf(after)) {
      if (table.toLowerCase() === "sequelizemeta") continue;
      // eslint-disable-next-line no-await-in-loop
      const [[{ n }]] = await after.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
      if (Number(n) > 0) {
        // eslint-disable-next-line no-await-in-loop
        await after.query(`CREATE TABLE \`${SEED_PREFIX}${table}\` AS SELECT * FROM \`${table}\``);
      }
    }
    await after.query(`CREATE TABLE \`${MARKER}\` (fingerprint CHAR(64) NOT NULL, builtAt DATETIME NOT NULL)`);
    await after.query(`INSERT INTO \`${MARKER}\` VALUES (?, NOW())`, [fingerprint()]);
  } finally {
    await after.end();
  }
  print(`test database ${env.database} built; migrations run on top of the baseline: ${ran.join(", ") || "none"}`);
};

const isCurrent = async () => {
  let conn;
  try {
    conn = await connect(env.database);
    const [rows] = await conn.query(`SELECT fingerprint FROM \`${MARKER}\``);
    return rows.length === 1 && rows[0].fingerprint === fingerprint();
  } catch (error) {
    return false;
  } finally {
    if (conn) await conn.end();
  }
};

/** Empties every application table and restores the rows the migrations seeded. */
const reset = async () => {
  const conn = await connect(env.database);
  try {
    // Compare lower-cased: with lower_case_table_names=1 (production, Windows) the catalog returns lower-case names.
    const lc = (t) => t.toLowerCase();
    const prefix = lc(SEED_PREFIX);
    const tables = await tablesOf(conn);
    const seeds = new Map(tables.filter((t) => lc(t).startsWith(prefix)).map((t) => [lc(t).slice(prefix.length), t]));
    const candidates = tables.filter((t) => lc(t) !== "sequelizemeta" && lc(t) !== lc(MARKER) && !lc(t).startsWith(prefix));
    // TRUNCATE is slow DDL; only touch tables that have rows, plus every seeded table.
    const [probe] = await conn.query(
      candidates.map((t) => `SELECT ${conn.escape(t)} AS t FROM DUAL WHERE EXISTS (SELECT 1 FROM \`${t}\`)`).join(" UNION ALL ")
    );
    const nonEmpty = new Set(probe.map((r) => r.t));
    const statements = ["SET FOREIGN_KEY_CHECKS = 0"];
    candidates
      .filter((t) => nonEmpty.has(t) || seeds.has(lc(t)))
      .forEach((t) => {
        statements.push(`TRUNCATE TABLE \`${t}\``);
        if (seeds.has(lc(t))) statements.push(`INSERT INTO \`${t}\` SELECT * FROM \`${seeds.get(lc(t))}\``);
      });
    statements.push("SET FOREIGN_KEY_CHECKS = 1");
    await conn.query(statements.join(";\n"));
  } finally {
    await conn.end();
  }
};

/** Call once per test file, in before(). Builds only when needed, then resets. */
const prepareDatabase = async ({ print = () => {} } = {}) => {
  if (!(await isCurrent())) await build(print);
  await reset();
};

/** The application's models, connected to the test database, with query logging off. */
const loadModels = () => {
  // eslint-disable-next-line global-require
  const db = require("../../models");
  db.sequelize.options.logging = false;
  return db;
};

module.exports = { prepareDatabase, reset, loadModels, connect, fingerprint, SEED_PREFIX, MARKER };
