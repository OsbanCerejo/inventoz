"use strict";

// Checkpoint 2: the owner's Access review (/api/access), against a real test database.
// - only the owner: an admin who isn't the owner, and anyone signed out, is refused (reads and writes);
// - the comparison: today's access (ticks, admin) next to the draft (roles, exceptions), per permission, with the
//   routes behind it; suggested roles are only suggestions (nothing assigned);
// - gains need the owner's approval, losses the owner's "let it go"; an explicit exception counts as the decision;
//   decisions turn outdated when what they were based on changes (another role gives the same permission, today's
//   access changes) and stay valid otherwise;
// - temporary roles and exceptions, "never allow" beating roles, a denied dependency shown as a conflict;
// - drafts change nothing today: the old checks still decide real requests;
// - every change is in the security history, with its reason, and the chain still verifies; the draft counter goes up;
// - roles live in the database: create (copy), change with a version check; the built-in Owner role can't change.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, call } = require("./helpers");
const { createAccess } = require("../../core/access");
const { createSecurityAudit } = require("../../core/security/audit");

let db;
let app;
let access;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  const purchasing = require("../../modules/purchasing");
  const opex = require("../../modules/opex");
  access = createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf });
  app = await startApp((a) => {
    a.use("/api/access", access.router);
    a.use("/products", require("../../routes/Products"));
  });
});
after(async () => {
  if (app) await app.close();
  access.shadow.stop();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  access.store.resetReady();
});

const makeOwner = (user) => db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: user.id } });
const setup = async () => {
  const owner = await createUser(db, { role: "admin", name: "Olivia Owner" });
  await makeOwner(owner.user);
  const admin = await createUser(db, { role: "admin", name: "Adam Admin" });
  const staff = await createUser(db, { role: "listing", name: "Sam Staff" });
  await grant(db, staff.user, ["products.view"]);
  return { owner, admin, staff };
};
const roleId = async (name) => {
  const [[row]] = await db.sequelize.query("SELECT id FROM accessRoles WHERE name = :name", { replacements: { name } });
  return Number(row.id);
};
const rowOf = (detail, key) => detail.rows.find((r) => r.key === key);
const configVersion = async () => Number((await access.store.settings()).configVersion);

test("only the owner can open it or change anything", async () => {
  const { admin, staff } = await setup();
  for (const [method, path, body] of [
    ["GET", "/api/access/overview"],
    ["GET", `/api/access/people/${staff.user.id}`],
    ["POST", `/api/access/people/${staff.user.id}/roles`, { roleId: 2, reason: "try" }],
    ["PUT", "/api/access/shadow", { on: false }],
    ["GET", "/api/access/roles"],
  ]) {
    const asAdmin = await call(app, method, path, { token: admin.token, body });
    assert.equal(asAdmin.status, 403, `${method} ${path} as an admin who isn't the owner`);
    assert.equal(asAdmin.body.code, "owner_only");
    const signedOut = await call(app, method, path, { body });
    assert.equal(signedOut.status, 401);
  }
  const [rows] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessUserRoles");
  assert.equal(Number(rows[0].n), 0, "nothing was saved");
});

