"use strict";

// Checkpoint 3 on the Users page (docs/security/CHECKPOINT3-PLAN.md section 2, questions 2 and 3), over HTTP against
// the test database:
// - only the owner makes someone an Administrator (Users page and the older POST /auth/users);
// - the ticks of a person switched over, or of everyone once the switch is on Everyone, are read-only;
// - someone switched over gives roles only from their grant authority, and acts only on people whose whole access is
//   within it (the containment rule); every refusal leaves the database as it was;
// - the owner gives and ends grant authority; roles that manage access or are owner-controlled can't be in it.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, call } = require("./helpers");
const { currentAccess } = require("../../core/access");
const { enforcer } = require("../../core/access/enforce");

let db;
let app;
let access;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  access = currentAccess();
  app = await startApp((a) => {
    a.use("/auth", require("../../routes/auth"));
    a.use("/api/users", require("../../routes/Users"));
    a.use("/api/access", access.router);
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
const roleId = async (name) => {
  const [[row]] = await db.sequelize.query("SELECT id FROM accessRoles WHERE name = :name", { replacements: { name } });
  return Number(row.id);
};
const makeRole = async (owner, name, permissions) => {
  const res = await call(app, "POST", "/api/access/roles", { ...as(owner), body: { name, permissions, reason: "Test role" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.id;
};
const give = async (owner, person, id) => {
  const res = await call(app, "POST", `/api/access/people/${person.user.id}/roles`, { ...as(owner), body: { roleId: id, reason: "Their job" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
/** Decides every gain and loss on the person's review, then switches them over. */
const reviewAndSwitch = async (owner, person) => {
  const detail = (await call(app, "GET", `/api/access/people/${person.user.id}`, as(owner))).body;
  const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
  if (items.length) {
    const decided = await call(app, "POST", `/api/access/people/${person.user.id}/decisions`, { ...as(owner), body: { items, reason: "Agreed" } });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
  }
  const res = await call(app, "POST", `/api/access/enforcement/people/${person.user.id}`, { ...as(owner), body: { reason: "New rules" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};
const rolesOf = async (userId) => {
  const [rows] = await db.sequelize.query(
    "SELECT r.name FROM accessUserRoles a JOIN accessRoles r ON r.id = a.roleId WHERE a.userId = :userId AND a.removedAt IS NULL ORDER BY r.name",
    { replacements: { userId } }
  );
  return rows.map((r) => r.name);
};

/**
 * The owner; Maria, a manager switched over with a role that lets her manage people and grant authority for Packer;
 * Pat, a packer (Packer only, switched over); Lee, who holds Warehouse Lead (outside Maria's authority).
 */
const setup = async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.user.id } });
  const maria = await createUser(db, { role: "warehouse_l2", name: "Maria Manager" });
  const pat = await createUser(db, { role: "packing", name: "Pat Packer" });
  const lee = await createUser(db, { role: "warehouse_l1", name: "Lee Lead" });
  const managerRole = await makeRole(owner, "Test People Manager", ["access.users.view", "access.users.manage", "products.catalog.view"]);
  await give(owner, maria, managerRole);
  await reviewAndSwitch(owner, maria);
  await give(owner, pat, await roleId("Packer"));
  await reviewAndSwitch(owner, pat);
  await give(owner, lee, await roleId("Warehouse Lead"));
  await reviewAndSwitch(owner, lee);
  const added = await call(app, "POST", `/api/access/people/${maria.user.id}/grants`, {
    ...as(owner),
    body: { roleId: await roleId("Packer"), reason: "Maria hires packers" },
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return { owner, maria, pat, lee };
};

test("only the owner makes someone an Administrator, on the Users page and the older create route", async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.user.id } });
  const admin = await createUser(db, { role: "admin", name: "Adam Admin" });
  const clerk = await createUser(db, { role: "listing", name: "Clerk" });
  const body = { username: "newadmin", email: "newadmin@example.test", password: "pw-123456", role: "admin" };
  const created = await call(app, "POST", "/api/users", { ...as(admin), body });
  assert.equal(created.status, 403, JSON.stringify(created.body));
  assert.match(created.body.error, /Only the owner can make someone an Administrator/);
  const legacy = await call(app, "POST", "/auth/users", { ...as(admin), body: { ...body, username: "x2", email: "x2@example.test" } });
  assert.equal(legacy.status, 403, JSON.stringify(legacy.body));
  const promoted = await call(app, "PUT", `/api/users/${clerk.user.id}`, { ...as(admin), body: { role: "admin" } });
  assert.equal(promoted.status, 403);
  assert.equal(await db.User.count({ where: { role: "admin" } }), 2, "nothing was saved");
  // Other changes by an Administrator who isn't the owner work as before.
  assert.equal((await call(app, "PUT", `/api/users/${clerk.user.id}`, { ...as(admin), body: { name: "Clerk Two" } })).status, 200);

  assert.equal((await call(app, "POST", "/api/users", { ...as(owner), body })).status, 201);
  assert.equal((await call(app, "PUT", `/api/users/${clerk.user.id}`, { ...as(owner), body: { role: "admin" } })).status, 200);
  assert.equal(await db.User.count({ where: { role: "admin" } }), 4);
});

test("the ticks of someone switched over are read-only; people switched over don't give ticks", async () => {
  const { owner, maria, pat } = await setup();
  const view = await call(app, "GET", `/api/users/${pat.user.id}/permissions`, as(owner));
  assert.equal(view.status, 200);
  assert.equal(view.body.readOnly, true);
  assert.equal(view.body.switched, true);
  const changed = await call(app, "PUT", `/api/users/${pat.user.id}/permissions`, { ...as(owner), body: { permissions: ["products.view"] } });
  assert.equal(changed.status, 409, JSON.stringify(changed.body));
  assert.equal(changed.body.code, "ticks_read_only");

  const newbie = await createUser(db, { role: "packing", name: "Nina New" });
  const open = await call(app, "GET", `/api/users/${newbie.user.id}/permissions`, as(owner));
  assert.equal(open.body.readOnly, false, "not switched: today's tick editor works");
  const byMaria = await call(app, "PUT", `/api/users/${newbie.user.id}/permissions`, { ...as(maria), body: { permissions: ["products.view"] } });
  assert.equal(byMaria.status, 403, JSON.stringify(byMaria.body));
  assert.match(byMaria.body.error, /roles now/);
  const [rows] = await db.sequelize.query("SELECT COUNT(*) AS n FROM UserPermissions WHERE userId = :id", { replacements: { id: newbie.user.id } });
  assert.equal(Number(rows[0].n), 0, "nothing was saved");
});

test("grant authority: Maria gives and takes back only the roles in it, to people within it", async () => {
  const { owner, maria, pat, lee } = await setup();
  const nina = await createUser(db, { role: "packing", name: "Nina New" });
  const packer = await roleId("Packer");

  const mine = await call(app, "GET", `/api/users/${nina.user.id}/access`, as(maria));
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.deepEqual(mine.body.givable.map((r) => r.name), ["Packer"]);
  assert.equal(mine.body.youMayManage.ok, true);

  const preview = await call(app, "POST", `/api/users/${nina.user.id}/access/preview`, { ...as(maria), body: { addRole: { roleId: packer } } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(preview.body.gains.length > 0, "the preview lists what Nina would gain");
  assert.deepEqual(await rolesOf(nina.user.id), [], "a preview saves nothing");

  const given = await call(app, "POST", `/api/users/${nina.user.id}/access/roles`, { ...as(maria), body: { roleId: packer, reason: "New packer" } });
  assert.equal(given.status, 200, JSON.stringify(given.body));
  assert.deepEqual(await rolesOf(nina.user.id), ["Packer"]);
  const [[hist]] = await db.sequelize.query("SELECT actorUserId, event FROM securityAudit WHERE event = 'access.role.assigned' ORDER BY seq DESC LIMIT 1");
  assert.equal(Number(hist.actorUserId), maria.user.id);

  const lead = await call(app, "POST", `/api/users/${nina.user.id}/access/roles`, {
    ...as(maria),
    body: { roleId: await roleId("Warehouse Lead"), reason: "Promote" },
  });
  assert.equal(lead.status, 403);
  assert.equal(lead.body.code, "outside_your_authority");
  const toLee = await call(app, "POST", `/api/users/${lee.user.id}/access/roles`, { ...as(maria), body: { roleId: packer, reason: "Also packs" } });
  assert.equal(toLee.status, 403, "Lee holds Warehouse Lead, outside Maria's authority");
  assert.equal(toLee.body.rule, "roles");
  assert.deepEqual(await rolesOf(lee.user.id), ["Warehouse Lead"]);
  const self = await call(app, "POST", `/api/users/${maria.user.id}/access/roles`, { ...as(maria), body: { roleId: packer, reason: "Me too" } });
  assert.equal(self.status, 403);
  assert.equal(self.body.rule, "self");

  const assignment = (await call(app, "GET", `/api/users/${pat.user.id}/access`, as(maria))).body.roles[0];
  const ended = await call(app, "POST", `/api/users/${pat.user.id}/access/roles/${assignment.id}/end`, { ...as(maria), body: { reason: "Left" } });
  assert.equal(ended.status, 200, JSON.stringify(ended.body));
  assert.deepEqual(await rolesOf(pat.user.id), []);

  // The owner ends Maria's grant authority: she gives nothing any more.
  const grantRow = (await call(app, "GET", `/api/access/people/${maria.user.id}`, as(owner))).body.grants[0];
  const revoked = await call(app, "POST", `/api/access/people/${maria.user.id}/grants/${grantRow.id}/end`, { ...as(owner), body: { reason: "Changed jobs" } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const after = await call(app, "POST", `/api/users/${pat.user.id}/access/roles`, { ...as(maria), body: { roleId: packer, reason: "Back" } });
  assert.equal(after.status, 403);
});

test("containment on today's actions: Maria edits, turns off and deletes only people within her authority", async () => {
  const { maria, pat, lee } = await setup();
  const name = await call(app, "PUT", `/api/users/${pat.user.id}`, { ...as(maria), body: { name: "Pat P." } });
  assert.equal(name.status, 200, JSON.stringify(name.body));
  const leeName = await call(app, "PUT", `/api/users/${lee.user.id}`, { ...as(maria), body: { name: "Lee L.", password: "new-pass-99999" } });
  assert.equal(leeName.status, 403, JSON.stringify(leeName.body));
  assert.equal(leeName.body.code, "outside_your_authority");
  const leeRow = await db.User.findByPk(lee.user.id);
  assert.equal(leeRow.name, "Lee Lead", "nothing was saved");
  assert.equal(Number(leeRow.tokenVersion || 0), 0, "Lee's sessions were not ended");

  assert.equal((await call(app, "PATCH", `/api/users/${lee.user.id}/toggle-status`, as(maria))).status, 403);
  assert.equal((await db.User.findByPk(lee.user.id)).isActive, true);
  assert.equal((await call(app, "POST", `/api/users/${lee.user.id}/sessions/end-all`, as(maria))).status, 403);
  assert.equal((await call(app, "DELETE", `/api/users/${lee.user.id}`, as(maria))).status, 403);
  assert.ok(await db.User.findByPk(lee.user.id));

  const [[v0]] = await db.sequelize.query("SELECT accessVersion AS v FROM Users WHERE id = :id", { replacements: { id: pat.user.id } });
  const off = await call(app, "PATCH", `/api/users/${pat.user.id}/toggle-status`, as(maria));
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await db.User.findByPk(pat.user.id)).isActive, false);
  const [[v1]] = await db.sequelize.query("SELECT accessVersion AS v FROM Users WHERE id = :id", { replacements: { id: pat.user.id } });
  assert.equal(Number(v1.v), Number(v0.v) + 1, "turning Pat off raises Pat's access number");
  assert.equal((await call(app, "GET", "/products/list", as(pat))).status, 401, "Pat's sessions ended");

  // Someone not switched with today's ticks stays outside until switched over.
  const ticked = await createUser(db, { role: "listing", name: "Tia Ticks" });
  await grant(db, ticked.user, ["products.view"]);
  const tia = await call(app, "PUT", `/api/users/${ticked.user.id}`, { ...as(maria), body: { name: "Tia T." } });
  assert.equal(tia.status, 403);
  assert.match(tia.body.error, /permission ticks/);
});

test("grant authority can't hold roles that manage access, and the owner can't be given it", async () => {
  const { owner, maria } = await setup();
  const powerful = await makeRole(owner, "Test Access Role", ["access.users.view", "products.catalog.view"]);
  const refused = await call(app, "POST", `/api/access/people/${maria.user.id}/grants`, { ...as(owner), body: { roleId: powerful, reason: "Try" } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "role_too_powerful");
  // A role in someone's grant authority can't later be given access-managing permissions.
  const roles = (await call(app, "GET", "/api/access/roles", as(owner))).body.roles;
  const packer = roles.find((r) => r.name === "Packer");
  const grown = await call(app, "PUT", `/api/access/roles/${packer.id}`, {
    ...as(owner),
    body: { version: packer.version, add: ["access.users.manage"], reason: "Try" },
  });
  assert.equal(grown.status, 409, JSON.stringify(grown.body));
  assert.equal(grown.body.code, "role_in_grant_authority");
  const toOwner = await call(app, "POST", `/api/access/people/${owner.user.id}/grants`, { ...as(owner), body: { roleId: packer.id, reason: "Give it to me" } });
  assert.equal(toOwner.status, 409, JSON.stringify(toOwner.body));
  assert.equal(toOwner.body.code, "owner_holds_everything");
});

test("the Users page list shows roles, exceptions and who is switched", async () => {
  const { owner, maria, pat } = await setup();
  const list = await call(app, "GET", "/api/users/access/summary", as(maria));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.enforceMode, "some");
  const row = list.body.people.find((p) => p.id === pat.user.id);
  assert.deepEqual(row.roles.map((r) => r.name), ["Packer"]);
  assert.equal(row.switched, true);
  assert.equal(list.body.people.find((p) => p.id === owner.user.id).owner, true);
});
