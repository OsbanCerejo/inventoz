"use strict";

// Restore rehearsal, permissions redesign checkpoint 2 (docs/security/CHECKPOINT2-DEPLOY.md). Runs in the tools
// container after the migrations, against the restored copy only:
// - the 8 access tables exist, with the 13 starter roles, shadow mode off and the draft counter started (1 after the
//   change; the move to jobs and its own rehearsal step raise it by one each time they move roles);
// - every real person is compared (today's access next to an empty draft), with a suggestion, in reasonable time;
// - one person's full comparison works; a draft role and exception can be saved for a real person;
// - today's access (UserPermissions, roles) is the same before and after;
// - the database change undoes and redoes cleanly with real people and draft rows present.
// Writes /out/access-review.json: counts and per-person numbers by id only (no names, emails or other details).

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
  const migration = require(`${BACKEND}/migrations/20261213_security_030_access_review`);
  // Checkpoint 3's change builds on these tables (a foreign key to accessRoles): undone first, redone last.
  const checkpoint3 = require(`${BACKEND}/migrations/20261214_security_040_access_enforcement`);
  // The move to jobs (Dec 14) changes the roles' rows and has its own table: undone before, redone after.
  const jobs = require(`${BACKEND}/migrations/20261214_security_050_permission_jobs`);
  const catalog = require(`${BACKEND}/core/access/catalog`);
  const access = createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf });
  const checks = [];
  const check = (name, pass, detail = null) => checks.push({ name, pass: Boolean(pass), detail });
  const one = async (sql, replacements) => (await db.sequelize.query(sql, { replacements }))[0][0];
  const todayFingerprint = async () =>
    one(
      "SELECT (SELECT COUNT(*) FROM UserPermissions) AS ticks, (SELECT COALESCE(SUM(CRC32(CONCAT(userId, ':', permissionId, ':', allowed))), 0) FROM UserPermissions) AS ticksSum, (SELECT COALESCE(SUM(CRC32(CONCAT(id, ':', role, ':', isActive))), 0) FROM Users) AS usersSum"
    );
  let report = {};
  try {
    const before = await todayFingerprint();
    check("the access tables exist", await access.store.tablesReady());
    const [roles] = await db.sequelize.query("SELECT name FROM accessRoles ORDER BY id");
    check("13 starter roles", roles.length === 13, roles.map((r) => r.name));
    const settings = await access.store.settings();
    check("shadow mode off, draft counter started", settings.shadowMode === "off" && Number(settings.configVersion) >= 1, settings);

    const started = Date.now();
    const overview = await access.service.overview();
    const ms = Date.now() - started;
    const users = await one("SELECT COUNT(*) AS n FROM Users");
    check("every person is compared", overview.people.length === Number(users.n), { people: overview.people.length, users: Number(users.n) });
    check("exactly one owner", overview.people.filter((p) => p.owner).length === 1);
    check("the comparison of everyone takes under 30 seconds", ms < 30000, { ms });
    const people = overview.people.map((p) => ({
      id: p.id,
      oldRole: p.oldRole,
      active: p.active,
      owner: p.owner,
      routesToday: p.counts.routesToday,
      losses: p.counts.losses,
      suggestion: p.suggestion ? { role: p.suggestion.name, covers: p.suggestion.covers, of: p.suggestion.of, adds: p.suggestion.adds } : null,
    }));
    const active = people.filter((p) => p.active && !p.owner);
    check("every active person except the owner has a suggestion or opens nothing today", active.every((p) => p.suggestion || p.routesToday === 0), {
      withoutSuggestion: active.filter((p) => !p.suggestion).map((p) => p.id),
    });

    const someone = active.find((p) => p.suggestion);
    const owner = overview.people.find((p) => p.owner);
    if (someone && owner) {
      const detail = await access.service.person(someone.id);
      check("one person's full comparison works: a row per permission", detail.rows.length === catalog.ALL.length, { rows: detail.rows.length, permissions: catalog.ALL.length });
      const actor = { userId: owner.id, sessionId: null, ip: null };
      const suggested = overview.people.find((p) => p.id === someone.id).suggestion;
      await access.service.assignRole(actor, someone.id, { roleId: suggested.roleId, reason: "Restore rehearsal" });
      await access.service.addException(actor, someone.id, { key: "products.catalog.view", effect: "deny", reason: "Restore rehearsal" });
      const after = await access.service.person(someone.id);
      check("a draft role and exception save for a real person", after.assignments.length === 1 && after.exceptions.length === 1);
    }
    const afterDraft = await todayFingerprint();
    check("today's access is unchanged by the draft", JSON.stringify(before) === JSON.stringify(afterDraft), { before, after: afterDraft });

    const qi = db.sequelize.getQueryInterface();
    await jobs.down(qi);
    await checkpoint3.down(qi);
    await migration.down(qi);
    const left = await one("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) LIKE 'access%'");
    const usersAfterDown = await one("SELECT COUNT(*) AS n FROM Users");
    check("undo removes the access tables and leaves every person", Number(left.n) === 0 && Number(usersAfterDown.n) === Number(users.n), { left: Number(left.n) });
    await migration.up(qi);
    await checkpoint3.up(qi);
    await jobs.up(qi);
    const [rolesAgain] = await db.sequelize.query("SELECT COUNT(*) AS n FROM accessRoles");
    check("redo brings the tables and the 13 roles back", Number(rolesAgain[0].n) === 13);
    const end = await todayFingerprint();
    check("today's access is unchanged at the end", JSON.stringify(before) === JSON.stringify(end));

    const byRole = {};
    for (const p of people) {
      const k = p.owner ? "owner" : p.oldRole;
      byRole[k] = byRole[k] || { people: 0, active: 0, routesToday: [] };
      byRole[k].people += 1;
      if (p.active) byRole[k].active += 1;
      byRole[k].routesToday.push(p.routesToday);
    }
    report = { versions: overview.versions, comparisonMs: ms, byRole, people };
  } catch (error) {
    check("ran without an error", false, String(error && error.stack ? error.stack : error));
  } finally {
    access.shadow.stop();
  }
  const ok = checks.every((c) => c.pass);
  fs.writeFileSync(`${OUT}/access-review.json`, JSON.stringify({ ok, checks, ...report }, null, 2));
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
