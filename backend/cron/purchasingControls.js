const cron = require("node-cron");

// Release 2, part 8: Purchasing's integrity checks, every night after the 3:15 database backup and the 3:30 TikTok
// summary rebuild. Read-only apart from one result row per night (modules/purchasing/ledger/controlRuns.js); does
// nothing until an invoice has a payment schedule. The result shows in Purchasing > Overview and Reports.
// A night that fails or can't run sends one email to PURCHASING_ALERT_EMAILS (controlAlerts.js).
// PURCHASING_CONTROLS_CRON=off turns it off. Like every job here, INVENTOZ_JOBS=off stops it on a non-production copy.
const cronExpression = process.env.PURCHASING_CONTROLS_CRON || "45 3 * * *";
const timezone = process.env.PURCHASING_CONTROLS_TIMEZONE || "America/New_York";

const runOnce = async ({ sequelize, log = console, schema = () => require("../core/schema/schemaGuard").current(), alert = null } = {}) => {
  try {
    // Like Purchasing's routes, nothing runs while database migrations are pending (the result table may not exist).
    const report = schema();
    if (!report || !report.ok) {
      log.log("Purchasing nightly checks skipped: the database schema is not current (pending migrations).");
      return { skipped: "schema_not_current" };
    }
    // Loaded when the job runs, not when the server starts.
    const { createControlRuns, createNightlyAlert, createCreditLimitSwitch } = require("../modules/purchasing").ledger;
    const db = sequelize || require("../models").sequelize;
    // The credit limit decides what is due (Release 5.5 Part B): first catch up what only the calendar changes (a
    // credit limit that starts or expires today) and edits outside the ledger. Nothing while the switch is off; a
    // vendor it can't do is logged and the checks still run.
    try {
      await createCreditLimitSwitch({ sequelize: db, log }).runAll();
    } catch (error) {
      log.error("Purchasing credit-limit nightly run error:", error.message);
    }
    // A night that fails or can't run is emailed to PURCHASING_ALERT_EMAILS (nothing is sent when it is not set).
    return await createControlRuns({ sequelize: db, log, alert: alert || createNightlyAlert({ log }) }).runNightly();
  } catch (error) {
    log.error("Purchasing nightly checks job error:", error.message);
    return { error: error.message };
  }
};

if (String(cronExpression).trim().toLowerCase() !== "off") {
  cron.schedule(cronExpression, () => runOnce(), { timezone });
}

module.exports = { cron, cronExpression, timezone, runOnce };
