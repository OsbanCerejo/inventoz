"use strict";

// R0.6: exposure flags and write authority (addendum §24.8). Server-enforced; admins don't bypass flags;
// environment switches win; authority moves only with an approval reference and only forward.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const schemaGuard = require("../../core/schema/schemaGuard");
const { createFeatureFlagService } = require("../../modules/purchasing/flags/featureFlagService");
const { createAuthorityRegistry } = require("../../modules/purchasing/flags/authorityRegistry");
const constants = require("../../modules/purchasing/constants");
const migration = require("../../migrations/20261204_purchasing_001_flags_and_authority");
// Areas added after the first flags migration, each by its own migration.
const LATER_AREAS = [require("../../migrations/20261209_purchasing_130_corrections").AREA];

let db;
let app;
let flags;
let authority;
let admin;
let clerk;
let tester;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await schemaGuard.check(db.sequelize, { models: db });
  flags = createFeatureFlagService({ sequelize: db.sequelize });
  authority = createAuthorityRegistry({ sequelize: db.sequelize });
  app = await startApp((a) => a.use("/api/purchasing", require("../../modules/purchasing").router));
});

beforeEach(async () => {
  await reset();
  delete process.env.PURCHASING_ENABLED;
  delete process.env.PURCHASING_WRITES;
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
  tester = await createUser(db, { role: "listing" });
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const features = (who) => app.request("GET", "/api/purchasing/features", { token: who.token });

test("the migration seeds exactly the areas and write types the module knows (no drift)", async () => {
  assert.deepEqual([...migration.AREAS, ...LATER_AREAS].sort(), [...constants.AREAS].sort());
  assert.deepEqual(migration.WRITE_TYPES.map(([w]) => w).sort(), Object.keys(constants.WRITE_TYPES).sort());
  const [rows] = await db.sequelize.query("SELECT area, mode FROM purchasingFeatureFlags ORDER BY area");
  assert.deepEqual(rows.map((r) => r.area).sort(), [...constants.AREAS, ...constants.CAPABILITIES].sort());
  assert.ok(rows.every((r) => r.mode === "off"));
});

test("everything starts off, for admins too", async () => {
  const res = await features(admin);
  assert.equal(res.status, 200);
  assert.equal(res.body.enabled, false);
  assert.ok(Object.values(res.body.areas).every((a) => !a.read && !a.write));
});

test("read mode for admins: admins read but can't write; others see nothing", async () => {
  await flags.setFlag("payments", { mode: "read", audience: "admins", reason: "management preview" }, admin.user);
  assert.deepEqual(await flags.evaluate(admin.user, "payments", "read"), { allowed: true, reason: "ok" });
  assert.equal((await flags.evaluate(admin.user, "payments", "write")).reason, "area_read_only");
  assert.equal((await flags.evaluate(clerk.user, "payments", "read")).reason, "not_in_audience");
  const res = await features(admin);
  assert.deepEqual(res.body.areas.payments, { read: true, write: false });
  assert.equal(res.body.enabled, true);
});

test("a named audience admits only the listed users; admins don't bypass flags", async () => {
  await flags.setFlag(
    "invoices",
    { mode: "write", audience: "named", namedUserIds: [tester.user.id], reason: "pilot with one tester" },
    admin.user
  );
  assert.equal((await flags.evaluate(tester.user, "invoices", "write")).allowed, true);
  assert.equal((await flags.evaluate(clerk.user, "invoices", "read")).reason, "not_in_audience");
  assert.equal((await flags.evaluate(admin.user, "invoices", "read")).reason, "not_in_audience");
});

test("PURCHASING_WRITES=false refuses writes even where the flag allows them", async () => {
  await flags.setFlag("payments", { mode: "write", audience: "permitted", reason: "accepted area" }, admin.user);
  process.env.PURCHASING_WRITES = "false";
  assert.equal((await flags.evaluate(clerk.user, "payments", "write")).reason, "writes_disabled_by_environment");
  assert.equal((await flags.evaluate(clerk.user, "payments", "read")).allowed, true);
});

test("PURCHASING_ENABLED=false turns the whole section off", async () => {
  await flags.setFlag("reports", { mode: "read", audience: "permitted", reason: "reports for everyone" }, admin.user);
  process.env.PURCHASING_ENABLED = "false";
  const res = await features(admin);
  assert.equal(res.body.enabled, false);
  assert.equal(res.body.environment.enabled, false);
});

test("requireArea refuses on the server: 404 when not enabled, 403 when read-only", async () => {
  const guarded = await startApp((a) => {
    const { auth } = require("../../middleware/auth");
    a.get("/probe", auth, flags.requireArea("payments", "read"), (req, res) => res.json({ ok: true }));
    a.post("/probe", auth, flags.requireArea("payments", "write"), (req, res) => res.json({ ok: true }));
  });
  try {
    assert.equal((await guarded.request("GET", "/probe", { token: admin.token })).status, 404);
    await flags.setFlag("payments", { mode: "read", audience: "admins", reason: "management preview" }, admin.user);
    assert.equal((await guarded.request("GET", "/probe", { token: admin.token })).status, 200);
    const write = await guarded.request("POST", "/probe", { token: admin.token, body: {} });
    assert.equal(write.status, 403);
    assert.equal(write.body.code, "area_read_only");
    assert.equal((await guarded.request("GET", "/probe", { token: clerk.token })).status, 404);
    assert.equal((await guarded.request("GET", "/probe")).status, 401);
  } finally {
    await guarded.close();
  }
});

test("only admins change flags, a reason is required, and every change is audited", async () => {
  const denied = await app.request("PUT", "/api/purchasing/settings/flags/payments", {
    token: clerk.token,
    body: { mode: "write", reason: "trying" },
  });
  assert.equal(denied.status, 403);

  const noReason = await app.request("PUT", "/api/purchasing/settings/flags/payments", {
    token: admin.token,
    body: { mode: "read" },
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");

  const ok = await app.request("PUT", "/api/purchasing/settings/flags/payments", {
    token: admin.token,
    body: { mode: "read", audience: "admins", reason: "owner preview of payments" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.after.mode, "read");

  const [audit] = await db.sequelize.query(
    "SELECT entityType, entityKey, reason, userId, beforeJson, afterJson FROM purchasingSettingsAudit"
  );
  assert.equal(audit.length, 1);
  assert.equal(audit[0].entityKey, "payments");
  assert.equal(audit[0].userId, admin.user.id);
  const before = typeof audit[0].beforeJson === "string" ? JSON.parse(audit[0].beforeJson) : audit[0].beforeJson;
  assert.equal(before.mode, "off");
});

test("/features tells users who can see Purchasing where money writes are recorded, and tells others nothing", async () => {
  const off = await features(clerk);
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.writeAuthority, undefined);
  await flags.setFlag("vendors", { mode: "read", audience: "admins", reason: "owner preview" }, admin.user);
  flags.invalidate();
  const on = await features(admin);
  assert.equal(on.body.enabled, true);
  const [rows] = await db.sequelize.query("SELECT writeType, owner FROM purchasingAuthority");
  assert.equal(rows.length, Object.keys(constants.WRITE_TYPES).length);
  assert.deepEqual(on.body.writeAuthority, Object.fromEntries(rows.map((r) => [r.writeType, r.owner])));
  assert.equal(on.body.writeAuthority["payments.record"], "legacy_route");
  // Owner per write type only: no approval references, people or dates.
  assert.ok(Object.values(on.body.writeAuthority).every((o) => typeof o === "string"));
  assert.equal((await features(clerk)).body.writeAuthority, undefined);
});

test("settings show each flag's last change with its reason, and whether the encryption key is set (yes/no only)", async () => {
  const saved = process.env.PURCHASING_ENCRYPTION_KEY;
  try {
    const first = await app.request("GET", "/api/purchasing/settings/flags", { token: admin.token });
    assert.equal(first.status, 200);
    assert.equal(first.body.flags.payments.lastChange, null);
    await app.request("PUT", "/api/purchasing/settings/flags/payments", { token: admin.token, body: { mode: "read", audience: "admins", reason: "first look" } });
    await app.request("PUT", "/api/purchasing/settings/flags/payments", { token: admin.token, body: { mode: "off", reason: "seen enough for today" } });
    const after = await app.request("GET", "/api/purchasing/settings/flags", { token: admin.token });
    assert.equal(after.body.flags.payments.mode, "off");
    assert.equal(after.body.flags.payments.lastChange.reason, "seen enough for today");
    assert.equal(after.body.flags.payments.lastChange.userId, admin.user.id);
    assert.match(after.body.flags.payments.lastChange.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(after.body.flags.vendors.lastChange, null);
    // The cached flags are copied, never changed.
    assert.equal((await flags.getFlags()).payments.lastChange, undefined);

    delete process.env.PURCHASING_ENCRYPTION_KEY;
    const none = await app.request("GET", "/api/purchasing/settings/flags", { token: admin.token });
    assert.deepEqual(none.body.environment.encryption, { available: false });
    process.env.PURCHASING_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    const set = await app.request("GET", "/api/purchasing/settings/flags", { token: admin.token });
    assert.deepEqual(set.body.environment.encryption, { available: true });
    assert.ok(!JSON.stringify(set.body).includes(process.env.PURCHASING_ENCRYPTION_KEY));
  } finally {
    if (saved === undefined) delete process.env.PURCHASING_ENCRYPTION_KEY;
    else process.env.PURCHASING_ENCRYPTION_KEY = saved;
  }
});

test("bad input is refused", async () => {
  await assert.rejects(flags.setFlag("nope", { mode: "read", reason: "x".repeat(10) }, admin.user), { code: "unknown_area" });
  await assert.rejects(flags.setFlag("payments", { mode: "all", reason: "x".repeat(10) }, admin.user), { code: "bad_mode" });
  await assert.rejects(
    flags.setFlag("payments", { mode: "read", audience: "named", namedUserIds: [], reason: "x".repeat(10) }, admin.user),
    { code: "bad_ids" }
  );
});

test("authority starts with the legacy routes and moves only with an approval reference", async () => {
  assert.equal(await authority.ownerOf("payments.record"), "legacy_route");
  assert.equal(await authority.ownerOf("credits.refunds_holds"), "none");
  await assert.rejects(
    authority.transfer("payments.record", { to: "service", stage: "S3", reason: "payment cutover" }, admin.user),
    { code: "approval_required" }
  );
});

test("a dry run changes nothing; a real transfer is audited and makes the legacy guard refuse", async () => {
  const dry = await authority.transfer(
    "payments.record",
    { to: "service", stage: "S3", approvalRef: "OWNER-2027-01-15", reason: "payment cutover", dryRun: true },
    admin.user
  );
  assert.equal(dry.dryRun, true);
  assert.equal(await authority.ownerOf("payments.record"), "legacy_route");

  const guarded = await startApp((a) => {
    a.post("/legacy/pay", authority.legacyWriteGuard("payments.record", "Record payments in Purchasing."), (req, res) =>
      res.json({ wrote: true })
    );
  });
  try {
    assert.equal((await guarded.request("POST", "/legacy/pay", { body: {} })).status, 200);
    await authority.transfer(
      "payments.record",
      { to: "service", stage: "S3", approvalRef: "OWNER-2027-01-15", reason: "payment cutover" },
      admin.user
    );
    const refused = await guarded.request("POST", "/legacy/pay", { body: {} });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "moved_to_purchasing");
    assert.equal(refused.body.error, "Record payments in Purchasing.");
  } finally {
    await guarded.close();
  }
  const [audit] = await db.sequelize.query("SELECT entityType, entityKey FROM purchasingSettingsAudit");
  assert.deepEqual(audit.map((a) => `${a.entityType}:${a.entityKey}`), ["authority:payments.record"]);
});

test("forward only: no return to the legacy route once new-format records exist, and no stage going back", async () => {
  await authority.transfer(
    "payments.record",
    { to: "service", stage: "S3", approvalRef: "OWNER-2027-01-15", reason: "payment cutover" },
    admin.user
  );
  await db.sequelize.transaction((transaction) => authority.recordFirstNewRecord("payments.record", transaction));
  await assert.rejects(
    authority.transfer(
      "payments.record",
      { to: "legacy_route", stage: "S3", approvalRef: "OWNER-2027-01-20", reason: "trying to go back" },
      admin.user
    ),
    { code: "forward_only" }
  );
  await assert.rejects(
    authority.transfer(
      "payments.record",
      { to: "service", stage: "S2", approvalRef: "OWNER-2027-01-20", reason: "earlier stage" },
      admin.user
    ),
    { code: "forward_only" }
  );
});

test("the migration's down step refuses once settings have history", async () => {
  await flags.setFlag("overview", { mode: "read", audience: "admins", reason: "owner preview" }, admin.user);
  await assert.rejects(migration.down(db.sequelize.getQueryInterface()), /purchasingSettingsAudit has rows/);
  const [rows] = await db.sequelize.query("SELECT COUNT(*) AS n FROM purchasingFeatureFlags");
  assert.equal(Number(rows[0].n), constants.AREAS.length + constants.CAPABILITIES.length);
});
