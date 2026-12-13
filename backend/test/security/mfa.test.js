"use strict";

// Checkpoint 1, two-step sign-in, over HTTP against the test database (real routes/auth.js, routes/mfa.js,
// routes/Users.js and middleware/auth.js). Security keys are answered by test/security/softAuthenticator.js and
// checked by the real @simplewebauthn/server code; app codes come from otpauth with the secret the server gave out.
// What is checked is the outcome of each request:
// - once two-step sign-in is on, a new sign-in can do nothing but finish the second step;
// - forged, replayed, wrong-site and reused answers are refused; codes work once; five wrong tries pause it;
// - MFA_ENFORCEMENT=on forces the required groups (admins, money, people management, customer details) and nobody else;
// - sensitive actions need a confirmation from the last 10 minutes; the last key can't be removed when it is required.

require("../support/env");
process.env.WEBAUTHN_ORIGINS = "http://localhost:5173";
process.env.WEBAUTHN_RP_ID = "localhost";
process.env.PURCHASING_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
delete process.env.MFA_ENFORCEMENT;

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const OTPAuth = require("otpauth");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { grant, call } = require("./helpers");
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
  delete process.env.MFA_ENFORCEMENT;
});

const PASSWORD = "correct-horse-battery";
const ORIGIN = "http://localhost:5173";
let n = 0;
const person = async (overrides = {}) => {
  n += 1;
  return db.User.create({
    name: `Person ${n}`,
    username: `mfa_person_${n}_${Date.now()}`,
    email: `mfa_person_${n}_${Date.now()}@example.test`,
    password: PASSWORD,
    role: "listing",
    isActive: true,
    ...overrides,
  });
};
const login = async (user) => {
  const res = await call(app, "POST", "/auth/login", { body: { email: user.email, password: PASSWORD } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
};
const sessionOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sessionId;
const softKey = () => createSoftKey({ origin: ORIGIN, rpId: "localhost" });

const addKey = async (token, key, name = "Desk key") => {
  const opts = await call(app, "POST", "/auth/mfa/webauthn/register/options", { token });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  return call(app, "POST", "/auth/mfa/webauthn/register/verify", { token, body: { response: key.register(opts.body), name } });
};
const confirmWithKey = async (token, key, signOptions = {}) => {
  const opts = await call(app, "POST", "/auth/mfa/webauthn/authenticate/options", { token });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  return call(app, "POST", "/auth/mfa/webauthn/authenticate/verify", { token, body: { response: key.sign(opts.body, signOptions) } });
};
const addApp = async (token) => {
  const setup = await call(app, "POST", "/auth/mfa/totp/setup", { token });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const totp = new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(setup.body.secret) });
  const res = await call(app, "POST", "/auth/mfa/totp/confirm", { token, body: { code: totp.generate(), name: "Phone" } });
  return { res, totp };
};
const historyText = async () => {
  const [rows] = await db.sequelize.query("SELECT event, details, reason FROM securityAudit ORDER BY seq");
  return { rows, text: JSON.stringify(rows) };
};
const ageConfirmation = (token, minutes) =>
  db.sequelize.query("UPDATE UserSessions SET mfaAt = DATE_SUB(NOW(3), INTERVAL :minutes MINUTE) WHERE sessionId = :sid", {
    replacements: { minutes, sid: sessionOf(token) },
  });

test("turning it on with a security key: 10 backup codes shown once, never stored or recorded in plain text", async () => {
  const p = await person();
  const first = await login(p);
  assert.equal(first.body.mfa, null, "not on yet: nothing to do after the password");

  const key = softKey();
  const added = await addKey(first.body.token, key);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.firstFactor, true);
  assert.equal(added.body.backupCodes.length, 10);
  assert.ok(added.body.backupCodes.every((c) => /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(c)));

  const status = await call(app, "GET", "/auth/mfa/status", { token: first.body.token });
  assert.equal(status.body.enabled, true);
  assert.equal(status.body.backupCodesLeft, 10);
  assert.equal(status.body.factors.length, 1);
  assert.equal(status.body.factors[0].name, "Desk key");

  const [stored] = await db.sequelize.query("SELECT codeHash FROM mfaBackupCodes WHERE userId = :id", { replacements: { id: p.id } });
  const plain = added.body.backupCodes.map((c) => c.replace("-", ""));
  assert.ok(stored.every((r) => r.codeHash.startsWith("$2") && !plain.includes(r.codeHash)), "only bcrypt hashes are stored");
  const { rows, text } = await historyText();
  assert.ok(rows.some((r) => r.event === "mfa_factor_added"));
  for (const code of added.body.backupCodes) assert.ok(!text.includes(code) && !text.includes(code.replace("-", "")), "no backup code in the history");
});

