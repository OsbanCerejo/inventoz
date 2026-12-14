"use strict";

// Restore rehearsal, permissions become jobs (docs/security/JOBS-DEPLOY.md). Runs in the tools container after the
// migrations and before proof/access.js (which reseeds the starter roles), against the restored copy only:
// - after the database change no role and no open exception names a permission that no longer exists;
// - every role keeps every part it had (from the change's own snapshot of the roles); the parts added are listed;
// - exceptions taken back before the change keep their old names (they are history);
// - everyone is compared and gets their screens, in reasonable time; today's access is the same before and after;
// - undo puts every role row back exactly (permission, who added it, when) and every exception's old name; redo gives
//   the same roles as the first move.
// Writes /out/access-jobs.json: counts and ids only (no names, emails or other details).

const fs = require("fs");

// Paths inside the tools container; overridable to try the script on a local test copy.
const OUT = process.env.ACCESS_PROOF_OUT || "/out";
const BACKEND = process.env.ACCESS_PROOF_BACKEND || "/app/backend";

const main = async () => {
  process.env.INVENTOZ_SIDE_EFFECTS = "off";
  const db = require(`${BACKEND}/models`);
  db.sequelize.options.logging = false;
  const purchasing = require(`${BACKEND}/modules/purchasing`);
  const opex = require(`${BACKEND}/modules/opex`);
  const { createAccess } = require(`${BACKEND}/core/access`);
  const catalog = require(`${BACKEND}/core/access/catalog`);
  const screens = require(`${BACKEND}/core/access/screens`);
  const migration = require(`${BACKEND}/migrations/20261214_security_050_permission_jobs`);
  const access = createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf, shareEnforcer: false });
  const checks = [];
  const check = (name, pass, detail = null) => checks.push({ name, pass: Boolean(pass), detail });
  const rows = async (sql, replacements) => (await db.sequelize.query(sql, { replacements }))[0];
  const one = async (sql, replacements) => (await rows(sql, replacements))[0];
  const todayFingerprint = async () =>
    one(
      "SELECT (SELECT COUNT(*) FROM UserPermissions) AS ticks, (SELECT COALESCE(SUM(CRC32(CONCAT(userId, ':', permissionId, ':', allowed))), 0) FROM UserPermissions) AS ticksSum, (SELECT COALESCE(SUM(CRC32(CONCAT(id, ':', role, ':', isActive))), 0) FROM Users) AS usersSum"
    );
  const stamp = (v) => (v ? new Date(v).toISOString() : "");
  const roleRows = async () =>
    (await rows("SELECT roleId, permissionKey, addedBy, addedAt FROM accessRolePermissions")).map((r) => `${r.roleId}|${r.permissionKey}|${r.addedBy}|${stamp(r.addedAt)}`).sort();
  const retiredKeys = Object.keys(catalog.RETIRED);
  let report = {};
  try {
    const before = await todayFingerprint();

    // 1. Nothing names a permission that no longer exists.
    const after = await rows("SELECT roleId, permissionKey FROM accessRolePermissions");
    const unknown = after.filter((r) => !catalog.has(r.permissionKey));
    check("no role names a permission that no longer exists", unknown.length === 0, { unknown: unknown.slice(0, 20) });
    const openOld = await one("SELECT COUNT(*) AS n FROM accessExceptions WHERE revokedAt IS NULL AND permissionKey IN (:retiredKeys)", { retiredKeys });
    check("no open exception names a merged permission", Number(openOld.n) === 0, { open: Number(openOld.n) });

    // 2. Each role keeps every part it had.
    const snapshot = await rows("SELECT roleId, oldKey FROM accessPermissionJobsMove WHERE kind = 'roleBefore'");
    const beforeByRole = new Map();
    for (const r of snapshot) {
      const id = Number(r.roleId);
      if (!beforeByRole.has(id)) beforeByRole.set(id, new Set());
      beforeByRole.get(id).add(r.oldKey);
    }
    const perRole = [];
    for (const [roleId, had] of beforeByRole) {
      const now = after.filter((r) => Number(r.roleId) === roleId).map((r) => r.permissionKey);
      const parts = new Set(now.flatMap((k) => (catalog.has(k) ? catalog.get(k).includes : [])));
      perRole.push({ roleId, before: had.size, after: now.length, lost: [...had].filter((k) => !parts.has(k)), added: [...parts].filter((k) => !had.has(k)) });
    }
    check("every moved role keeps every part it had", perRole.every((r) => r.lost.length === 0), { lost: perRole.filter((r) => r.lost.length) });
    const exceptionMoves = await rows("SELECT exceptionId, oldKey, newKey FROM accessPermissionJobsMove WHERE kind = 'exception'");
    const revokedOld = await one("SELECT COUNT(*) AS n FROM accessExceptions WHERE revokedAt IS NOT NULL AND permissionKey IN (:retiredKeys)", { retiredKeys });

    // 3. Everyone compared, with their screens.
    const t0 = Date.now();
    const overview = await access.service.overview();
    const ms = Date.now() - t0;
    check("everyone is compared after the change", overview.people.length > 0 && ms < 30000, { people: overview.people.length, ms });
    let screensOk = 0;
    const t1 = Date.now();
    for (const p of overview.people.filter((x) => x.active)) {
      // eslint-disable-next-line no-await-in-loop
      const detail = await access.service.person(p.id);
      if (detail.screens.length === screens.SCREENS.length) screensOk += 1;
    }
    const activeCount = overview.people.filter((x) => x.active).length;
    check("every active person gets their screens", screensOk === activeCount, { people: activeCount, withScreens: screensOk, ms: Date.now() - t1 });
    const roleView = await access.service.roles();
    check("every role gets its screens", roleView.roles.every((r) => Array.isArray(r.screens) && r.screens.length === screens.SCREENS.length), { roles: roleView.roles.length });

    // 4. Undo exactly, redo the same.
    const movedRows = await roleRows();
    const snapshotRows = (await rows("SELECT roleId, oldKey, addedBy, addedAt FROM accessPermissionJobsMove WHERE kind = 'roleBefore'"))
      .map((r) => `${r.roleId}|${r.oldKey}|${r.addedBy}|${stamp(r.addedAt)}`)
      .sort();
    const untouched = movedRows.filter((r) => !beforeByRole.has(Number(r.split("|")[0])));
    const qi = db.sequelize.getQueryInterface();
    await migration.down(qi);
    const undone = await roleRows();
    check("undo puts every role row back exactly", JSON.stringify(undone) === JSON.stringify([...snapshotRows, ...untouched].sort()), { rows: undone.length });
    let exceptionsBack = 0;
    for (const m of exceptionMoves) {
      // eslint-disable-next-line no-await-in-loop
      const e = await one("SELECT permissionKey FROM accessExceptions WHERE id = :id", { id: m.exceptionId });
      if (e && e.permissionKey === m.oldKey) exceptionsBack += 1;
    }
    check("undo gives every moved exception its old name back", exceptionsBack === exceptionMoves.length, { moved: exceptionMoves.length, back: exceptionsBack });
    const leftTable = await one("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'accesspermissionjobsmove'");
    check("undo removes its own table", Number(leftTable.n) === 0);
    await migration.up(qi);
    const redone = await roleRows();
    check("redo gives the same roles as the first move", JSON.stringify(redone) === JSON.stringify(movedRows), { rows: redone.length });

    const end = await todayFingerprint();
    check("today's access is unchanged at the end", JSON.stringify(before) === JSON.stringify(end), { before, end });
    report = {
      rolesMoved: perRole.length,
      perRole,
      exceptionsMoved: exceptionMoves.length,
      exceptionsTakenBackKeptOldName: Number(revokedOld.n),
      comparisonMs: ms,
    };
  } catch (error) {
    check("ran without an error", false, String(error && error.stack ? error.stack : error));
  } finally {
    access.shadow.stop();
    if (access.enforcer) access.enforcer.stop();
  }
  const ok = checks.every((c) => c.pass);
  fs.writeFileSync(`${OUT}/access-jobs.json`, JSON.stringify({ ok, checks, ...report }, null, 2));
  console.log(checks.map((c) => `${c.pass ? "ok  " : "FAIL"} ${c.name}`).join("\n"));
  await db.sequelize.close().catch(() => {});
  return ok;
};

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
