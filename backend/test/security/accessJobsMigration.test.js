"use strict";

// Permissions become jobs (docs/permissions/SCREENS-AND-PERMISSIONS.md, step 2): the database change that moves roles
// and open exceptions from the first list's permissions to the jobs, and puts them back exactly.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createUser } = require("../support/fixtures");
const catalog = require("../../core/access/catalog");
const migration = require("../../migrations/20261214_security_050_permission_jobs");
const { STARTER_ROLES } = require("../../migrations/20261213_security_030_access_review");

let db;

before(async () => {
  await prepareDatabase();
  db = loadModels();
});
after(async () => {
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const rows = async (sql, replacements = {}) => (await db.sequelize.query(sql, { replacements }))[0];
const roleKeys = async (name) =>
  (await rows("SELECT rp.permissionKey AS k FROM accessRolePermissions rp JOIN accessRoles r ON r.id = rp.roleId WHERE r.name = :name", { name })).map((r) => r.k).sort();
const setting = async (name) => Number((await rows("SELECT value FROM accessSettings WHERE name = :name", { name }))[0].value);
const roleVersion = async (name) => Number((await rows("SELECT version FROM accessRoles WHERE name = :name", { name }))[0].version);

test("the starter roles are jobs after the change, with only See brands added to three of them", async () => {
  for (const role of STARTER_ROLES) {
    // eslint-disable-next-line no-await-in-loop
    const keys = await roleKeys(role.name);
    const expected = [...new Set(role.permissions.map((k) => migration.MOVE[k] || k))].sort();
    assert.deepEqual(keys, expected, role.name);
    assert.deepEqual(keys.filter((k) => !catalog.has(k)), [], `${role.name}: only real permissions`);
  }
  assert.deepEqual(await roleKeys("Packer"), ["checklist.daily.use", "fulfillment.shipments.close", "fulfillment.shipments.scan", "packing.scans.record"]);
  assert.deepEqual(await roleKeys("Reports Viewer"), ["reports.packing.view", "reports.sorting.view"]);
  // What each role can do, part by part: nothing lost; the only additions are See brands for three roles.
  for (const role of STARTER_ROLES) {
    const before = new Set(role.permissions);
    const parts = new Set((await roleKeys(role.name)).flatMap((k) => catalog.get(k).includes)); // eslint-disable-line no-await-in-loop
    const lost = [...before].filter((k) => !parts.has(k));
    assert.deepEqual(lost, [], `${role.name} loses nothing`);
    const added = [...parts].filter((k) => !before.has(k));
    const brandsOnly = ["Purchasing Manager", "Customer Service", "Live Show Host"].includes(role.name);
    assert.deepEqual(added, brandsOnly ? ["products.brands.view"] : [], `${role.name} gains ${added.join(", ") || "nothing"}`);
  }
});

test("down puts roles and open exceptions back exactly; up moves them again, recording each move", async () => {
  const qi = db.sequelize.getQueryInterface();
  const owner = await createUser(db, { role: "admin", name: "Olive Owner" });
  const ana = await createUser(db, { role: "listing", name: "Ana" });
  try {
    await migration.down(qi);
    assert.deepEqual(await roleKeys("Packer"), [...new Set(STARTER_ROLES.find((r) => r.name === "Packer").permissions)].sort(), "the Packer role as it was seeded");
    // As it may be in production before the change: a role edit, exceptions with old names, one taken back.
    const [[{ id: packerId }]] = await db.sequelize.query("SELECT id FROM accessRoles WHERE name = 'Packer'");
    await db.sequelize.query("INSERT INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt) VALUES (:packerId, 'products.brands.view', :by, '2026-12-14 10:00:00.000')", {
      replacements: { packerId, by: owner.user.id },
    });
    const ex = async (key, effect, revoked = false) => {
      const [id] = await db.sequelize.query(
        `INSERT INTO accessExceptions (userId, permissionKey, effect, reason, carriedOver, createdBy, createdAt, revokedAt)
         VALUES (:userId, :key, :effect, 'test', 0, :by, '2026-12-14 10:00:00.000', :revokedAt)`,
        { replacements: { userId: ana.user.id, key, effect, by: owner.user.id, revokedAt: revoked ? "2026-12-14 11:00:00.000" : null } }
      );
      return id;
    };
    const allow = await ex("tiktok.shows.view", "allow");
    const deny = await ex("whatnot.shipments.scan", "deny");
    const gone = await ex("inbound.shipments.edit", "allow", true);
    const kept = await ex("purchasing.vendors.view", "allow");
    const packerBefore = await roleKeys("Packer");
    const versionBefore = await roleVersion("Packer");
    const configBefore = await setting("configVersion");

    await migration.up(qi);
    assert.deepEqual(await roleKeys("Packer"), ["checklist.daily.use", "fulfillment.shipments.close", "fulfillment.shipments.scan", "packing.scans.record", "products.catalog.view"]);
    assert.equal(await roleVersion("Packer"), versionBefore + 1, "a moved role's version goes up (open pages reload)");
    assert.equal(await setting("configVersion"), configBefore + 1, "the configuration counter goes up (access is recomputed)");
    const keyOf = async (id) => (await rows("SELECT permissionKey AS k FROM accessExceptions WHERE id = :id", { id }))[0].k;
    assert.equal(await keyOf(allow), "shows.live.run");
    assert.equal(await keyOf(deny), "fulfillment.shipments.scan", "a deny on a part denies the whole job");
    assert.equal(await keyOf(gone), "inbound.shipments.edit", "exceptions taken back stay as they were (history)");
    assert.equal(await keyOf(kept), "purchasing.vendors.view");
    const moves = await rows("SELECT kind, oldKey, newKey FROM accessPermissionJobsMove WHERE kind = 'exception' ORDER BY id");
    assert.deepEqual(moves.map((m) => `${m.oldKey}>${m.newKey}`), ["tiktok.shows.view>shows.live.run", "whatnot.shipments.scan>fulfillment.shipments.scan"]);
    const brands = (await rows("SELECT addedBy FROM accessRolePermissions WHERE roleId = :packerId AND permissionKey = 'products.catalog.view'", { packerId }))[0];
    assert.equal(Number(brands.addedBy), owner.user.id, "the job keeps who added its part");

    await migration.down(qi);
    assert.deepEqual(await roleKeys("Packer"), packerBefore, "down: the role exactly as before");
    assert.equal(await keyOf(allow), "tiktok.shows.view");
    assert.equal(await keyOf(deny), "whatnot.shipments.scan");
    const [[table]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'accesspermissionjobsmove'");
    assert.equal(Number(table.n), 0, "down removes its own table");
  } finally {
    const [[table]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'accesspermissionjobsmove'");
    if (Number(table.n) === 0) await migration.up(qi);
  }
});

test("undo and redo keep who added each permission and when, to the millisecond", async () => {
  const qi = db.sequelize.getQueryInterface();
  // Read as text inside MySQL, so no time zone conversion can hide a shift.
  const exact = async () =>
    (await rows("SELECT CONCAT(roleId, '|', permissionKey, '|', IFNULL(addedBy, ''), '|', DATE_FORMAT(addedAt, '%Y-%m-%d %H:%i:%s.%f')) AS r FROM accessRolePermissions")).map((x) => x.r).sort();
  const moved = await exact();
  await migration.down(qi);
  const undone = await exact();
  await migration.up(qi);
  assert.deepEqual(await exact(), moved, "redo: the same rows, the same times");
  await migration.down(qi);
  assert.deepEqual(await exact(), undone, "undo again: the same rows, the same times");
  await migration.up(qi);
});
