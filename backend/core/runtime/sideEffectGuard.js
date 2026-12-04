"use strict";

// Environment switches that stop a non-production copy of Inventoz from reaching the outside world:
// a developer's computer, the test suite, or a restore rehearsal.
//
// Production is unchanged. With none of these variables set, install() does nothing.
//
//   INVENTOZ_SIDE_EFFECTS=off  turns all three switches below off
//   INVENTOZ_JOBS=off          scheduled jobs (node-cron) are never started
//   INVENTOZ_EMAIL=off         email transports accept messages and drop them
//   INVENTOZ_OUTBOUND=off      network connections are refused unless they go to loopback,
//                              the database host, or a host listed in INVENTOZ_OUTBOUND_ALLOW
//
// Why a guard and not edits at each call site: several cron files schedule their job when the file
// is loaded (for example cron/invoiceTrackerPaymentReminders.js, required at index.js:10), so
// commenting out a reference in index.js does not stop them. Patching the three libraries once,
// before anything else is loaded, covers every existing and future call site.

const net = require("net");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1"]);

let installed = null;

const readOff = (name) => {
  const all = String(process.env.INVENTOZ_SIDE_EFFECTS || "").trim().toLowerCase();
  const own = String(process.env[name] || "").trim().toLowerCase();
  return all === "off" || own === "off";
};

const settings = () => ({
  jobs: !readOff("INVENTOZ_JOBS"),
  email: !readOff("INVENTOZ_EMAIL"),
  outbound: !readOff("INVENTOZ_OUTBOUND"),
});

const hostFromDatabaseUrl = (value) => {
  if (!value) return null;
  try {
    return new URL(value).hostname || null;
  } catch (error) {
    return null;
  }
};

const allowedHosts = () => {
  const hosts = new Set(LOOPBACK);
  const add = (h) => {
    const v = String(h || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (v) hosts.add(v);
  };
  add(process.env.DB_HOST);
  add(hostFromDatabaseUrl(process.env.DATABASE_URL));
  String(process.env.INVENTOZ_OUTBOUND_ALLOW || "")
    .split(",")
    .forEach(add);
  return hosts;
};

// Socket#connect accepts (options[, cb]), (port[, host][, cb]) and (path[, cb]).
const targetOf = (args) => {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") {
    if (first.path) return { ipc: true };
    return { host: first.host || "localhost", port: first.port };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { ipc: true };
  const host = typeof args[1] === "string" ? args[1] : "localhost";
  return { host, port: first };
};

const blockedError = (host, port) => {
  const error = new Error(
    `Outbound connection to ${host}:${port} blocked (INVENTOZ_OUTBOUND=off). Add the host to INVENTOZ_OUTBOUND_ALLOW only if it is a local or stubbed service.`
  );
  error.code = "EINVENTOZ_OUTBOUND_BLOCKED";
  return error;
};

const installOutboundGuard = (log) => {
  const original = net.Socket.prototype.connect;
  const hosts = allowedHosts();
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = targetOf(args);
    if (!target.ipc) {
      const host = String(target.host).toLowerCase().replace(/^\[|\]$/g, "");
      if (!hosts.has(host)) {
        const error = blockedError(target.host, target.port);
        log(`[side-effects] ${error.message}`);
        process.nextTick(() => this.destroy(error));
        return this;
      }
    }
    return original.apply(this, args);
  };
  return () => {
    net.Socket.prototype.connect = original;
  };
};

const installJobGuard = (log) => {
  let cron;
  try {
    cron = require("node-cron");
  } catch (error) {
    return () => {};
  }
  const original = cron.schedule;
  cron.schedule = function guardedSchedule(expression) {
    log(`[side-effects] scheduled job not started (INVENTOZ_JOBS=off): ${expression}`);
    return { start() {}, stop() {}, now() {}, getStatus: () => "stopped" };
  };
  return () => {
    cron.schedule = original;
  };
};

const installEmailGuard = (log) => {
  let nodemailer;
  try {
    nodemailer = require("nodemailer");
  } catch (error) {
    return () => {};
  }
  const original = nodemailer.createTransport;
  nodemailer.createTransport = function guardedCreateTransport() {
    return {
      sendMail: async (message = {}) => {
        log(`[side-effects] email dropped (INVENTOZ_EMAIL=off): "${message.subject || "(no subject)"}"`);
        return { messageId: "suppressed", accepted: [], rejected: [], suppressed: true };
      },
      verify: async () => true,
      close: () => {},
      on: () => {},
    };
  };
  return () => {
    nodemailer.createTransport = original;
  };
};

/**
 * Installs the guards the environment asks for. Safe to call more than once.
 * Must run before routes, services or cron files are required.
 */
const install = ({ log = (line) => console.log(line) } = {}) => {
  if (installed) return installed.status;
  const status = settings();
  const undo = [];
  if (!status.jobs) undo.push(installJobGuard(log));
  if (!status.email) undo.push(installEmailGuard(log));
  if (!status.outbound) undo.push(installOutboundGuard(log));
  installed = { status, undo };
  if (!status.jobs || !status.email || !status.outbound) {
    log(
      `[side-effects] jobs ${status.jobs ? "on" : "OFF"}, email ${status.email ? "on" : "OFF"}, outbound ${status.outbound ? "on" : "OFF"}`
    );
  }
  return status;
};

/** Removes the guards. Only for tests of the guard itself. */
const uninstall = () => {
  if (!installed) return;
  installed.undo.forEach((fn) => fn());
  installed = null;
};

const status = () => (installed ? { ...installed.status } : settings());

module.exports = { install, uninstall, status, allowedHosts };
