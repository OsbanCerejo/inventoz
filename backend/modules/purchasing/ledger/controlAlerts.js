"use strict";

// An email when the nightly check doesn't pass (owner, Dec 7). The nightly job saves one result per New York date
// (controlRuns.js); when that night is saved as failed or could not run, one email goes to the addresses in
// PURCHASING_ALERT_EMAILS (comma-separated). Rules:
// - Once per night: only the run that saved the night's row sends it, never a second server or a restart.
// - No addresses set: nothing is sent and the server log says so. Passed nights send nothing.
// - The email names the failing checks only. No amounts, invoice numbers, vendor codes or banking details: those
//   stay on Purchasing > Reports > Nightly checks, behind the login.
// - Sent through EmailService, the same mail server as the reminder emails. With side effects off (tests, local
//   copies) the mail is dropped.
// - A failure to send is logged and never fails the nightly job.

const ENV = "PURCHASING_ALERT_EMAILS";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const isEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** The valid, distinct addresses in PURCHASING_ALERT_EMAILS. */
const recipientsFrom = (env = process.env) => [
  ...new Set(
    String(env[ENV] || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(isEmail)
  ),
];

const showDate = (ymd) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : String(ymd || "");
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Subject and body for a night that didn't pass. `failed` is [{ key, name }] (empty when the checks couldn't run). */
const buildAlert = ({ runDate, result, failed = [] }) => {
  const day = showDate(runDate);
  const couldNotRun = result === "error";
  const subject = couldNotRun
    ? `Inventoz: the Purchasing nightly check could not run (${day})`
    : `Inventoz: Purchasing nightly check failed (${day})`;
  const lines = couldNotRun
    ? [`The Purchasing nightly check for ${day} could not run.`, "", "The reason is on Purchasing > Reports > Nightly checks."]
    : [
        `The Purchasing nightly check for ${day} found ${failed.length} failing ${failed.length === 1 ? "check" : "checks"}:`,
        "",
        ...failed.map((c) => `- ${c.key}. ${c.name}`),
        "",
        "The details are on Purchasing > Reports > Nightly checks.",
      ];
  lines.push("", "The check only reads: it changed nothing.", "", `You get this email because your address is in ${ENV}.`);
  const text = lines.join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${lines
    .map((l) => (l ? `<p style="margin:0">${escapeHtml(l)}</p>` : "<br>"))
    .join("")}</div>`;
  return { subject, text, html };
};

/**
 * Returns the function the nightly job calls after saving a night: (run) => { sent, reason? }.
 * `send` defaults to EmailService.sendEmail (true when sent).
 */
const createNightlyAlert = ({ send = null, env = process.env, log = console } = {}) => {
  // eslint-disable-next-line global-require
  const sendEmail = send || ((message) => require("../../../Services/EmailService").sendEmail(message));
  return async (run) => {
    if (!run || run.result === "passed") return { sent: false, reason: "passed" };
    const to = recipientsFrom(env);
    if (!to.length) {
      log.log(`Purchasing nightly checks ${run.runDate}: no alert email sent (${ENV} is not set).`);
      return { sent: false, reason: "no_recipients" };
    }
    try {
      const ok = await sendEmail({ to, ...buildAlert(run) });
      if (ok) log.log(`Purchasing nightly checks ${run.runDate}: alert email sent to ${to.length} address(es).`);
      else log.error(`Purchasing nightly checks ${run.runDate}: the alert email could not be sent (see the email error above).`);
      return { sent: Boolean(ok), ...(ok ? {} : { reason: "not_sent" }) };
    } catch (error) {
      log.error(`Purchasing nightly checks ${run.runDate}: the alert email failed: ${error.message}`);
      return { sent: false, reason: "error" };
    }
  };
};

module.exports = { createNightlyAlert, buildAlert, recipientsFrom, ENV };