test("once it is on, a new sign-in can only finish the second step; a security key finishes it", async () => {
  const p = await person();
  const key = softKey();
  await addKey((await login(p)).body.token, key);

  const second = await login(p);
  assert.deepEqual(second.body.mfa, { needed: true, enroll: false, methods: ["webauthn", "backup"] });
  const token = second.body.token;
  assert.equal((await call(app, "GET", "/auth/permissions", { token })).status, 403);
  const blocked = await call(app, "GET", "/api/users", { token });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "mfa_required");
  assert.equal((await call(app, "GET", "/auth/me", { token })).status, 200, "who am I still answers");

  const confirmed = await confirmWithKey(token, key);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await call(app, "GET", "/auth/permissions", { token })).status, 200);
  const { rows } = await historyText();
  assert.ok(rows.some((r) => r.event === "mfa_confirmed"));
});

test("forged, replayed and wrong-site security key answers are refused", async () => {
  const p = await person();
  const key = softKey();
  await addKey((await login(p)).body.token, key);
  const token = (await login(p)).body.token;

  // Another site's page asking the key (phishing): wrong origin.
  assert.equal((await confirmWithKey(token, key, { useOrigin: "https://inventoz-login.example.com" })).status, 400);
  // A key registered somewhere else, never on this account.
  assert.equal((await confirmWithKey(token, softKey())).status, 400);
  // A good answer used twice: the challenge works once.
  const opts = await call(app, "POST", "/auth/mfa/webauthn/authenticate/options", { token });
  const answer = key.sign(opts.body);
  assert.equal((await call(app, "POST", "/auth/mfa/webauthn/authenticate/verify", { token, body: { response: answer } })).status, 200);
  const again = await call(app, "POST", "/auth/mfa/webauthn/authenticate/verify", { token, body: { response: answer } });
  assert.equal(again.status, 400);
  // A signature counter that goes backwards (a cloned key) is refused.
  const token3 = (await login(p)).body.token;
  const opts3 = await call(app, "POST", "/auth/mfa/webauthn/authenticate/options", { token: token3 });
  const stale = key.sign(opts3.body, { keepCount: true });
  assert.equal((await call(app, "POST", "/auth/mfa/webauthn/authenticate/verify", { token: token3, body: { response: stale } })).status, 400);
  assert.equal((await call(app, "GET", "/api/users", { token: token3 })).status, 403, "still not past the second step");
});

test("authenticator app: wrong code refused, a code works once, the next code works", async () => {
  const p = await person();
  const t1 = (await login(p)).body.token;
  const setup = await call(app, "POST", "/auth/mfa/totp/setup", { token: t1 });
  assert.equal(setup.status, 200);
  assert.match(setup.body.uri, /^otpauth:\/\/totp\/Inventoz:/);
  assert.equal((await call(app, "POST", "/auth/mfa/totp/confirm", { token: t1, body: { code: "000000" } })).status, 400);
  const totp = new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(setup.body.secret) });
  const confirmed = await call(app, "POST", "/auth/mfa/totp/confirm", { token: t1, body: { code: totp.generate(), name: "Phone" } });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.backupCodes.length, 10);

  const [[row]] = await db.sequelize.query("SELECT secret FROM mfaCredentials WHERE userId = :id", { replacements: { id: p.id } });
  assert.ok(!Buffer.from(row.secret).toString("latin1").includes(setup.body.secret), "the secret is stored encrypted");

  const t2 = (await login(p)).body.token;
  const now = totp.generate();
  const used = await call(app, "POST", "/auth/mfa/totp/verify", { token: t2, body: { code: now } });
  assert.equal(used.status, 400, "the code used at setup can't be used again");
  const nextCode = totp.generate({ timestamp: Date.now() + 30 * 1000 });
  assert.equal((await call(app, "POST", "/auth/mfa/totp/verify", { token: t2, body: { code: nextCode } })).status, 200);
  const t3 = (await login(p)).body.token;
  assert.equal((await call(app, "POST", "/auth/mfa/totp/verify", { token: t3, body: { code: nextCode } })).status, 400, "and that one only once");
});

test("backup codes work once each; five wrong tries pause the second step for 15 minutes", async () => {
  const p = await person();
  const added = await addKey((await login(p)).body.token, softKey());
  const [code1] = added.body.backupCodes;

  const t2 = (await login(p)).body.token;
  const ok = await call(app, "POST", "/auth/mfa/backup/verify", { token: t2, body: { code: code1.toLowerCase() } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.backupCodesLeft, 9);
  const t3 = (await login(p)).body.token;
  assert.equal((await call(app, "POST", "/auth/mfa/backup/verify", { token: t3, body: { code: code1 } })).status, 400, "used once already");

  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await call(app, "POST", "/auth/mfa/backup/verify", { token: t3, body: { code: "AAAAA-AAAAA" } })).status, 400);
  }
  const paused = await call(app, "POST", "/auth/mfa/backup/verify", { token: t3, body: { code: added.body.backupCodes[1] } });
  assert.equal(paused.status, 429, "the sixth try is refused even with a right code");
  assert.equal(paused.body.code, "mfa_paused");
  assert.equal((await call(app, "GET", "/api/users", { token: t3 })).status, 403);
});

