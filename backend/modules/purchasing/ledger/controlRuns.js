"use strict";

// Release 2, part 8: the nightly integrity check. The ledger's control checks (queries.js controls(), 13 checks;
// 12 and 13 compare the Invoice Tracker's payment fields with the ledger after the payment move) run every night,
// and the result is kept in purchasingControlRuns, one row per New York date. Purchasing's Overview and Reports
// show the last result, since when it has been failing, and whether the job stopped running.
//
// - Reads only. The checks run inside one REPEATABLE READ transaction that is rolled back at the end: every query
//   sees the same snapshot, so a payment saved while the checks run can't make two figures disagree, and nothing
//   the checks might do is kept. The only write is the result row, after that.
// - Nothing to check, nothing saved: until an invoice has a payment schedule the ledger is empty.
// - One row per night. A second server, or a restart the same night, finds the row and does nothing. A run that
//   crashed is saved as "error", with the error's message (never a stack or the SQL).
// - The saved details are the checks' own text (invoice numbers, vendor codes, amounts), never banking details.

const { Transaction, QueryTypes } = require("sequelize");
const { todayNY, daysBetween } = require("./dates");
const { json } = require("./core");
const { createLedgerQueries } = require("./queries");

const DETAIL_MAX = 4000;
const WAITING_MAX = 200;
const MESSAGE_MAX = 500;
/** The latest run is this many days old, or more: the job has stopped (it should run every night). */
const STALE_DAYS = 2;

const clip = (text, max) => {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const isDuplicate = (error) => error && (error.name === "SequelizeUniqueConstraintError" || (error.original && error.original.code === "ER_DUP_ENTRY"));

// `alert` (optional): called once, after a night is saved as failed or error, with { runDate, result, failed } (the
// failing checks' keys and names). The nightly job passes controlAlerts.createNightlyAlert(); a failing alert is
// logged and never changes the saved result.
const createControlRuns = ({ sequelize, today = () => todayNY(), query = null, clock = () => Date.now(), log = console, alert = null } = {}) => {
  const q = query || createLedgerQueries({ sequelize });
  const rows = async (sql, replacements = {}) => (await sequelize.query(sql, { replacements }))[0];

  const inUse = async () => {
    const [r] = await rows("SELECT EXISTS (SELECT 1 FROM invoiceTerms) AS used");
    return Number(r.used) === 1;
  };

  /** Runs the checks once for today's New York date and saves the result. Safe to call more than once a night. */
  const runNightly = async () => {
    const runDate = today();
    if (!(await inUse())) return { runDate, skipped: "not_in_use" };
    const [done] = await rows("SELECT id, result FROM purchasingControlRuns WHERE runDate = :runDate", { runDate });
    if (done) return { runDate, skipped: "already_ran", id: done.id, result: done.result };

    const started = clock();
    let report = null;
    let failure = null;
    try {
      const transaction = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ });
      try {
        report = await q.controls({ today: runDate, transaction });
      } finally {
        await transaction.rollback();
      }
    } catch (error) {
      failure = error;
    }
    const durationMs = Math.max(0, Math.round(clock() - started));

    const row = report
      ? {
          result: report.ok ? "passed" : "failed",
          checksJson: JSON.stringify(report.checks.map((c) => ({ key: c.key, name: c.name, ok: c.ok, detail: clip(c.detail, DETAIL_MAX) }))),
          failedKeys: report.checks.filter((c) => !c.ok).map((c) => c.key).join(",") || null,
          waitingCount: report.needsResync.length,
          waitingJson: JSON.stringify(
            report.needsResync.slice(0, WAITING_MAX).map((s) => ({ invoiceId: s.invoiceId, invoiceNumber: s.invoiceNumber, differenceCents: s.differenceCents }))
          ),
          errorMessage: null,
        }
      : { result: "error", checksJson: null, failedKeys: null, waitingCount: 0, waitingJson: null, errorMessage: clip(failure && failure.message ? failure.message : "Unknown error", MESSAGE_MAX) };

    try {
      const [id] = await sequelize.query(
        `INSERT INTO purchasingControlRuns (runDate, durationMs, result, checksJson, failedKeys, waitingCount, waitingJson, errorMessage)
         VALUES (:runDate, :durationMs, :result, :checksJson, :failedKeys, :waitingCount, :waitingJson, :errorMessage)`,
        { replacements: { runDate, durationMs, ...row }, type: QueryTypes.INSERT }
      );
      const out = { runDate, id, result: row.result, failedKeys: row.failedKeys ? row.failedKeys.split(",").map(Number) : [], waitingCount: row.waitingCount, durationMs };
      if (row.result === "passed") log.log(`Purchasing nightly checks ${runDate}: passed (${report.checks.length} checks, ${row.waitingCount} invoice(s) waiting for a decision, ${durationMs} ms)`);
      else if (row.result === "failed") log.error(`Purchasing nightly checks ${runDate}: FAILED, check(s) ${row.failedKeys}. See Purchasing > Reports.`);
      else log.error(`Purchasing nightly checks ${runDate}: could not run (${row.errorMessage})`);
      if (alert && row.result !== "passed") {
        try {
          const failed = report ? report.checks.filter((c) => !c.ok).map((c) => ({ key: c.key, name: c.name })) : [];
          await alert({ runDate, result: row.result, failed });
        } catch (error) {
          log.error(`Purchasing nightly checks ${runDate}: the alert failed: ${error.message}`);
        }
      }
      return out;
    } catch (error) {
      if (isDuplicate(error)) {
        const [other] = await rows("SELECT id, result FROM purchasingControlRuns WHERE runDate = :runDate", { runDate });
        return { runDate, skipped: "already_ran", id: other && other.id, result: other && other.result };
      }
      throw error;
    }
  };

  const shape = (r) => ({
    id: r.id,
    runDate: r.runDate,
    ranAt: r.ranAt,
    durationMs: Number(r.durationMs),
    result: r.result,
    checks: json(r.checksJson) || [],
    failedKeys: r.failedKeys ? String(r.failedKeys).split(",").map(Number) : [],
    waitingCount: Number(r.waitingCount),
    waiting: json(r.waitingJson) || [],
    errorMessage: r.errorMessage || null,
  });

  /**
   * The latest nights, newest first, with: latest (the last run), failingSince (the first night of the current run
   * of nights that didn't pass, when the latest didn't), and stale (the latest run is STALE_DAYS or more old).
   */
  const list = async ({ limit = 30 } = {}) => {
    const n = Math.min(366, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : 30));
    const runs = (
      await rows(
        `SELECT id, DATE_FORMAT(runDate, '%Y-%m-%d') AS runDate, ranAt, durationMs, result, checksJson, failedKeys, waitingCount, waitingJson, errorMessage
           FROM purchasingControlRuns ORDER BY runDate DESC LIMIT ${n}`
      )
    ).map(shape);
    const d = today();
    const latest = runs[0] || null;
    let failingSince = null;
    if (latest && latest.result !== "passed") {
      const [r] = await rows(
        `SELECT DATE_FORMAT(MIN(runDate), '%Y-%m-%d') AS since FROM purchasingControlRuns
          WHERE runDate > COALESCE((SELECT MAX(p.runDate) FROM purchasingControlRuns p WHERE p.result = 'passed'), '1000-01-01')`
      );
      failingSince = r.since;
    }
    const daysSince = latest ? daysBetween(latest.runDate, d) : null;
    return { today: d, latest, failingSince, daysSinceLatest: daysSince, stale: latest !== null && daysSince >= STALE_DAYS, runs };
  };

  return { runNightly, list, inUse };
};

module.exports = { createControlRuns, STALE_DAYS };
