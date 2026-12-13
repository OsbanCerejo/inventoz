"use strict";

// Checkpoint 1: the owner and the security history, over HTTP against the test database.
// - Nobody but the owner changes the owner's account or ends the owner's sessions; only the owner resets someone's
//   two-step sign-in, and that ends all of that person's sessions at once.
// - The owner's console recovery code works once, for 15 minutes, and ends the owner's sessions when it is made.
// - There can't be two owners (the database refuses).
// - The history records sign-ins, failures (existing accounts only, never what was typed), sign-outs and changes;
//   never a password, code or token; its chain shows any edit or removal; triggers refuse edits; parallel writes
//   still give one unbroken chain; the nightly check reports a break.
// - Renewing a sign-in works only from the staff app's address.

require("../support/env");
process.env.WEBAUTHN_ORIGINS = "http://localhost:5173";
process.env.WEBAUTHN_RP_ID = "localhost";
delete process.env.MFA_ENFORCEMENT;

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { call, refreshCookieFrom } = require("./helpers");
const { createSoftKey } = require("./softAuthenticator");

let db;
let app;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/auth", require("../../routes/auth"));
    a.use("/api/users", require("../../routes/Users"));
  });
});
after(async () => {
  if (app) await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const PASSWORD = "correct-horse-battery";
let n = 0;
const person = async (overrides = {}) => {
  n += 1;
  const stamp = `${n}_${Date.now()}`;
  return db.User.create({
    name: `Person ${stamp}`,
    username: `own_${stamp}`,
    email: `own_${stamp}@example.test`,
    password: PASSWORD,
    role: "listing",
    isActive: true,
    ...overrides,
  });
};
const login = async (user, password = PASSWORD) => call(app, "POST", "/auth/login", { body: { email: user.email, password } });
const tokenOf = async (user) => {
  const res = await login(user);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token;
};
const makeOwner = (user) => db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: user.id } });
const history = async () => (await db.sequelize.query("SELECT seq, event, actorUserId, targetId, details FROM securityAudit ORDER BY seq"))[0];
const { securityAudit } = require("../../core/security/audit");
const TRIGGERS = [
  `CREATE TRIGGER security_audit_no_update BEFORE UPDATE ON securityAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'securityAudit is insert-only'`,
  `CREATE TRIGGER security_audit_no_delete BEFORE DELETE ON securityAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'securityAudit is insert-only'`,
];

test("an admin who isn't the owner can't change, turn off, delete or sign out the owner; the owner can act on others", async () => {
  const owner = await person({ role: "admin" });
  await makeOwner(owner);
  const admin = await person({ role: "admin" });
  const token = await tokenOf(admin);
  const ownerToken = await tokenOf(owner);

  const tries = [
    await call(app, "PUT", `/api/users/${owner.id}`, { token, body: { name: "Taken over", password: "new-password-123" } }),
    await call(app, "PATCH", `/api/users/${owner.id}/toggle-status`, { token }),
    await call(app, "DELETE", `/api/users/${owner.id}`, { token }),
    await call(app, "POST", `/api/users/${owner.id}/sessions/end-all`, { token }),
    await call(app, "POST", `/api/users/sessions/${JSON.parse(Buffer.from(ownerToken.split(".")[1], "base64url")).sessionId}/end`, { token }),
  ];
  for (const r of tries) assert.equal(r.status, 403, JSON.stringify(r.body));
  const row = await db.User.findByPk(owner.id);
  assert.equal(row.name, owner.name);
  assert.equal(row.isActive, true);
  assert.equal((await call(app, "GET", "/auth/me", { token: ownerToken })).status, 200, "the owner is still signed in");

  const other = await person();
  assert.equal((await call(app, "PUT", `/api/users/${other.id}`, { token: ownerToken, body: { name: "Renamed by owner" } })).status, 200);
});

