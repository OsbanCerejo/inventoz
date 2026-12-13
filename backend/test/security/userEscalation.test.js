"use strict";

// Phase 0 security: nobody raises their own access, or takes over an admin, through the Users page (routes/Users.js
// and the old POST /auth/users), over HTTP against the test database. Each test checks what actually happened in the
// database, not only the status code.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, keysOf, call } = require("./helpers");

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

let admin;
let manager; // not an admin, but allowed to manage users
let clerk;
beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin", name: "Admin" });
  manager = await createUser(db, { role: "warehouse_l2", name: "Manager" });
  await grant(db, manager.user, ["users.view", "users.create", "users.edit", "users.delete", "products.view", "inbound.view"]);
  clerk = await createUser(db, { role: "listing", name: "Clerk" });
});

const roleOf = async (id) => (await db.User.findByPk(id)).role;
const permissionIds = async (keys) => (await db.Permission.findAll({ where: { key: keys } })).map((p) => ({ permissionId: p.id, allowed: true }));

test("someone who isn't an admin can't make anyone an admin, themselves included", async () => {
  const self = await call(app, "PUT", `/api/users/${manager.user.id}`, { token: manager.token, body: { role: "admin" } });
  assert.equal(self.status, 403);
  assert.equal(await roleOf(manager.user.id), "warehouse_l2");

  const other = await call(app, "PUT", `/api/users/${clerk.user.id}`, { token: manager.token, body: { role: "admin" } });
  assert.equal(other.status, 403);
  assert.equal(await roleOf(clerk.user.id), "listing");

  const created = await call(app, "POST", "/api/users", {
    token: manager.token,
    body: { username: "sneaky", email: "sneaky@example.test", password: "pw-123456", role: "admin" },
  });
  assert.equal(created.status, 403);
  assert.equal(await db.User.count({ where: { username: "sneaky" } }), 0);

  // The old create route is admins-only, and only the six real roles.
  const legacy = await call(app, "POST", "/auth/users", { token: manager.token, body: { username: "x2", email: "x2@example.test", password: "pw-123456", role: "admin" } });
  assert.equal(legacy.status, 403);
  const badRole = await call(app, "POST", "/auth/users", { token: admin.token, body: { username: "x3", email: "x3@example.test", password: "pw-123456", role: "superuser" } });
  assert.equal(badRole.status, 400);
});

test("someone who isn't an admin can't change, reset, deactivate, delete or end the sessions of an admin", async () => {
  const before = await db.User.findByPk(admin.user.id);
  const attempts = [
    ["PUT", `/api/users/${admin.user.id}`, { password: "taken-over-123" }],
    ["PUT", `/api/users/${admin.user.id}`, { email: "attacker@example.test" }],
    ["PUT", `/api/users/${admin.user.id}`, { role: "listing" }],
    ["PUT", `/api/users/${admin.user.id}`, { isActive: false }],
    ["PATCH", `/api/users/${admin.user.id}/toggle-status`, undefined],
    ["DELETE", `/api/users/${admin.user.id}`, undefined],
    ["POST", `/api/users/${admin.user.id}/sessions/end-all`, undefined],
  ];
  for (const [method, path, body] of attempts) {
    // eslint-disable-next-line no-await-in-loop
    const res = await call(app, method, path, { token: manager.token, body });
    assert.equal(res.status, 403, `${method} ${path} ${JSON.stringify(body)}`);
  }
  const afterRow = await db.User.findByPk(admin.user.id);
  assert.equal(afterRow.password, before.password, "password unchanged");
  assert.equal(afterRow.email, before.email);
  assert.equal(afterRow.role, "admin");
  assert.equal(afterRow.isActive, true);
  assert.equal(await db.UserSession.count({ where: { userId: admin.user.id, isActive: true } }), 1, "the admin is still signed in");
});

test("nobody changes their own permissions, role or status", async () => {
  const ids = await permissionIds(["users.view", "users.create", "users.edit", "users.delete", "products.view", "inbound.view", "invoiceTracker.edit"]);
  const self = await call(app, "PUT", `/api/users/${manager.user.id}/permissions`, { token: manager.token, body: { permissions: ids } });
  assert.equal(self.status, 403);
  assert.ok(!(await keysOf(db, manager.user.id)).includes("invoiceTracker.edit"));

  const adminSelf = await call(app, "PUT", `/api/users/${admin.user.id}`, { token: admin.token, body: { role: "listing" } });
  assert.equal(adminSelf.status, 403, "an admin can't demote themselves either");
  assert.equal((await call(app, "PATCH", `/api/users/${manager.user.id}/toggle-status`, { token: manager.token })).status, 400);
});

