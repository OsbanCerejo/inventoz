"use strict";

// The safety rails themselves (addendum §16, Phase 0 acceptance): tests refuse any database that is not
// local and named *_test; jobs, email and outbound network are off for the whole test process.

const env = require("./support/env");
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const path = require("path");
const { spawnSync } = require("child_process");
const { prepareDatabase, connect } = require("./support/db");

const loadEnvWith = (url) =>
  spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "support", "env.js"))})`], {
    env: { ...process.env, TEST_DATABASE_URL: url },
    encoding: "utf8",
  });

before(async () => {
  await prepareDatabase();
});

test("refuses a database that is not on this computer", () => {
  const result = loadEnvWith("mysql://someone:secret@db.example.com:3306/inventoz_test");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /only a database on this computer is allowed/);
});

test("refuses a database whose name does not end in _test", () => {
  const result = loadEnvWith("mysql://someone:secret@127.0.0.1:3306/inventory");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must end in _test/);
});

test("refuses to start without TEST_DATABASE_URL", () => {
  const result = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "support", "env.js"))})`], {
    env: { ...process.env, TEST_DATABASE_URL: "" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TEST_DATABASE_URL is not set/);
});

test("connects only to the local test database", async () => {
  const conn = await connect(env.database);
  try {
    const [[row]] = await conn.query("SELECT DATABASE() AS db");
    assert.equal(row.db, env.database);
    assert.match(row.db, /_test$/);
  } finally {
    await conn.end();
  }
});

test("blocks outbound network connections", async () => {
  const error = await new Promise((resolve) => {
    const socket = net.connect({ host: "93.184.215.14", port: 443 });
    socket.on("error", resolve);
    socket.on("connect", () => resolve(null));
  });
  assert.ok(error, "the connection should have failed");
  assert.equal(error.code, "EINVENTOZ_OUTBOUND_BLOCKED");

  await assert.rejects(fetch("https://example.com/"), (err) => {
    const code = err.cause && err.cause.code;
    assert.equal(code, "EINVENTOZ_OUTBOUND_BLOCKED");
    return true;
  });
});

test("scheduled jobs are not started", () => {
  const cron = require("node-cron");
  let ran = false;
  const task = cron.schedule("* * * * * *", () => {
    ran = true;
  });
  assert.equal(typeof task.stop, "function");
  assert.equal(ran, false);
  assert.ok(env.guardLog.some((line) => line.includes("scheduled job not started")));
});

test("email is dropped, never sent", async () => {
  const nodemailer = require("nodemailer");
  const transport = nodemailer.createTransport({ host: "smtp.example.com", port: 587, auth: { user: "x", pass: "y" } });
  const info = await transport.sendMail({ to: "someone@example.com", subject: "Should not leave this computer" });
  assert.equal(info.suppressed, true);
  assert.ok(env.guardLog.some((line) => line.includes("email dropped")));
});