test("today next to the draft: losses, a suggestion that assigns nothing, gains after a role is given", async () => {
  const { owner, staff } = await setup();
  const overview = await call(app, "GET", "/api/access/overview", { token: owner.token });
  assert.equal(overview.status, 200, JSON.stringify(overview.body));
  assert.equal(overview.body.draft, true);
  assert.match(overview.body.versions.catalog, /^[0-9a-f]{12}$/);
  const sam = overview.body.people.find((p) => p.id === staff.user.id);
  assert.equal(sam.configured, false);
  assert.equal(sam.complete, false);
  assert.ok(sam.suggestion, "a role is suggested");
  const ownerRow = overview.body.people.find((p) => p.id === owner.user.id);
  assert.equal(ownerRow.owner, true);
  assert.equal(ownerRow.complete, true, "the owner holds everything: nothing to review");

  let detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  assert.deepEqual(detail.assignments, [], "the suggestion assigned nothing");
  const view = rowOf(detail, "products.catalog.view");
  assert.equal(view.today, "yes");
  assert.equal(view.proposed, false);
  assert.equal(view.status, "loss");
  assert.equal(view.needsDecision, true);
  assert.ok(view.routes.some((r) => r.route === "GET /products/list" && r.today && !r.proposed));
  assert.equal(rowOf(detail, "products.catalog.edit").status, "none", "not today, not proposed");

  const before = await configVersion();
  const res = await call(app, "POST", `/api/access/people/${staff.user.id}/roles`, {
    token: owner.token,
    body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await configVersion(), before + 1);
  detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  assert.equal(rowOf(detail, "products.catalog.view").status, "same");
  const edit = rowOf(detail, "products.catalog.edit");
  assert.equal(edit.status, "gain");
  assert.deepEqual(edit.sources.roles, ["Listing Specialist"]);
  assert.equal(edit.needsDecision, true, "a gain needs the owner's approval");
  assert.ok(edit.gained.includes("PUT /products/"));
  // The roles were moved to jobs by the database change of Dec 14, which raised their version.
  const [[listing]] = await db.sequelize.query("SELECT version FROM accessRoles WHERE name = 'Listing Specialist'");
  assert.equal(detail.assignments[0].roleVersion, Number(listing.version));
  assert.equal(detail.person.configured, true);
  assert.equal(detail.person.complete, false);
});

test("approvals: all gains approved makes the review complete; a change behind one makes it outdated", async () => {
  const { owner, staff } = await setup();
  await call(app, "POST", `/api/access/people/${staff.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" } });
  let detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  const gains = detail.rows.filter((r) => r.status === "gain").map((r) => r.key);
  const losses = detail.rows.filter((r) => r.status === "loss").map((r) => r.key);
  assert.ok(gains.length >= 3, `gains: ${gains}`);
  const items = [...gains.map((key) => ({ key, decision: "approve" })), ...losses.map((key) => ({ key, decision: "letGo" }))];
  const wrong = await call(app, "POST", `/api/access/people/${staff.user.id}/decisions`, { token: owner.token, body: { items: [{ key: gains[0], decision: "letGo" }], reason: "mistake" } });
  assert.equal(wrong.status, 409, "a decision that doesn't match the comparison is refused");
  const ok = await call(app, "POST", `/api/access/people/${staff.user.id}/decisions`, { token: owner.token, body: { items, reason: "Agreed with Sam" } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  assert.equal(detail.person.counts.pending, 0);
  assert.equal(detail.person.counts.outdated, 0);
  assert.equal(detail.person.complete, true);
  assert.equal(rowOf(detail, "products.catalog.edit").decision.decision, "approve");
  assert.equal(rowOf(detail, "products.catalog.edit").decision.catalogVersion.length, 12, "versions are kept with the decision");

  // Another role giving the same permission changes what the approval was based on: outdated, needs review again.
  await call(app, "POST", `/api/access/people/${staff.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("Operations Manager"), reason: "Covers the floor" } });
  detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  const create = rowOf(detail, "products.catalog.edit");
  assert.equal(create.status, "gain");
  assert.equal(create.decision.outdated, true);
  assert.equal(create.needsDecision, true);
  assert.ok(detail.person.counts.outdated >= 1);
  assert.equal(detail.person.complete, false);
  // A permission whose basis didn't change keeps its approval.
  const scanner = rowOf(detail, "hba.listings.edit");
  assert.equal(scanner.decision.outdated, false, "Operations Manager doesn't give HBA listing edits: that approval still stands");
});

