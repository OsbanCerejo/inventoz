const cron = require("node-cron");
const tiktokAnalyticsSummary = require("../Services/TikTokAnalyticsSummary");

// Nightly full rebuild of the TikTok analytics summary tables. During the day they are updated
// on demand (only changed shipments); this catches anything those updates cannot see, such as
// deleted imports. Runs after the 2 AM sales summary.
const cronExpression = process.env.TIKTOK_ANALYTICS_SUMMARY_CRON || "30 3 * * *";
const timezone = process.env.TIKTOK_ANALYTICS_SUMMARY_TIMEZONE || "America/New_York";

cron.schedule(
  cronExpression,
  () => tiktokAnalyticsSummary.rebuildNow("nightly rebuild"),
  { timezone }
);

module.exports = cron;
