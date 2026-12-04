"use strict";

// Loaded first by every test file, before any application code.
// 1. Refuses to run unless the database is on this computer and its name ends in "_test".
// 2. Sets every DB_* variable explicitly, so a .env file loaded later by application code can't point the
//    tests at another database (dotenv never overrides a variable that is already set).
// 3. Turns off scheduled jobs, email and all outbound network except loopback for the whole process.
//
// Set TEST_DATABASE_URL, for example mysql://inventoz_test:PASSWORD@127.0.0.1:3417/inventoz_test
// (docs/purchasing/runbooks/local-environment.md shows how to create that user).

const crypto = require("crypto");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  throw new Error("TEST_DATABASE_URL is not set. See docs/purchasing/runbooks/local-environment.md.");
}
const parsed = new URL(url);
const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
if (!LOCAL_HOSTS.has(parsed.hostname)) {
  throw new Error(`Tests refuse to run against ${parsed.hostname}: only a database on this computer is allowed.`);
}
if (!/^[A-Za-z0-9_]+_test$/.test(database)) {
  throw new Error(`Tests refuse to run against "${database}": the database name must end in _test.`);
}

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = url;
process.env.DB_HOST = parsed.hostname;
process.env.DB_NAME = database;
process.env.DB_USERNAME = decodeURIComponent(parsed.username);
process.env.DB_PASSWORD = decodeURIComponent(parsed.password);
process.env.DB_PORT = parsed.port || "3306";

process.env.INVENTOZ_SIDE_EFFECTS = "off";
process.env.INVENTOZ_OUTBOUND_ALLOW = "";
process.env.JWT_SECRET = `test-${crypto.randomBytes(24).toString("hex")}`;
process.env.JWT_REFRESH_SECRET = `test-${crypto.randomBytes(24).toString("hex")}`;
process.env.PURCHASING_FLAG_CACHE_MS = "0";
process.env.PURCHASING_AUTHORITY_CACHE_MS = "0";
delete process.env.PURCHASING_ENABLED;
delete process.env.PURCHASING_WRITES;

const guardLog = [];
require("../../core/runtime/sideEffectGuard").install({ log: (line) => guardLog.push(line) });

module.exports = {
  url,
  database,
  host: parsed.hostname,
  port: Number(parsed.port || 3306),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  guardLog,
};