test("MFA_ENFORCEMENT=on forces admins, money, people management and customer details, and nobody else", async () => {
  process.env.MFA_ENFORCEMENT = "on";
  const admin = await person({ role: "admin" });
  const payer = await person();
  await grant(db, payer, ["payments.record"]);
  const support = await person();
  await grant(db, support, ["customerService.view"]);
  const packer = await person({ role: "packing" });
  await grant(db, packer, ["tiktokFulfillment.view", "tiktokFulfillment.edit", "packing.view"]);

  for (const who of [admin, payer, support]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await login(who);
    assert.deepEqual(res.body.mfa, { needed: true, enroll: true, methods: [] }, who.username);
    // eslint-disable-next-line no-await-in-loop
    const blocked = await call(app, "GET", "/auth/permissions", { token: res.body.token });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.enroll, true);
  }
  const packing = await login(packer);
  assert.equal(packing.body.mfa, null, "a packer is not forced");
  assert.equal((await call(app, "GET", "/auth/permissions", { token: packing.body.token })).status, 200);

  // A forced person can set it up with only the password step, and is then let in.
  const adminLogin = await login(admin);
  const added = await addKey(adminLogin.body.token, softKey());
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal((await call(app, "GET", "/api/users", { token: adminLogin.body.token })).status, 200);

  delete process.env.MFA_ENFORCEMENT;
  assert.equal((await login(payer)).body.mfa, null, "with enforcement off, nobody without it set up is forced");
});

test("changing someone's access needs a second step from the last 10 minutes", async () => {
  const admin = await person({ role: "admin" });
  const key = softKey();
  const token = (await login(admin)).body.token;
  await addKey(token, key);
  const target = await person();
  const [[perm]] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` = 'products.view'");
  const save = () => call(app, "PUT", `/api/users/${target.id}/permissions`, { token, body: { permissions: [{ permissionId: perm.id, allowed: true }] } });

  assert.equal((await save()).status, 200, "just confirmed: allowed");
  await ageConfirmation(token, 11);
  const stale = await save();
  assert.equal(stale.status, 403);
  assert.equal(stale.body.code, "mfa_recent_required");
  assert.equal((await call(app, "PATCH", `/api/users/${target.id}/toggle-status`, { token })).status, 403);
  assert.equal((await confirmWithKey(token, key)).status, 200);
  assert.equal((await save()).status, 200, "confirmed again: allowed");
});

test("removing keys: needs a recent confirmation, and the last one can't go when two-step sign-in is required", async () => {
  const admin = await person({ role: "admin" });
  const t = (await login(admin)).body.token;
  await addKey(t, softKey());
  const [[k]] = await db.sequelize.query("SELECT id FROM mfaCredentials WHERE userId = :id", { replacements: { id: admin.id } });
  const removed = await call(app, "DELETE", `/auth/mfa/factors/${k.id}`, { token: t });
  assert.equal(removed.status, 409, "an admin must keep one");
  assert.equal(removed.body.code, "mfa_last_factor_required");

  const lister = await person();
  const t2 = (await login(lister)).body.token;
  await addKey(t2, softKey());
  const [[k2]] = await db.sequelize.query("SELECT id FROM mfaCredentials WHERE userId = :id", { replacements: { id: lister.id } });
  await ageConfirmation(t2, 11);
  assert.equal((await call(app, "DELETE", `/auth/mfa/factors/${k2.id}`, { token: t2 })).status, 403, "not confirmed recently");
  await ageConfirmation(t2, 0);
  const off = await call(app, "DELETE", `/auth/mfa/factors/${k2.id}`, { token: t2 });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.turnedOff, true);
  assert.equal((await login(lister)).body.mfa, null, "off again: no second step");
  const [[left]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM mfaBackupCodes WHERE userId = :id", { replacements: { id: lister.id } });
  assert.equal(Number(left.n), 0, "its backup codes are gone too");
});

test("adding a second key needs a recent confirmation, so a stolen half-signed-in session can't add its own key", async () => {
  const p = await person();
  const key = softKey();
  await addKey((await login(p)).body.token, key);
  const pending = (await login(p)).body.token; // password only
  const res = await call(app, "POST", "/auth/mfa/webauthn/register/options", { token: pending });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, "mfa_recent_required");
  const setup = await call(app, "POST", "/auth/mfa/totp/setup", { token: pending });
  assert.equal(setup.status, 403);
});

test("while it is optional, the Users page shows nobody as needing it; once required, the required people", async () => {
  const admin = await person({ role: "admin" });
  const payer = await person();
  await grant(db, payer, ["payments.record"]);
  const packer = await person({ role: "packing" });
  const token = (await login(admin)).body.token;
  assert.equal((await addKey(token, softKey())).status, 200, "the admin looking has it on, so the page opens either way");
  const needed = async () => {
    const res = await call(app, "GET", "/api/users", { token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.filter((u) => u.mfaRequired).map((u) => u.id).sort((a, b) => a - b);
  };

  assert.deepEqual(await needed(), [], "optional: nobody is shown as needing it");
  process.env.MFA_ENFORCEMENT = "on";
  // Required means the access calls for it; the page shows "On" for the admin (on already) and "Off: needed" for the payer.
  assert.deepEqual(await needed(), [admin.id, payer.id].sort((a, b) => a - b));
  assert.ok(!(await needed()).includes(packer.id));
});
