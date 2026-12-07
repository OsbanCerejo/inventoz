"use strict";

// The pre-migration privilege check: grant parsing and the verdict, without a server.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { privilegesFor, assess, NEEDED } = require("../../scripts/verify/db-privileges");

test("grants on the database, on everything, and ALL PRIVILEGES are understood; other databases are ignored", () => {
  const p = privilegesFor(
    [
      "GRANT USAGE ON *.* TO `app`@`%`",
      "GRANT SELECT, INSERT, UPDATE ON `inventory`.* TO `app`@`%`",
      "GRANT TRIGGER ON `listing_mgmt`.* TO `app`@`%`",
    ],
    "inventory"
  );
  assert.ok(p.has("SELECT") && p.has("INSERT") && p.has("UPDATE"));
  assert.equal(p.has("TRIGGER"), false);
  const all = privilegesFor(["GRANT ALL PRIVILEGES ON `Inventory`.* TO `app`@`%`"], "inventory");
  NEEDED.forEach((n) => assert.ok(all.has(n), n));
  const global = privilegesFor(["GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, TRIGGER ON *.* TO `admin`@`%` WITH GRANT OPTION"], "inventory");
  NEEDED.forEach((n) => assert.ok(global.has(n), n));
});

test("binary logging without log_bin_trust_function_creators blocks triggers; with it, or without binary logging, it is ready", () => {
  const privileges = new Set(NEEDED);
  assert.match(assess({ logBin: true, trustCreators: false, privileges })[0], /log_bin_trust_function_creators/);
  assert.deepEqual(assess({ logBin: true, trustCreators: true, privileges }), []);
  assert.deepEqual(assess({ logBin: false, trustCreators: false, privileges }), []);
});

test("a missing privilege is named", () => {
  const privileges = new Set(NEEDED.filter((p) => p !== "TRIGGER"));
  assert.match(assess({ logBin: false, trustCreators: false, privileges })[0], /lacks: TRIGGER/);
});