test("today's access changing makes an approval outdated", async () => {
  const { owner, staff } = await setup();
  await call(app, "POST", `/api/access/people/${staff.user.id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" } });
  let detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  assert.equal(rowOf(detail, "products.catalog.edit").today, "no");
  const approved = await call(app, "POST", `/api/access/people/${staff.user.id}/decisions`, { token: owner.token, body: { items: [{ key: "products.catalog.edit", decision: "approve" }], reason: "Approved" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  // Someone ticks "add product" in today's Users page: the SKU counter route opens today, so the basis changed.
  await grant(db, staff.user, ["products.view", "addProduct.create"]);
  detail = (await call(app, "GET", `/api/access/people/${staff.user.id}`, { token: owner.token })).body;
  const create = rowOf(detail, "products.catalog.edit");
  assert.equal(create.today, "some");
  assert.equal(create.status, "gain");
  assert.equal(create.decision.outdated, true);
});

test("exceptions: temporary also allow, never allow beating a role, a denied dependency shown, and taking one back", async () => {
  const { owner, staff } = await setup();
  const id = staff.user.id;
  await call(app, "POST", `/api/access/people/${id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Lists products" } });
  const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  const allow = await call(app, "POST", `/api/access/people/${id}/exceptions`, {
    token: owner.token,
    body: { key: "inbound.shipments.receive", effect: "allow", reason: "Covering for Ana", expiresAt: later },
  });
  assert.equal(allow.status, 200, JSON.stringify(allow.body));
  const deny = await call(app, "POST", `/api/access/people/${id}/exceptions`, { token: owner.token, body: { key: "products.catalog.view", effect: "deny", reason: "Testing never allow" } });
  assert.equal(deny.status, 200);
  let detail = (await call(app, "GET", `/api/access/people/${id}`, { token: owner.token })).body;
  const inbound = rowOf(detail, "inbound.shipments.receive");
  assert.equal(inbound.status, "gain");
  assert.equal(inbound.decidedByException, true, "an explicit also allow is the approval");
  assert.equal(inbound.needsDecision, false);
  assert.equal(inbound.sources.allow[0].expiresAt.slice(0, 16), later.slice(0, 16), "the end date is kept exactly (UTC)");
  const view = rowOf(detail, "products.catalog.view");
  assert.equal(view.proposed, false, "never allow beats the role");
  assert.equal(view.status, "loss");
  assert.equal(view.needsDecision, false, "the never allow is the decision");
  const edit = rowOf(detail, "products.catalog.edit");
  assert.equal(edit.proposed, false);
  assert.deepEqual(edit.conflicts, [{ key: "products.catalog.edit", kind: "dependencyDenied", needs: ["products.catalog.view"] }]);

  const ended = await call(app, "DELETE", `/api/access/people/${id}/exceptions/${deny.body.id}`, { token: owner.token, body: { reason: "Done testing" } });
  assert.equal(ended.status, 200);
  detail = (await call(app, "GET", `/api/access/people/${id}`, { token: owner.token })).body;
  assert.equal(rowOf(detail, "products.catalog.edit").proposed, true);
  assert.equal(detail.exceptions.find((e) => e.id === deny.body.id).revokedAt !== null, true, "the history keeps the ended exception");

  // Keep a loss: an also allow carried over from the old system shows as carried over.
  await call(app, "DELETE", `/api/access/people/${id}/roles/${detail.assignments[0].id}`, { token: owner.token, body: { reason: "Try carry-over" } });
  await call(app, "POST", `/api/access/people/${id}/exceptions`, { token: owner.token, body: { key: "products.catalog.view", effect: "allow", reason: "carried over from the old system", carriedOver: true } });
  detail = (await call(app, "GET", `/api/access/people/${id}`, { token: owner.token })).body;
  assert.equal(rowOf(detail, "products.catalog.view").status, "carriedOver");
});

test("refusals: reasons, dates, unknown permissions, the owner and the Owner role, duplicates", async () => {
  const { owner, staff } = await setup();
  const id = staff.user.id;
  const post = (path, body) => call(app, "POST", path, { token: owner.token, body });
  assert.equal((await post(`/api/access/people/${id}/roles`, { roleId: await roleId("Packer"), reason: "" })).body.code, "reason_required");
  assert.equal((await post(`/api/access/people/${id}/roles`, { roleId: await roleId("Packer"), reason: "Old date", expiresAt: "2020-01-01" })).body.code, "bad_date");
  assert.equal((await post(`/api/access/people/${id}/roles`, { roleId: await roleId("Owner"), reason: "Not allowed" })).body.code, "role_not_assignable");
  assert.equal((await post(`/api/access/people/${owner.user.id}/roles`, { roleId: await roleId("Packer"), reason: "Not allowed" })).body.code, "owner_holds_everything");
  assert.equal((await post(`/api/access/people/${id}/exceptions`, { key: "products.nothing.view", effect: "allow", reason: "Not allowed" })).body.code, "unknown_permission");
  assert.equal((await post(`/api/access/people/${id}/roles`, { roleId: await roleId("Packer"), reason: "Packs" })).status, 200);
  assert.equal((await post(`/api/access/people/${id}/roles`, { roleId: await roleId("Packer"), reason: "Again" })).body.code, "already_assigned");
});

test("drafts change nothing today: the old checks still decide", async () => {
  const { owner, staff } = await setup();
  const id = staff.user.id;
  await call(app, "POST", `/api/access/people/${id}/exceptions`, { token: owner.token, body: { key: "products.catalog.view", effect: "deny", reason: "Draft only" } });
  await call(app, "POST", `/api/access/people/${id}/roles`, { token: owner.token, body: { roleId: await roleId("Listing Specialist"), reason: "Draft only" } });
  assert.equal((await call(app, "GET", "/products/list", { token: staff.token })).status, 200, "the draft never allow doesn't block today");
  assert.equal((await call(app, "DELETE", "/products/delete/999999", { token: staff.token })).status, 403, "the draft role doesn't open anything today");
});

test("every change is in the security history with its reason, and the chain verifies", async () => {
  const { owner, staff } = await setup();
  const id = staff.user.id;
  await call(app, "POST", `/api/access/people/${id}/roles`, { token: owner.token, body: { roleId: await roleId("Packer"), reason: "Packs on Mondays" } });
  await call(app, "POST", `/api/access/people/${id}/exceptions`, { token: owner.token, body: { key: "inbound.shipments.receive", effect: "allow", reason: "Covering" } });
  const detail = (await call(app, "GET", `/api/access/people/${id}`, { token: owner.token })).body;
  const gains = detail.rows.filter((r) => r.needsDecision && r.status === "gain").map((r) => ({ key: r.key, decision: "approve" }));
  await call(app, "POST", `/api/access/people/${id}/decisions`, { token: owner.token, body: { items: gains, reason: "Approved" } });
  await call(app, "PUT", "/api/access/shadow", { token: owner.token, body: { on: true, reason: "Start the week" } });
  await call(app, "PUT", "/api/access/shadow", { token: owner.token, body: { on: false } });
  const [rows] = await db.sequelize.query("SELECT event, targetType, targetId, actorUserId, reason, details FROM securityAudit WHERE event LIKE 'access.%' ORDER BY seq");
  assert.deepEqual(rows.map((r) => r.event), ["access.role.assigned", "access.exception.added", "access.decision", "access.shadow.on", "access.shadow.off"]);
  assert.ok(rows.slice(0, 3).every((r) => r.targetType === "user" && r.targetId === String(id) && Number(r.actorUserId) === owner.user.id));
  assert.equal(rows[0].reason, "Packs on Mondays");
  assert.equal(JSON.parse(rows[0].details).draft, true);
  const history = (await call(app, "GET", `/api/access/people/${id}`, { token: owner.token })).body.history;
  assert.deepEqual(history.map((h) => h.event), ["access.decision", "access.exception.added", "access.role.assigned"]);
  const verified = await createSecurityAudit({ sequelize: db.sequelize }).verify();
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

test("roles live in the database: copy, change with a version check, the built-in Owner role is fixed", async () => {
  const { owner } = await setup();
  const created = await call(app, "POST", "/api/access/roles", {
    token: owner.token,
    body: { name: "Night Packer", description: "Packs at night", copyFromRoleId: await roleId("Packer"), permissions: ["products.catalog.view"], reason: "Night shift" },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  let roles = (await call(app, "GET", "/api/access/roles", { token: owner.token })).body.roles;
  let night = roles.find((r) => r.name === "Night Packer");
  assert.ok(night.permissions.some((p) => p.key === "packing.scans.record"), "copied from Packer");
  assert.ok(night.permissions.some((p) => p.key === "products.catalog.view"));
  assert.equal(night.version, 1);
  const changed = await call(app, "PUT", `/api/access/roles/${night.id}`, { token: owner.token, body: { version: 1, add: ["checklist.daily.use"], remove: ["products.catalog.view"], reason: "Adjust" } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const stale = await call(app, "PUT", `/api/access/roles/${night.id}`, { token: owner.token, body: { version: 1, add: ["inbound.shipments.receive"], reason: "Old page" } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "changed");
  roles = (await call(app, "GET", "/api/access/roles", { token: owner.token })).body.roles;
  night = roles.find((r) => r.name === "Night Packer");
  assert.equal(night.version, 2);
  assert.ok(!night.permissions.some((p) => p.key === "products.catalog.view"));
  assert.ok(night.permissions.every((p) => p.addedBy === null || p.addedBy === owner.user.id));
  const fixed = await call(app, "PUT", `/api/access/roles/${await roleId("Owner")}`, { token: owner.token, body: { version: 1, add: ["products.catalog.view"], reason: "Not allowed" } });
  assert.equal(fixed.body.code, "role_built_in");
  const unknown = await call(app, "PUT", `/api/access/roles/${night.id}`, { token: owner.token, body: { version: 2, add: ["x.y.z"], reason: "Not allowed" } });
  assert.equal(unknown.body.code, "unknown_permission");
  const catalogView = (await call(app, "GET", "/api/access/catalog", { token: owner.token })).body;
  assert.ok(catalogView.permissions.find((p) => p.key === "products.catalog.view").routes.includes("GET /products/list"));
});

// Checkpoint 3's change (040) refers to these tables, so it is undone first and redone last, as a real rollback would.
const checkpoint3 = require("../../migrations/20261214_security_040_access_enforcement");

test("the database change: down removes the 8 tables, up adds them back with the 13 roles; nothing else changes", async () => {
  const migration = require("../../migrations/20261213_security_030_access_review");
  const qi = db.sequelize.getQueryInterface();
  await checkpoint3.down(qi);
  const NAMES = ["accessexceptions", "accessreviewdecisions", "accessroles", "accessrolepermissions", "accesssettings", "accessshadowevents", "accessshadowhealth", "accessuserroles"];
  const tablesNow = async () =>
    (
      await db.sequelize.query(
        `SELECT LOWER(TABLE_NAME) AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN (:names) ORDER BY t`,
        { replacements: { names: NAMES } }
      )
    )[0].map((r) => r.t);
  const otherTables = async () =>
    (await db.sequelize.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) NOT LIKE 'access%'"))[0][0].n;
  const before = await otherTables();
  await migration.down(qi);
  try {
    assert.deepEqual(await tablesNow(), []);
    assert.equal(await otherTables(), before, "no other table touched");
  } finally {
    await migration.up(qi);
  }
  assert.deepEqual(await tablesNow(), [...NAMES].sort());
  const [roles] = await db.sequelize.query("SELECT name, isSystem, assignable, version FROM accessRoles ORDER BY id");
  assert.equal(roles.length, 13);
  assert.deepEqual(roles[0], { name: "Owner", isSystem: 1, assignable: 0, version: 1 });
  const [[links]] = await db.sequelize.query("SELECT COUNT(*) AS n, SUM(addedBy IS NULL) AS seeded FROM accessRolePermissions");
  assert.ok(Number(links.n) > 50);
  assert.equal(Number(links.seeded), Number(links.n), "seeded links have no adder");
  const [settings] = await db.sequelize.query("SELECT name, value FROM accessSettings ORDER BY name");
  assert.deepEqual(settings.map((s) => [s.name, s.value]), [["configVersion", "1"], ["shadowMode", "off"]]);
  await checkpoint3.up(qi);
});

test("between the deploy and the database change: today's checks work, shadow mode stays quiet, the page says what to do", async () => {
  const migration = require("../../migrations/20261213_security_030_access_review");
  const qi = db.sequelize.getQueryInterface();
  const { owner, staff } = await setup();
  await checkpoint3.down(qi);
  await migration.down(qi);
  access.store.resetReady();
  try {
    await access.shadow.applySetting();
    assert.equal(access.shadow.status().on, false);
    assert.equal(access.shadow.status().tablesReady, false);
    assert.equal((await call(app, "GET", "/products/list", { token: staff.token })).status, 200);
    assert.equal((await call(app, "DELETE", "/products/delete/999999", { token: staff.token })).status, 403);
    const page = await call(app, "GET", "/api/access/overview", { token: owner.token });
    assert.equal(page.status, 503);
    assert.equal(page.body.code, "access_tables_missing");
    assert.equal((await call(app, "GET", "/api/access/overview", { token: staff.token })).status, 403, "still owner only");
  } finally {
    await migration.up(qi);
    await checkpoint3.up(qi);
    access.store.resetReady();
  }
});

test("deleting a person on the Users page works as before, and their draft roles and exceptions go with them", async () => {
  const { owner, admin, staff } = await setup();
  const id = staff.user.id;
  await call(app, "POST", `/api/access/people/${id}/roles`, { token: owner.token, body: { roleId: await roleId("Packer"), reason: "Packs orders" } });
  await call(app, "POST", `/api/access/people/${id}/exceptions`, { token: owner.token, body: { key: "inbound.shipments.receive", effect: "allow", reason: "Covering" } });
  const users = await startApp((a) => a.use("/api/users", require("../../routes/Users")));
  try {
    const res = await call(users, "DELETE", `/api/users/${id}`, { token: admin.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  } finally {
    await users.close();
  }
  const [[left]] = await db.sequelize.query(
    "SELECT (SELECT COUNT(*) FROM Users WHERE id = :id) AS users, (SELECT COUNT(*) FROM accessUserRoles WHERE userId = :id) AS roles, (SELECT COUNT(*) FROM accessExceptions WHERE userId = :id) AS exceptions",
    { replacements: { id } }
  );
  assert.deepEqual({ users: Number(left.users), roles: Number(left.roles), exceptions: Number(left.exceptions) }, { users: 0, roles: 0, exceptions: 0 });
});