test("only the owner resets someone's two-step sign-in; it removes their keys and ends their sessions at once", async () => {
  const owner = await person({ role: "admin" });
  await makeOwner(owner);
  const admin = await person({ role: "admin" });
  const staff = await person();
  const staffToken = await tokenOf(staff);
  const key = createSoftKey({ origin: "http://localhost:5173", rpId: "localhost" });
  const opts = await call(app, "POST", "/auth/mfa/webauthn/register/options", { token: staffToken });
  assert.equal((await call(app, "POST", "/auth/mfa/webauthn/register/verify", { token: staffToken, body: { response: key.register(opts.body) } })).status, 200);

  const byAdmin = await call(app, "POST", `/api/users/${staff.id}/mfa/reset`, { token: await tokenOf(admin) });
  assert.equal(byAdmin.status, 403);
  const ownerToken = await tokenOf(owner);
  assert.equal((await call(app, "POST", `/api/users/${owner.id}/mfa/reset`, { token: ownerToken })).status, 400, "not your own here");
  const byOwner = await call(app, "POST", `/api/users/${staff.id}/mfa/reset`, { token: ownerToken });
  assert.equal(byOwner.status, 200, JSON.stringify(byOwner.body));

  assert.equal((await call(app, "GET", "/auth/me", { token: staffToken })).status, 401, "their open session ended");
  const [[left]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM mfaCredentials WHERE userId = :id AND revokedAt IS NULL", { replacements: { id: staff.id } });
  assert.equal(Number(left.n), 0);
  assert.equal((await login(staff)).body.mfa, null, "they sign in with the password and can set it up again");
  assert.ok((await history()).some((r) => r.event === "mfa_reset" && Number(r.actorUserId) === owner.id && r.targetId === String(staff.id)));
});

test("the owner's console recovery code: ends the owner's sessions, works once, only for 15 minutes", async () => {
  const owner = await person({ role: "admin" });
  await makeOwner(owner);
  const ownerToken = await tokenOf(owner);
  const key = createSoftKey({ origin: "http://localhost:5173", rpId: "localhost" });
  const opts = await call(app, "POST", "/auth/mfa/webauthn/register/options", { token: ownerToken });
  await call(app, "POST", "/auth/mfa/webauthn/register/verify", { token: ownerToken, body: { response: key.register(opts.body) } });

  const { mfaService } = require("../../core/security/mfaService");
  const code = await mfaService().issueOwnerRecoveryCode({ ownerUserId: owner.id });
  assert.equal((await call(app, "GET", "/auth/me", { token: ownerToken })).status, 401, "every owner session ended");

  const t1 = (await login(owner)).body.token;
  const ok = await call(app, "POST", "/auth/mfa/backup/verify", { token: t1, body: { code } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.recovery, true);
  const t2 = (await login(owner)).body.token;
  assert.equal((await call(app, "POST", "/auth/mfa/backup/verify", { token: t2, body: { code } })).status, 400, "works once");

  const late = await mfaService().issueOwnerRecoveryCode({ ownerUserId: owner.id });
  await db.sequelize.query("UPDATE mfaChallenges SET expiresAt = DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE purpose = 'owner_recovery'");
  const t3 = (await login(owner)).body.token;
  assert.equal((await call(app, "POST", "/auth/mfa/backup/verify", { token: t3, body: { code: late } })).status, 400, "expired");
  const events = (await history()).map((r) => r.event);
  assert.ok(events.includes("owner_recovery_code_issued"));
  assert.ok(!JSON.stringify(await history()).includes(code.replace("-", "")), "the code is not in the history");
});

test("there can't be two owners", async () => {
  const a = await person({ role: "admin" });
  const b = await person({ role: "admin" });
  await makeOwner(a);
  await assert.rejects(() => makeOwner(b), (error) => error.name === "SequelizeUniqueConstraintError");
  const [[count]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM userSecurity WHERE ownerSlot = 1");
  assert.equal(Number(count.n), 1);
});

test("the history records sign-ins, failures and sign-outs, never what was typed, and stays one unbroken chain", async () => {
  const p = await person();
  const typedPassword = "Typed-Wrong-Password-77";
  assert.equal((await login(p, typedPassword)).status, 401);
  const typedEmail = "someone-not-here-55@example.test";
  assert.equal((await call(app, "POST", "/auth/login", { body: { email: typedEmail, password: typedPassword } })).status, 401);
  const ok = await login(p);
  const cookie = refreshCookieFrom(ok);
  await call(app, "POST", "/auth/logout", { token: ok.body.token, cookie });

  const rows = await history();
  assert.deepEqual(
    rows.map((r) => r.event),
    ["sign_in_failed", "sign_in", "sign_out"],
    "an unknown email leaves no entry at all"
  );
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(typedPassword) && !text.includes(typedEmail) && !text.includes(PASSWORD));
  const check = await securityAudit().verify();
  assert.deepEqual(check, { ok: true, rows: 3, lastSeq: 3 });
});

test("secrets handed to the history by mistake are dropped", async () => {
  await securityAudit().record({
    event: "test_event",
    details: {
      password: "p4ss",
      newPassword: "p4ss2",
      token: "tok",
      refreshToken: "rtok",
      code: "123456",
      backupCodes: ["AAAAA-BBBBB"],
      totpSecret: "JBSWY3DPEHPK3PXP",
      pin: "4321",
      accountNumber: "000123456789",
      routingNumber: "021000021",
      nested: { authorization: "Bearer x", fine: "kept" },
      passwordChanged: true,
      name: "kept too",
    },
  });
  const [row] = await history();
  assert.deepEqual(JSON.parse(row.details), { name: "kept too", nested: { fine: "kept" }, passwordChanged: true });
});

test("edits and removals are refused by the database, and if forced, the chain shows exactly where", async () => {
  for (let i = 0; i < 5; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await securityAudit().record({ event: "test_event", details: { i } });
  }
  await assert.rejects(() => db.sequelize.query("UPDATE securityAudit SET event = 'nothing' WHERE seq = 2"), /insert-only/);
  await assert.rejects(() => db.sequelize.query("DELETE FROM securityAudit WHERE seq = 2"), /insert-only/);
  assert.equal((await securityAudit().verify()).ok, true);

  // Someone with full database access drops the triggers and edits: the chain catches it.
  await db.sequelize.query("DROP TRIGGER security_audit_no_update");
  await db.sequelize.query("DROP TRIGGER security_audit_no_delete");
  try {
    await db.sequelize.query("UPDATE securityAudit SET details = '{\"i\":99}' WHERE seq = 3");
    assert.deepEqual(await securityAudit().verify(), { ok: false, problem: "changed", seq: 3 });
    await db.sequelize.query("UPDATE securityAudit SET details = '{\"i\":2}' WHERE seq = 3");
    assert.equal((await securityAudit().verify()).ok, true, "put back exactly: intact again");

    await db.sequelize.query("DELETE FROM securityAudit WHERE seq = 4");
    assert.deepEqual(await securityAudit().verify(), { ok: false, problem: "missing", seq: 4 });

    const { runOnce } = require("../../cron/securityHistoryCheck");
    const sent = [];
    const logged = [];
    const result = await runOnce({
      send: async (m) => sent.push(m) && true,
      log: { log: () => {}, error: (m) => logged.push(m) },
      env: { SECURITY_ALERT_EMAILS: "owner@example.test" },
    });
    assert.equal(result.ok, false);
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /security history check failed/);
    assert.ok(logged.some((m) => /SECURITY HISTORY CHECK FAILED: entry number 4 is missing/.test(m)));
  } finally {
    for (const sql of TRIGGERS) {
      // eslint-disable-next-line no-await-in-loop
      await db.sequelize.query(sql);
    }
  }
});

test("twenty entries written at the same moment still make one unbroken chain", async () => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => securityAudit().record({ event: "test_parallel", details: { i } })));
  const rows = await history();
  assert.deepEqual(rows.map((r) => Number(r.seq)), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual(await securityAudit().verify(), { ok: true, rows: 20, lastSeq: 20 });
});

