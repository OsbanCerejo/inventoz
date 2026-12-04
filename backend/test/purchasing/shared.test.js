"use strict";

// The shared Purchasing toolkit: money conversion, idempotent commands, deadlock retry, append-only audit.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { toCents, toDecimal, splitCents } = require("../../modules/purchasing/shared/money");
const { runCommand, withTransaction, recordEvent } = require("../../modules/purchasing/shared/db");

let db;
let sequelize;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
});
beforeEach(() => reset());
after(() => sequelize.close());

const count = async (sql) => Number((await sequelize.query(sql))[0][0].n);

test("money: exact conversion both ways, refusals for fractions of a cent", () => {
  assert.equal(toCents("1234.56"), 123456);
  assert.equal(toCents("0.1"), 10);
  assert.equal(toCents(0.1 + 0.2 - 0.3 + 19.99), 1999);
  assert.equal(toCents("-5.00"), -500);
  assert.equal(toCents(null), null);
  assert.throws(() => toCents("1.005"), { code: "bad_amount" });
  assert.throws(() => toCents(1.005), { code: "bad_amount" });
  assert.throws(() => toCents("12,34"), { code: "bad_amount" });
  assert.equal(toDecimal(123456), "1234.56");
  assert.equal(toDecimal(-5), "-0.05");
  assert.equal(toDecimal(7), "0.07");
  const parts = splitCents(100001, [1, 2, 3]);
  assert.equal(parts.reduce((s, p) => s + p, 0), 100001);
});

test("runCommand: the work and the request row commit together; a repeat replays the stored result", async () => {
  let runs = 0;
  const work = async (transaction) => {
    runs += 1;
    await recordEvent(sequelize, transaction, { action: "test.ran", entityType: "test", entityId: "1" });
    return { value: 42 };
  };
  const first = await runCommand(sequelize, { requestId: "req-alpha-001", command: "test.cmd", payload: { a: 1 }, userId: 1 }, work);
  const again = await runCommand(sequelize, { requestId: "req-alpha-001", command: "test.cmd", payload: { a: 1 }, userId: 1 }, work);
  assert.deepEqual(first, { value: 42, replayed: false });
  assert.deepEqual(again, { value: 42, replayed: true });
  assert.equal(runs, 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents"), 1);
});

test("runCommand: the same id with a different payload or command is refused", async () => {
  await runCommand(sequelize, { requestId: "req-beta-0001", command: "test.cmd", payload: { a: 1 } }, async () => ({ ok: true }));
  await assert.rejects(
    runCommand(sequelize, { requestId: "req-beta-0001", command: "test.cmd", payload: { a: 2 } }, async () => ({ ok: true })),
    { status: 409, code: "request_id_reused" }
  );
  await assert.rejects(
    runCommand(sequelize, { requestId: "req-beta-0001", command: "other.cmd", payload: { a: 1 } }, async () => ({ ok: true })),
    { code: "request_id_reused" }
  );
});

test("runCommand: a failure rolls back the work and the request row, so a retry can run", async () => {
  await assert.rejects(
    runCommand(sequelize, { requestId: "req-gamma-001", command: "test.cmd", payload: {} }, async (transaction) => {
      await recordEvent(sequelize, transaction, { action: "test.partial", entityType: "test", entityId: "1" });
      throw Object.assign(new Error("simulated failure"), { status: 500 });
    }),
    /simulated failure/
  );
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents"), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingRequests"), 0);
  const retry = await runCommand(sequelize, { requestId: "req-gamma-001", command: "test.cmd", payload: {} }, async () => ({ ok: 1 }));
  assert.equal(retry.replayed, false);
});

test("runCommand: two identical submissions at the same moment do the work once", async () => {
  let runs = 0;
  const work = async (transaction) => {
    runs += 1;
    await recordEvent(sequelize, transaction, { action: "test.once", entityType: "test", entityId: "1" });
    await new Promise((r) => setTimeout(r, 150)); // hold the request row while the twin arrives
    return { done: true };
  };
  const args = { requestId: "req-delta-001", command: "test.cmd", payload: { x: 1 } };
  const [a, b] = await Promise.all([runCommand(sequelize, args, work), runCommand(sequelize, args, work)]);
  assert.equal(runs, 1);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents"), 1);
});

test("runCommand: a missing or malformed request id is refused", async () => {
  await assert.rejects(runCommand(sequelize, { command: "x", payload: {} }, async () => ({})), { code: "request_id_required" });
  await assert.rejects(runCommand(sequelize, { requestId: "bad id!", command: "x", payload: {} }, async () => ({})), {
    code: "request_id_required",
  });
});

test("withTransaction retries a deadlock and gives up after 3 retries", async () => {
  let calls = 0;
  const deadlock = () => Object.assign(new Error("Deadlock found"), { parent: { errno: 1213 } });
  const ok = await withTransaction(sequelize, async () => {
    calls += 1;
    if (calls < 3) throw deadlock();
    return "committed";
  });
  assert.equal(ok, "committed");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    withTransaction(sequelize, async () => {
      calls += 1;
      throw deadlock();
    }),
    /Deadlock/
  );
  assert.equal(calls, 4);
});

test("the audit trail is append-only: updates and deletes are refused by the database", async () => {
  await withTransaction(sequelize, (t) => recordEvent(sequelize, t, { action: "test.audit", entityType: "test", entityId: "9", after: { a: 1 } }));
  await assert.rejects(sequelize.query("UPDATE purchasingEvents SET action = 'changed'"), /append-only/);
  await assert.rejects(sequelize.query("DELETE FROM purchasingEvents"), /append-only/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents"), 1);
});
