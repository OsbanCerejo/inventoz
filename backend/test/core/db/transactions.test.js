"use strict";

// The helpers for a failed transaction, and the rule that every catch block uses them. No database needed.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { rollbackIfOpen, isDeadlock } = require("../../../core/db/transactions");

const BACKEND = path.join(__dirname, "..", "..", "..");

test("a transaction is undone once, and never when it has finished", async () => {
  let undone = 0;
  const transaction = (finished) => ({ finished, rollback: async () => { undone += 1; } });
  await rollbackIfOpen(transaction(undefined));
  assert.equal(undone, 1);
  await rollbackIfOpen(transaction("rollback"));
  await rollbackIfOpen(transaction("commit"));
  await rollbackIfOpen(null);
  assert.equal(undone, 1);
});

test("only a deadlock counts as one: a wait that took too long is not undone by MySQL", () => {
  assert.equal(isDeadlock({ parent: { errno: 1213 } }), true);
  assert.equal(isDeadlock({ original: { errno: 1213 } }), true);
  assert.equal(isDeadlock({ parent: { errno: 1205 } }), false);
  assert.equal(isDeadlock(new Error("something else")), false);
  assert.equal(isDeadlock(undefined), false);
});

test("no catch block rolls back without looking whether the transaction has finished", () => {
  const offenders = [];
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      if (!entry.name.endsWith(".js")) return undefined;
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!/\bcatch\b.*\{\s*$/.test(line)) return;
        const indent = line.search(/\S/);
        for (let j = i + 1; j < lines.length && !(lines[j].search(/\S/) === indent && lines[j].trim().startsWith("}")); j += 1) {
          if (/await \w+\.rollback\(\);/.test(lines[j]) && !/finished/.test(lines[j])) offenders.push(`${path.relative(BACKEND, full)}:${j + 1}`);
        }
      });
      return undefined;
    });
  ["routes", "Services", "modules", "cron", "core"].forEach((dir) => walk(path.join(BACKEND, dir)));
  assert.deepEqual(offenders.filter((o) => !o.startsWith(path.join("core", "db"))), [], "Use rollbackIfOpen (core/db/transactions.js) in catch blocks");
});
