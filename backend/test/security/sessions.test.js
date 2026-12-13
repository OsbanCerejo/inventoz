"use strict";

// Phase 0 security, sign-in and sessions, over HTTP against the test database (real routes/auth.js and
// routes/Users.js). What is checked is the outcome of each request, not which middleware is present:
// - the login page gives the same answer for an unknown email and a wrong password;
// - the per-email limit holds whatever address the request claims;
// - a logged-out, ended, idle or too-old session stops working at once, with the access token it already issued;
// - a new password, a deactivation, "end session" and "end all" take effect on the next request.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { createAccessToken } = require("../../utils/authTokens");
const { grant, call, refreshCookieFrom } = require("./helpers");

let db;
let app;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.set("trust proxy", true); // as in index.js, so X-Forwarded-For decides req.ip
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
const person = async (overrides = {}) => {
  const n = Math.floor(Math.random() * 1e9);
  return db.User.create({
    name: `Person ${n}`,
    username: `person_${n}`,
    email: `person_${n}@example.test`,
    password: PASSWORD,
    role: "listing",
    isActive: true,
    ...overrides,
  });
};
const login = (email, password = PASSWORD, ip = "203.0.113.10") =>
  call(app, "POST", "/auth/login", { body: { email, password }, headers: { "x-forwarded-for": ip } });
const me = (token) => call(app, "GET", "/auth/me", { token });
const sessionOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sessionId;

test("an unknown email and a wrong password get the same answer; 'inactive' only after the right password", async () => {
  const p = await person();
  const unknown = await login("nobody-here@example.test", "whatever", "203.0.113.1");
  const wrong = await login(p.email, "not-the-password", "203.0.113.2");
  assert.equal(unknown.status, 401);
  assert.equal(wrong.status, 401);
  assert.deepEqual(unknown.body, wrong.body);
  assert.equal(unknown.body.error, "Invalid email or password");

  const off = await person({ isActive: false });
  const offWrong = await login(off.email, "not-the-password", "203.0.113.3");
  assert.equal(offWrong.status, 401);
  assert.equal(offWrong.body.error, "Invalid email or password");
  const offRight = await login(off.email, PASSWORD, "203.0.113.4");
  assert.equal(offRight.status, 403);
  assert.match(offRight.body.error, /inactive/);
});

test("guessing one account's password from many claimed addresses is stopped after 20 tries", async () => {
  const p = await person();
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await login(p.email, `guess-${i}`, `198.51.100.${i + 1}`);
    assert.equal(res.status, 401, `try ${i + 1}`);
  }
  const blocked = await login(p.email, PASSWORD, "198.51.100.200");
  assert.equal(blocked.status, 429, "even the right password waits once the email has 20 failures");
  // Another account is not affected.
  const other = await person();
  assert.equal((await login(other.email, PASSWORD, "198.51.100.201")).status, 200);
});

test("sign in, then log out: the access token stops working at once and the refresh cookie can't renew it", async () => {
  const p = await person();
  const res = await login(p.email);
  assert.equal(res.status, 200);
  const { token } = res.body;
  const cookie = refreshCookieFrom(res);
  assert.ok(cookie, "the refresh cookie is set");
  assert.equal((await me(token)).status, 200);

  const renewed = await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "http://localhost:5173" } });
  assert.equal(renewed.status, 200, "refresh works while the session is open");
  assert.equal((await me(renewed.body.token)).status, 200);

  const out = await call(app, "POST", "/auth/logout", { cookie, token });
  assert.equal(out.status, 200);
  assert.equal((await me(token)).status, 401, "the old access token is refused");
  assert.equal((await me(renewed.body.token)).status, 401, "so is the renewed one (same session)");
  assert.equal((await call(app, "POST", "/auth/refresh", { cookie, headers: { origin: "http://localhost:5173" } })).status, 401, "the refresh cookie can't renew it");

  const row = await db.UserSession.findOne({ where: { sessionId: sessionOf(token) } });
  assert.equal(row.isActive, false);
  assert.ok(row.logoutAt);
});

test("logging out with only the access token (no cookie) still ends that session", async () => {
  const p = await person();
  const { token } = (await login(p.email)).body;
  assert.equal((await call(app, "POST", "/auth/logout", { token })).status, 200);
  assert.equal((await me(token)).status, 401);
});