test("someone who isn't an admin can give only the permissions they have", async () => {
  const notMine = await call(app, "PUT", `/api/users/${clerk.user.id}/permissions`, {
    token: manager.token,
    body: { permissions: await permissionIds(["products.view", "invoiceTracker.edit", "payments.record"]) },
  });
  assert.equal(notMine.status, 403);
  assert.deepEqual(notMine.body.permissions, ["invoiceTracker.edit", "payments.record"]);
  assert.deepEqual(await keysOf(db, clerk.user.id), [], "nothing was saved");

  const mine = await call(app, "PUT", `/api/users/${clerk.user.id}/permissions`, {
    token: manager.token,
    body: { permissions: await permissionIds(["products.view", "inbound.view"]) },
  });
  assert.equal(mine.status, 200);
  assert.deepEqual(await keysOf(db, clerk.user.id), ["inbound.view", "products.view"]);

  // Keeping a permission the clerk already had, which the manager doesn't hold, is not "giving" it.
  await grant(db, clerk.user, ["products.view", "sales.view"]);
  const keep = await call(app, "PUT", `/api/users/${clerk.user.id}/permissions`, {
    token: manager.token,
    body: { permissions: await permissionIds(["products.view", "sales.view", "inbound.view"]) },
  });
  assert.equal(keep.status, 200);
  assert.deepEqual(await keysOf(db, clerk.user.id), ["inbound.view", "products.view", "sales.view"]);

  // An admin can give anything.
  const byAdmin = await call(app, "PUT", `/api/users/${clerk.user.id}/permissions`, {
    token: admin.token,
    body: { permissions: await permissionIds(["payments.record"]) },
  });
  assert.equal(byAdmin.status, 200);
  assert.deepEqual(await keysOf(db, clerk.user.id), ["payments.record"]);

  const log = await db.Logs.findOne({ where: { type: "User Permission", entityId: String(clerk.user.id) }, order: [["id", "DESC"]] });
  const meta = typeof log.metaData === "string" ? JSON.parse(log.metaData) : log.metaData;
  assert.deepEqual(meta.added, ["payments.record"]);
  assert.deepEqual(meta.removed, ["inbound.view", "products.view", "sales.view"]);
});

test("an admin can demote another admin; the one left can't demote or deactivate themselves", async () => {
  const second = await createUser(db, { role: "admin", name: "Second admin" });
  assert.equal((await call(app, "PUT", `/api/users/${admin.user.id}`, { token: second.token, body: { role: "accounts" } })).status, 200);
  assert.equal(await roleOf(admin.user.id), "accounts");
  assert.equal(await db.User.count({ where: { role: "admin", isActive: true } }), 1);
  assert.equal((await call(app, "PUT", `/api/users/${second.user.id}`, { token: second.token, body: { role: "listing" } })).status, 403);
  assert.equal((await call(app, "PUT", `/api/users/${second.user.id}`, { token: second.token, body: { isActive: false } })).status, 400);
  assert.equal((await call(app, "DELETE", `/api/users/${second.user.id}`, { token: second.token })).status, 400);
  assert.equal(await roleOf(second.user.id), "admin");
});

test("every user change is written to Logs, never the password", async () => {
  const created = await call(app, "POST", "/api/users", {
    token: manager.token,
    body: { username: "newpacker", email: "newpacker@example.test", password: "pw-123456", role: "packing" },
  });
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.equal((await call(app, "PUT", `/api/users/${id}`, { token: manager.token, body: { name: "New Packer", password: "secret-777777" } })).status, 200);
  assert.equal((await call(app, "PATCH", `/api/users/${id}/toggle-status`, { token: manager.token })).status, 200);
  assert.equal((await call(app, "DELETE", `/api/users/${id}`, { token: manager.token })).status, 200);

  const logs = await db.Logs.findAll({ where: { type: "User", entityId: String(id) }, order: [["id", "ASC"]] });
  assert.deepEqual(logs.map((l) => l.action), ["create", "update", "status", "delete"]);
  logs.forEach((l) => assert.equal(l.userId, String(manager.user.id)));
  const text = JSON.stringify(logs.map((l) => l.metaData));
  assert.ok(!text.includes("secret-777777") && !text.includes("pw-123456"), "no password in the log");
  const update = typeof logs[1].metaData === "string" ? JSON.parse(logs[1].metaData) : logs[1].metaData;
  assert.equal(update.passwordChanged, true);
  assert.deepEqual(update.changed.name, { from: null, to: "New Packer" });
});
