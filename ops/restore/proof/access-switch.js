"use strict";

// Restore rehearsal, permissions redesign checkpoint 3 (docs/security/CHECKPOINT3-DEPLOY.md). Runs in the tools
// container after the migrations and after proof/access.js, against the restored copy only:
// - after the database change the switch is Off, nobody is switched, every access version is 0, and the new rules
//   decide for nobody (today's checks decide every request);
// - one real person: the suggested role is given and every difference decided, then they are switched over; their
//   access under the new rules is exactly what the review shows they would have, route by route;
// - today's screens (/auth/permissions) answer from the new access while switched;
// - switching them back hands every request back to today's checks, and the switch returns to Off;
// - today's access (ticks, old roles, active) is the same before and after;
// - the database change undoes and redoes cleanly with a switch row present.
// Writes /out/access-switch.json: counts and ids only (no names, emails or other details).

const fs = require("fs");

const OUT = process.env.ACCESS_PROOF_OUT || "/out";
const BACKEND = process.env.ACCESS_PROOF_BACKEND || "/app/backend";

const main = async () => {
  process.env.INVENTOZ_SIDE_EFFECTS = "off";
  // The app's routers mounted as index.js mounts them, without starting the server (as the backend tests do); the
  // switch finds each request's route in it. Required before any router.
  const { buildApp } = require(`${BACKEND}/test/support/legacyRoutes`);
  const db = require(`${BACKEND}/models`);
  db.sequelize.options.logging = false;
  const purchasing = require(`${BACKEND}/modules/purchasing`);
  const opex = require(`${BACKEND}/modules/opex`);
  const { createAccess } = require(`${BACKEND}/core/access`);
  const routePolicies = require(`${BACKEND}/core/access/routePolicies`);
  const { sampleUrl } = require(`${BACKEND}/core/access/routeTable`);
  const PermissionService = require(`${BACKEND}/Services/PermissionService`);
  const migration = require(`${BACKEND}/migrations/20261214_security_040_access_enforcement`);
  const access = createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf, shareEnforcer: false });
  const checks = [];
  const check = (name, pass, detail = null) => checks.push({ name, pass: Boolean(pass), detail });
  const one = async (sql, replacements) => (await db.sequelize.query(sql, { replacements }))[0][0];
  const todayFingerprint = async () =>
    one(
      "SELECT (SELECT COUNT(*) FROM UserPermissions) AS ticks, (SELECT COALESCE(SUM(CRC32(CONCAT(userId, ':', permissionId, ':', allowed))), 0) FROM UserPermissions) AS ticksSum, (SELECT COALESCE(SUM(CRC32(CONCAT(id, ':', role, ':', isActive))), 0) FROM Users) AS usersSum"
    );
  const app = buildApp();
  // The switch as the server process that makes the changes has it (it re-reads its setting at once after a change;
  // other processes within 2 seconds).
  const { enforcer } = access;
  const reqFor = (userId, key) => {
    const [method, path] = key.split(" ");
    return { user: { id: userId }, method, originalUrl: sampleUrl(path), app, body: {}, query: {}, params: {} };
  };
  let report = {};
  try {
    const before = await todayFingerprint();
    const settings = await access.store.settings();
    check("the switch is Off after the database change", settings.enforceMode === "off", settings);
    const [[counts]] = await db.sequelize.query(
      "SELECT (SELECT COUNT(*) FROM accessEnforcement) AS switches, (SELECT COUNT(*) FROM accessGrantAuthority) AS grants, (SELECT COALESCE(MAX(accessVersion), 0) FROM Users) AS maxVersion"
    );
    check("nobody switched, no grant authority, every access version 0", Number(counts.switches) === 0 && Number(counts.grants) === 0 && Number(counts.maxVersion) === 0, counts);

    const overview = await access.service.overview();
    const owner = overview.people.find((p) => p.owner);
    const someone = overview.people.find((p) => p.active && !p.owner && p.suggestion);
    check("a real person and the owner to rehearse with", Boolean(owner && someone));
    const asked = await enforcer.check(reqFor(someone.id, "GET /products/list"));
    check("the new rules decide for nobody yet", asked.enforced === false);

    const actor = { userId: owner.id, sessionId: null, ip: null, isOwner: true };
    await access.service.assignRole(actor, someone.id, { roleId: someone.suggestion.roleId, reason: "Restore rehearsal" });
    let detail = await access.service.person(someone.id);
    const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
    if (items.length) await access.service.decide(actor, someone.id, { items, reason: "Restore rehearsal" });
    detail = await access.service.person(someone.id);
    check("the review is done after every difference is decided", detail.person.readyToSwitch, detail.person.counts);
    const started = Date.now();
    await access.service.switchOn(actor, someone.id, { reason: "Restore rehearsal" });
    check("switching one person over", (await access.store.settings()).enforceMode === "some", { ms: Date.now() - started });

    // What the review says they have under the new rules, route by route, against what the switch decides.
    detail = await access.service.person(someone.id);
    const proposed = new Map();
    detail.rows.forEach((r) => r.routes.forEach((x) => proposed.set(x.route, x.proposed)));
    const differences = [];
    let compared = 0;
    for (const policy of routePolicies.POLICIES.values()) {
      // Routes behind a Purchasing area switch are left out: the review applies today's area switches, and the new
      // rules leave them to Purchasing's own check (until checkpoint 6).
      if (policy.kind !== "permission" || !proposed.has(policy.key) || policy.conditions.some((c) => c.when) || policy.switches.length) continue;
      compared += 1;
      // eslint-disable-next-line no-await-in-loop
      const d = await enforcer.check(reqFor(someone.id, policy.key));
      if (!d.enforced || d.allow !== proposed.get(policy.key)) differences.push({ route: policy.key, review: proposed.get(policy.key), switch: d.allow });
    }
    check("under the new rules they get exactly what the review showed, route by route", compared > 200 && differences.length === 0, {
      compared,
      differences: differences.slice(0, 20),
    });

    const user = await db.User.findByPk(someone.id);
    const decided = await enforcer.check(reqFor(someone.id, "GET /auth/permissions"));
    user.accessEnforced = decided;
    const screens = await PermissionService.resolveForUser(user);
    check("today's screens answer from the new access while switched", screens.newRules === true, { resources: Object.keys(screens.permissions || {}).length });

    await access.service.switchOff(actor, someone.id, { reason: "Restore rehearsal" });
    const back = await enforcer.check(reqFor(someone.id, "GET /products/list"));
    check("switching back hands them to today's checks; the switch is Off again", back.enforced === false && (await access.store.settings()).enforceMode === "off");

    await access.service.switchOn(actor, someone.id, { reason: "Restore rehearsal: undo with a switch row present" });
    const qi = db.sequelize.getQueryInterface();
    await migration.down(qi);
    const [[left]] = await db.sequelize.query(
      "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN ('accessenforcement', 'accessgrantauthority', 'accessenforcementhealth')"
    );
    const [[usersLeft]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM Users");
    check("undo removes the 3 tables and leaves every person", Number(left.n) === 0 && Number(usersLeft.n) === overview.people.length, { left: Number(left.n) });
    await migration.up(qi);
    access.store.resetReady();
    enforcer.resetReady();
    check("redo starts Off with nobody switched", (await access.store.settings()).enforceMode === "off" && (await enforcer.check(reqFor(someone.id, "GET /products/list"))).enforced === false);
    const end = await todayFingerprint();
    check("today's access is unchanged at the end", JSON.stringify(before) === JSON.stringify(end), { before, end });
    report = { person: someone.id, suggested: someone.suggestion.name, decided: items.length, routesCompared: compared };
  } catch (error) {
    check("ran without an error", false, String(error && error.stack ? error.stack : error));
  } finally {
    access.shadow.stop();
    enforcer.stop();
  }
  const ok = checks.every((c) => c.pass);
  fs.writeFileSync(`${OUT}/access-switch.json`, JSON.stringify({ ok, checks, ...report }, null, 2));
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