test("an idle session (no request for over an hour) and a session older than 16 hours stop working", async () => {
  const p = await person();
  const idle = (await login(p.email)).body.token;
  const old = (await login(p.email, PASSWORD, "203.0.113.20")).body.token;
  const fresh = (await login(p.email, PASSWORD, "203.0.113.21")).body.token;

  await db.UserSession.update({ lastSeenAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }, { where: { sessionId: sessionOf(idle) } });
  await db.UserSession.update({ loginAt: new Date(Date.now() - 17 * 60 * 60 * 1000) }, { where: { sessionId: sessionOf(old) } });

  assert.equal((await me(idle)).status, 401, "idle");
  assert.equal((await me(old)).status, 401, "too old");
  assert.equal((await me(fresh)).status, 200, "the person's other session is unaffected");

  const idleRow = await db.UserSession.findOne({ where: { sessionId: sessionOf(idle) } });
  // closeSession runs after the answer; give it a moment.
  for (let i = 0; i < 20 && idleRow.isActive; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 25));
    // eslint-disable-next-line no-await-in-loop
    await idleRow.reload();
  }
  assert.equal(idleRow.isActive, false, "the idle session is closed in the list too");
});

test("a token that names no session, or another person's session, is refused", async () => {
  const p = await person();
  assert.equal((await me(createAccessToken(p))).status, 401, "no session in the token");

  const q = await person();
  const theirs = (await login(q.email)).body.token;
  const forged = createAccessToken(p, sessionOf(theirs));
  assert.equal((await me(forged)).status, 401, "a session that belongs to someone else");
});

test("a new password ends every session of that person; so does deactivating them", async () => {
  const admin = await createUser(db, { role: "admin" });
  const p = await person();
  const a = (await login(p.email)).body.token;
  const b = (await login(p.email, PASSWORD, "203.0.113.30")).body.token;

  const changed = await call(app, "PUT", `/api/users/${p.id}`, { token: admin.token, body: { password: "a-brand-new-password" } });
  assert.equal(changed.status, 200);
  assert.equal((await me(a)).status, 401);
  assert.equal((await me(b)).status, 401);
  assert.equal(await db.UserSession.count({ where: { userId: p.id, isActive: true } }), 0);
  assert.equal((await login(p.email, "a-brand-new-password", "203.0.113.31")).status, 200);

  const c = (await login(p.email, "a-brand-new-password", "203.0.113.32")).body.token;
  const off = await call(app, "PATCH", `/api/users/${p.id}/toggle-status`, { token: admin.token });
  assert.equal(off.status, 200);
  assert.equal(off.body.isActive, false);
  assert.equal((await me(c)).status, 401);
  assert.equal(await db.UserSession.count({ where: { userId: p.id, isActive: true } }), 0);
});

test("End on one session signs out that computer only; End all signs out every one", async () => {
  const admin = await createUser(db, { role: "admin" });
  const p = await person();
  const first = (await login(p.email)).body.token;
  const second = (await login(p.email, PASSWORD, "203.0.113.40")).body.token;

  const ended = await call(app, "POST", `/api/users/sessions/${sessionOf(first)}/end`, { token: admin.token });
  assert.equal(ended.status, 200);
  assert.equal(ended.body.ended, true);
  assert.equal((await me(first)).status, 401);
  assert.equal((await me(second)).status, 200);

  const all = await call(app, "POST", `/api/users/${p.id}/sessions/end-all`, { token: admin.token });
  assert.equal(all.status, 200);
  assert.equal((await me(second)).status, 401);

  const log = await db.Logs.findAll({ where: { type: "User", entityId: String(p.id) }, order: [["id", "ASC"]] });
  assert.deepEqual(log.map((l) => l.action), ["session_end", "sessions_end_all"]);
  assert.equal(log[0].userId, String(admin.user.id));
});

test("someone with users edit can end a coworker's session but not an admin's", async () => {
  const lead = await createUser(db, { role: "warehouse_l2" });
  await grant(db, lead.user, ["users.view", "users.edit"]);
  const admin = await createUser(db, { role: "admin" });
  const p = await person();
  const theirs = (await login(p.email)).body.token;

  assert.equal((await call(app, "POST", `/api/users/sessions/${sessionOf(theirs)}/end`, { token: lead.token })).status, 200);
  assert.equal((await me(theirs)).status, 401);

  const refused = await call(app, "POST", `/api/users/sessions/${admin.sessionId}/end`, { token: lead.token });
  assert.equal(refused.status, 403);
  assert.equal((await me(admin.token)).status, 200, "the admin is still signed in");
  assert.equal((await call(app, "POST", `/api/users/${admin.user.id}/sessions/end-all`, { token: lead.token })).status, 403);
});
