const cron = require("node-cron");

// Checkpoint 1 (design section 9): every night, walk the security history's hash chain. If a row was edited, removed
// or added around the app, the chain breaks: the server log says so and, when SECURITY_ALERT_EMAILS (or else
// PURCHASING_ALERT_EMAILS) is set, one email goes out. Read-only.
// SECURITY_HISTORY_CHECK_CRON=off turns it off. Like every job here, INVENTOZ_JOBS=off stops it on a non-production copy.
const cronExpression = process.env.SECURITY_HISTORY_CHECK_CRON || "10 4 * * *";
const timezone = process.env.SECURITY_HISTORY_CHECK_TIMEZONE || "America/New_York";

const recipients = (env = process.env) =>
  [
    ...new Set(
      String(env.SECURITY_ALERT_EMAILS || env.PURCHASING_ALERT_EMAILS || "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s))
    ),
  ];

const describeProblem = (result) =>
  ({
    missing: `entry number ${result.seq} is missing`,
    changed: `entry number ${result.seq} was changed (its content no longer matches its fingerprint)`,
    head: `the newest entry doesn't match the record of the newest entry (number ${result.seq})`,
  })[result.problem] || `problem "${result.problem}" at entry ${result.seq}`;

const runOnce = async ({ audit = null, send = null, log = console, env = process.env } = {}) => {
  try {
    const { securityTablesReady } = require("../core/security/ready");
    const { securityAudit } = require("../core/security/audit");
    if (!(await securityTablesReady())) {
      log.log("Security history check skipped: the database update for it is not applied yet.");
      return { skipped: "not_ready" };
    }
    const result = await (audit || securityAudit()).verify();
    if (result.ok) {
      log.log(`Security history check passed: ${result.rows} entries, chain intact.`);
      return result;
    }
    const what = describeProblem(result);
    log.error(`SECURITY HISTORY CHECK FAILED: ${what}.`);
    const to = recipients(env);
    if (to.length) {
      const sendEmail = send || ((message) => require("../Services/EmailService").sendEmail(message));
      const lines = [
        `The nightly check of the Inventoz security history found a problem: ${what}.`,
        "",
        "Someone may have edited the history directly in the database. Nothing was changed by the check.",
        "Run `node scripts/verify-security-history.js` in the backend console for the details.",
      ];
      await sendEmail({ to, subject: "Inventoz: security history check failed", text: lines.join("\n"), html: lines.map((l) => `<p>${l}</p>`).join("") }).catch(
        (error) => log.error(`Security history check: the alert email failed: ${error.message}`)
      );
    }
    return result;
  } catch (error) {
    log.error("Security history check error:", error.message);
    return { error: error.message };
  }
};

if (String(cronExpression).trim().toLowerCase() !== "off") {
  cron.schedule(cronExpression, () => runOnce(), { timezone });
}

module.exports = { runOnce, recipients };
