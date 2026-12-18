const cron = require("node-cron");

// Change a SKU everywhere: every night, rows that arrived with an old SKU after it was changed get the new one
// (modules/skuChange/followUp.js). Before the sales are added up at 2:00. Does nothing until a SKU was changed.
// SKU_CHANGE_FOLLOW_UP_CRON=off turns it off. Like every job here, INVENTOZ_JOBS=off stops it on a non-production copy.
const cronExpression = process.env.SKU_CHANGE_FOLLOW_UP_CRON || "45 1 * * *";
const timezone = process.env.SKU_CHANGE_FOLLOW_UP_TIMEZONE || "America/New_York";

const runOnce = async ({ log = console, schema = () => require("../core/schema/schemaGuard").current(), followUp = null } = {}) => {
  try {
    const report = schema();
    if (!report || !report.ok) {
      log.log("SKU change follow-up skipped: the database schema is not current (pending migrations).");
      return { skipped: "schema_not_current" };
    }
    return await (followUp || require("../routes/SkuChange").followUp).run();
  } catch (error) {
    log.error("SKU change follow-up job error:", error.message);
    return { error: error.message };
  }
};

if (String(cronExpression).trim().toLowerCase() !== "off") {
  cron.schedule(cronExpression, () => runOnce(), { timezone });
}

module.exports = { cron, cronExpression, timezone, runOnce };
