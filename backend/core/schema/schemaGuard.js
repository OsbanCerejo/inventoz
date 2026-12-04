"use strict";

// Schema guard. Replaces the startup `sequelize.sync()` (index.js), which created any table a model
// defined but the database lacked. That is unsafe once tables carry constraints and triggers that only
// a migration creates: code shipped before its migration would get a table without them.
//
// The guard never creates or alters anything. At startup it compares the migrations shipped with this
// build against SequelizeMeta, and the tables the models expect against the database, then records the
// result. Legacy features keep working either way. Purchasing routes answer 503 until the schema is
// current (middleware below). The owner applies migrations as an explicit step (docs/purchasing/runbooks).

const fs = require("fs");
const path = require("path");

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, "..", "..", "migrations");

let lastReport = null;

const listMigrationFiles = (dir = DEFAULT_MIGRATIONS_DIR) =>
  fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".js"))
    .sort();

const tableExists = async (sequelize, name) => {
  const [rows] = await sequelize.query(
    // LOWER(): with lower_case_table_names=1 (production, and MySQL on Windows) the catalog stores lower-case names.
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(:name)",
    { replacements: { name } }
  );
  return rows.length > 0;
};

const appliedMigrations = async (sequelize) => {
  if (!(await tableExists(sequelize, "SequelizeMeta"))) return null;
  const [rows] = await sequelize.query("SELECT name FROM SequelizeMeta");
  return rows.map((row) => row.name);
};

const existingTables = async (sequelize) => {
  const [rows] = await sequelize.query(
    "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"
  );
  return rows.map((row) => row.name);
};

const lowerCaseTableNames = async (sequelize) => {
  const [rows] = await sequelize.query("SELECT @@lower_case_table_names AS value");
  return Number(rows[0]?.value || 0);
};

/**
 * Compares the build with the database. Read-only.
 * @returns {Promise<{ok: boolean, pending: string[], unknownApplied: string[], missingTables: string[], checkedAt: string, error?: string}>}
 */
const check = async (sequelize, { migrationsDir = DEFAULT_MIGRATIONS_DIR, models = {} } = {}) => {
  const report = {
    ok: false,
    pending: [],
    unknownApplied: [],
    missingTables: [],
    checkedAt: new Date().toISOString(),
  };
  try {
    const files = listMigrationFiles(migrationsDir);
    const applied = await appliedMigrations(sequelize);
    if (applied === null) {
      report.pending = files;
      report.error = "SequelizeMeta table not found";
    } else {
      const appliedSet = new Set(applied);
      const fileSet = new Set(files);
      report.pending = files.filter((file) => !appliedSet.has(file));
      // Applied in the database but not shipped with this build. Normal when an older build runs
      // against a newer database, and for one historical entry (20241201_add_name_to_users.js).
      report.unknownApplied = applied.filter((name) => !fileSet.has(name)).sort();
    }

    const caseInsensitive = (await lowerCaseTableNames(sequelize)) !== 0;
    const norm = (name) => (caseInsensitive ? String(name).toLowerCase() : String(name));
    const present = new Set((await existingTables(sequelize)).map(norm));
    const expected = new Set();
    Object.values(models).forEach((model) => {
      if (model && typeof model.getTableName === "function") {
        const table = model.getTableName();
        expected.add(typeof table === "string" ? table : table.tableName);
      }
    });
    report.missingTables = [...expected].filter((table) => !present.has(norm(table))).sort();
    report.ok = report.pending.length === 0 && report.missingTables.length === 0;
  } catch (error) {
    report.error = error.message;
    report.ok = false;
  }
  lastReport = report;
  return report;
};

const current = () => lastReport;

/** Express middleware for routes that must not run against an outdated schema (all Purchasing routes). */
const requireCurrentSchema = (req, res, next) => {
  if (lastReport && lastReport.ok) return next();
  return res.status(503).json({
    error: "Purchasing is unavailable until database migrations are applied.",
    pendingMigrations: lastReport ? lastReport.pending : null,
    missingTables: lastReport ? lastReport.missingTables : null,
    checkedAt: lastReport ? lastReport.checkedAt : null,
  });
};

const describe = (report) => {
  if (!report) return "schema not checked";
  if (report.ok) {
    return `schema current (${report.unknownApplied.length} applied migration(s) not shipped with this build)`;
  }
  const parts = [];
  if (report.error) parts.push(report.error);
  if (report.pending.length) parts.push(`${report.pending.length} pending migration(s): ${report.pending.join(", ")}`);
  if (report.missingTables.length) parts.push(`missing table(s): ${report.missingTables.join(", ")}`);
  return `schema NOT current: ${parts.join("; ")}`;
};

/** Test hook. */
const setReportForTests = (report) => {
  lastReport = report;
};

module.exports = { check, current, requireCurrentSchema, describe, listMigrationFiles, setReportForTests };