test("renewing a sign-in works only from the staff app's address", async () => {
  const p = await person();
  const cookie = refreshCookieFrom(await login(p));
  const without = await call(app, "POST", "/auth/refresh", { cookie });
  assert.equal(without.status, 403);
  const otherSite = await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "https://orders.hbadeals.com" } });
  assert.equal(otherSite.status, 403, "the public HBA site may call the server, but not renew staff sign-ins");
  const evil = await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "https://evil.example.com" } });
  assert.equal(evil.status, 403);
  const app1 = await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "http://localhost:5173" } });
  assert.equal(app1.status, 200, JSON.stringify(app1.body));
  assert.ok(app1.body.token);
});

test("the database change: down removes everything it added, up makes the Operating Expenses owner the Inventoz owner", async () => {
  const migration = require("../../migrations/20261213_security_020_history_mfa_owner");
  const qi = db.sequelize.getQueryInterface();
  const opexOwner = await person({ role: "admin" });
  const viewer = await person();
  await db.sequelize.query("INSERT INTO opexAccess (userId, level) VALUES (:a, 'owner'), (:b, 'view')", {
    replacements: { a: opexOwner.id, b: viewer.id },
  });
  const tablesNow = async () =>
    (
      await db.sequelize.query(
        "SELECT LOWER(TABLE_NAME) AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN ('securityaudit','securityaudithead','usersecurity','mfacredentials','mfabackupcodes','mfachallenges') ORDER BY t"
      )
    )[0].map((r) => r.t);
  const mfaAtColumn = async () =>
    Number(
      (
        await db.sequelize.query(
          "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'usersessions' AND COLUMN_NAME = 'mfaAt'"
        )
      )[0][0].n
    );

  await migration.down(qi);
  assert.deepEqual(await tablesNow(), []);
  assert.equal(await mfaAtColumn(), 0);

  await migration.up(qi);
  assert.equal((await tablesNow()).length, 6);
  assert.equal(await mfaAtColumn(), 1);
  const [owners] = await db.sequelize.query("SELECT userId FROM userSecurity WHERE ownerSlot = 1");
  assert.deepEqual(owners.map((r) => Number(r.userId)), [opexOwner.id]);
  const [[head]] = await db.sequelize.query("SELECT lastSeq, lastHash FROM securityAuditHead WHERE id = 1");
  assert.equal(Number(head.lastSeq), 0);
  assert.equal(head.lastHash, "0".repeat(64));
  const [triggers] = await db.sequelize.query(
    "SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'securityAudit' ORDER BY name"
  );
  assert.deepEqual(triggers.map((t) => t.name), ["security_audit_no_delete", "security_audit_no_update"]);
});

test("between the deploy and the database change, sign-in and sessions work as before", async () => {
  const migration = require("../../migrations/20261213_security_020_history_mfa_owner");
  const ready = require("../../core/security/ready");
  const qi = db.sequelize.getQueryInterface();
  const p = await person({ role: "admin" });
  await migration.down(qi);
  ready.resetForTests();
  try {
    const res = await login(p);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.mfa, null);
    assert.equal((await call(app, "GET", "/api/users", { token: res.body.token })).status, 200);
    assert.equal((await call(app, "GET", "/auth/mfa/status", { token: res.body.token })).status, 503);
    const cookie = refreshCookieFrom(res);
    assert.equal((await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "http://localhost:5173" } })).status, 200);
    assert.equal((await call(app, "POST", "/auth/logout", { token: res.body.token, cookie })).status, 200);
    assert.equal((await call(app, "GET", "/auth/me", { token: res.body.token })).status, 401);
  } finally {
    await migration.up(qi);
    ready.resetForTests();
  }
});
