"use strict";

// Checkpoint 3: the Roles page and the Security history page (owner only), over HTTP against the test database.
// - a role change is previewed person by person before it is saved, and reaches its holders at once;
// - a role still held can't be retired; retiring ends grant authority for it; a retired role can't be given;
// - the history page filters by person and kind and checks the chain;
// - the database change goes back and forth cleanly.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { call } = require("./helpers");
const { currentAccess } = require("../../core/access");
const { enforcer } = require("../../core/access/enforce");
const migration = require("../../migrations/20261214_security_040_access_enforcement");

let db;
let app;
let access;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  access = currentAccess();
  app = await startApp((a) => {
    a.use("/api/access", access.router);
    a.use("/api/users", require("../../routes/Users"));
    a.use("/products", require("../../routes/Products"));
  });
});
after(async () => {
  if (app) await app.close();
  access.shadow.stop();
  enforcer().stop();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  access.store.resetReady();
  enforcer().resetReady();
});

const as = (who) => ({ token: who.token });
const setup = async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.user.id } });
  const sam = await createUser(db, { role: "listing", name: "Sam Staff" });
  const admin = await createUser(db, { role: "admin", name: "Adam Admin" });
  return { owner, sam, admin };
};
const makeRole = async (owner, name, permissions) => {
  const res = await call(app, "POST", "/api/access/roles", { ...as(owner), body: { name, permissions, reason: "Test role" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.id;
};
const roleById = async (owner, id) => (await call(app, "GET", "/api/access/roles", as(owner))).body.roles.find((r) => r.id === id);

test("the Roles and history pages are the owner's", async () => {
  const { admin } = await setup();
  for (const [method, path] of [
    ["GET", "/api/access/history"],
    ["GET", "/api/access/history/verify"],
    ["GET", "/api/access/enforcement"],
    ["POST", "/api/access/roles/1/preview"],
    ["POST", "/api/access/roles/1/retire"],
  ]) {
    const res = await call(app, method, path, { ...as(admin), body: method === "POST" ? { reason: "try it" } : undefined });
    assert.equal(res.status, 403, `${method} ${path}`);
  }
});

test("a role change is previewed person by person, then reaches its holders on the next request", async () => {
  const { owner, sam } = await setup();
  const id = await makeRole(owner, "Test Viewer", ["products.catalog.view"]);
  await call(app, "POST", `/api/access/people/${sam.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Lists" } });
  const preview = await call(app, "POST", `/api/access/roles/${id}/preview`, { ...as(owner), body: { add: ["products.catalog.edit"] } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.holders, 1);
  assert.equal(preview.body.people[0].name, "Sam Staff");
  assert.deepEqual(preview.body.people[0].gains.map((g) => g.key), ["products.catalog.edit"]);
  const role = await roleById(owner, id);
  assert.deepEqual(role.permissions.map((p) => p.key), ["products.catalog.view"], "a preview saves nothing");

  const [[before]] = await db.sequelize.query("SELECT accessVersion FROM Users WHERE id = :id", { replacements: { id: sam.user.id } });
  const saved = await call(app, "PUT", `/api/access/roles/${id}`, { ...as(owner), body: { version: role.version, add: ["products.catalog.edit"], reason: "Edits too" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [[after]] = await db.sequelize.query("SELECT accessVersion FROM Users WHERE id = :id", { replacements: { id: sam.user.id } });
  assert.equal(Number(after.accessVersion), Number(before.accessVersion) + 1, "Sam's access is recomputed on the next request");
  const hist = await call(app, "GET", `/api/access/roles/${id}/history`, as(owner));
  assert.ok(hist.body.rows.some((r) => r.event === "access.roleDef.changed" && r.actorName === "Olivia Owner"), JSON.stringify(hist.body));
});

test("retiring: refused while held; ends grant authority for the role; a retired role can't be given; restore", async () => {
  const { owner, sam, admin } = await setup();
  const id = await makeRole(owner, "Test Packer", ["products.catalog.view"]);
  const given = await call(app, "POST", `/api/access/people/${sam.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Packs" } });
  const held = await call(app, "POST", `/api/access/roles/${id}/retire`, { ...as(owner), body: { reason: "Not used" } });
  assert.equal(held.status, 409);
  assert.equal(held.body.code, "role_in_use");
  const ended = await call(app, "DELETE", `/api/access/people/${sam.user.id}/roles/${given.body.id}`, { ...as(owner), body: { reason: "Done" } });
  assert.equal(ended.status, 200, JSON.stringify(ended.body));
  const grant = await call(app, "POST", `/api/access/people/${admin.user.id}/grants`, { ...as(owner), body: { roleId: id, reason: "Hires packers" } });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));

  const retired = await call(app, "POST", `/api/access/roles/${id}/retire`, { ...as(owner), body: { reason: "Not used" } });
  assert.equal(retired.status, 200, JSON.stringify(retired.body));
  assert.ok((await roleById(owner, id)).retiredAt);
  const [[g]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessGrantAuthority WHERE roleId = :id AND openSlot = 1", { replacements: { id } });
  assert.equal(Number(g.n), 0, "grant authority for it ended");
  const again = await call(app, "POST", `/api/access/people/${sam.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Packs" } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "role_retired");
  const builtIn = await call(app, "POST", "/api/access/roles/1/retire", { ...as(owner), body: { reason: "Try it" } });
  assert.equal(builtIn.status, 409);

  assert.equal((await call(app, "POST", `/api/access/roles/${id}/restore`, { ...as(owner), body: { reason: "Needed" } })).status, 200);
  assert.equal((await roleById(owner, id)).retiredAt, null);
});

test("the history page filters by person and kind, pages, and checks the chain", async () => {
  const { owner, sam } = await setup();
  const id = await makeRole(owner, "Test Viewer", ["products.catalog.view"]);
  await call(app, "POST", `/api/access/people/${sam.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Lists" } });
  const all = await call(app, "GET", "/api/access/history", as(owner));
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.ok(all.body.rows.length >= 2);
  const forSam = await call(app, "GET", `/api/access/history?userId=${sam.user.id}`, as(owner));
  assert.ok(forSam.body.rows.length >= 1);
  assert.ok(forSam.body.rows.every((r) => r.actorUserId === sam.user.id || (r.targetType === "user" && Number(r.targetId) === sam.user.id)));
  assert.equal(forSam.body.rows[0].targetName, "Sam Staff");
  const roles = await call(app, "GET", "/api/access/history?event=access.roleDef", as(owner));
  assert.ok(roles.body.rows.length >= 1 && roles.body.rows.every((r) => r.event.startsWith("access.roleDef")));
  const page = await call(app, "GET", "/api/access/history?limit=1", as(owner));
  assert.equal(page.body.rows.length, 1);
  const next = await call(app, "GET", `/api/access/history?limit=1&before=${page.body.next}`, as(owner));
  assert.ok(next.body.rows[0].seq < page.body.rows[0].seq);
  const verify = await call(app, "GET", "/api/access/history/verify", as(owner));
  assert.equal(verify.status, 200);
  assert.equal(verify.body.ok, true, JSON.stringify(verify.body));
});

test("the database change goes back and forth; with it undone the switch stays Off and nothing breaks", async () => {
  const { owner, sam } = await setup();
  const qi = db.sequelize.getQueryInterface();
  await migration.down(qi);
  try {
    access.store.resetReady();
    enforcer().resetReady();
    const view = await call(app, "GET", "/api/access/enforcement", as(owner));
    assert.equal(view.status, 200);
    assert.equal(view.body.ready, false);
    const on = await call(app, "POST", `/api/access/enforcement/people/${sam.user.id}`, { ...as(owner), body: { reason: "Try it" } });
    assert.equal(on.status, 503);
    assert.equal(on.body.code, "access_tables_missing");
    assert.equal((await call(app, "GET", "/api/access/overview", as(owner))).status, 200, "the review page still works");
    // The Users page between the deploy and the database change: as today.
    const ticks = await call(app, "GET", `/api/users/${sam.user.id}/permissions`, as(owner));
    assert.equal(ticks.status, 200, JSON.stringify(ticks.body));
    assert.equal(ticks.body.readOnly, false);
    const saved = await call(app, "PUT", `/api/users/${sam.user.id}/permissions`, { ...as(owner), body: { permissions: [] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await call(app, "GET", "/api/users/access/summary", as(owner))).status, 200);
    assert.equal((await call(app, "PUT", `/api/users/${sam.user.id}`, { ...as(owner), body: { name: "Sam S." } })).status, 200);
    const sw = await call(app, "GET", `/api/users/${sam.user.id}/access`, as(owner));
    assert.equal(sw.status, 200, JSON.stringify(sw.body));
    assert.equal(sw.body.switched, false);
  } finally {
    await migration.up(qi);
    access.store.resetReady();
    enforcer().resetReady();
  }
  const [[setting]] = await db.sequelize.query("SELECT value FROM accessSettings WHERE name = 'enforceMode'");
  assert.equal(setting.value, "off");
});
