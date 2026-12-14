"use strict";

// What shadow mode found, for the owner's Access review page (checkpoint 2): whether it is running and healthy on every
// server process, totals (matched, both kinds of mismatch, refusals inside actions, failures), how much of the server
// it has seen (routes never used during the period are listed, sensitive ones marked, because a quiet week proves
// nothing about them), the time it costs, and every discrepancy with its first and last time and versions.

const catalog = require("./catalog");
const routePolicies = require("./routePolicies");
const { listRoutes } = require("./routeTable");
const { iso } = require("./store");
const { DISCREPANCIES } = require("./shadow");

const NOT_REPORTING_MS = 3 * 60 * 1000;
const COUNTERS = ["evaluated", "matchedAllow", "matchedDeny", "oldDenyNewAllow", "oldAllowNewDeny", "refusedInAction", "errors", "unmapped", "notRoute", "skipped", "dropped", "flushFailures", "cacheMisses", "pathMicros", "evalMicros"];

/** Why a route matters if it was never used: changes data, admin or approval work, owner-only, or sensitive. */
const sensitivity = (policy) => {
  const reasons = [];
  if (policy.key.split(" ")[0] !== "GET") reasons.push("changes data");
  for (const k of routePolicies.keysOf(policy)) {
    const e = catalog.get(k);
    if (!e) continue;
    if (e.ownerControlled) reasons.push("owner-controlled");
    if (e.category === "admin" || e.category === "approval") reasons.push(e.category);
    if (e.sensitive) reasons.push(`sensitive: ${e.sensitive}`);
  }
  if (policy.kind === "owner") reasons.push("owner only");
  return [...new Set(reasons)];
};

/** Routes the running app has without a policy, and policies without a route. */
const liveCheck = (app) => {
  if (!app) return null;
  const keys = listRoutes(app).map((r) => r.key);
  const live = new Set(keys);
  return {
    routes: keys.length,
    unmapped: keys.filter((k) => !routePolicies.POLICIES.has(k)),
    stale: [...routePolicies.POLICIES.keys()].filter((k) => !live.has(k)),
  };
};

const createShadowReport = ({ store, shadow, now = () => Date.now() }) => {
  const report = async ({ days = 7, app = null } = {}) => {
    const period = [1, 7, 14, 30].includes(Number(days)) ? Number(days) : 7;
    const at = now();
    const from = new Date(at - period * 24 * 60 * 60 * 1000);
    const fromDay = from.toISOString().slice(0, 10);
    const fromHour = from.toISOString().replace("T", " ").slice(0, 13) + ":00:00";
    const ready = await store.tablesReady();
    const live = liveCheck(app);
    const here = shadow ? shadow.status() : null;
    if (!ready) {
      return { status: "tablesMissing", period, ready: false, live, here, versions: { catalog: catalog.VERSION, policy: routePolicies.VERSION } };
    }
    const [settingRows, processes, discrepancies, exercised, people] = await Promise.all([
      store.query(`SELECT name, value, updatedBy, ${iso("updatedAt")} FROM accessSettings`),
      store.query(
        `SELECT process, ${iso("MAX(lastSeenAt)", "lastSeenAt")}, ${COUNTERS.map((c) => `SUM(${c}) AS ${c}`).join(", ")}, MAX(maxEvalMicros) AS maxEvalMicros,
                MAX(versions) AS versions
           FROM accessShadowHealth WHERE hour >= :fromHour GROUP BY process ORDER BY MAX(lastSeenAt) DESC`,
        { fromHour }
      ),
      store.query(
        `SELECT userId, routeKey, outcome, detail, MAX(configured) AS configured, SUM(count) AS count, ${iso("MIN(firstAt)", "firstAt")}, ${iso("MAX(lastAt)", "lastAt")},
                MAX(lastStatus) AS lastStatus, GROUP_CONCAT(DISTINCT CONCAT(catalogVersion, ':', policyVersion, ':', configVersion) ORDER BY configVersion SEPARATOR ' ') AS versions
           FROM accessShadowEvents
          WHERE day >= :fromDay AND outcome IN (:outcomes)
          GROUP BY userId, routeKey, outcome, detail
          ORDER BY FIELD(outcome, 'error', 'unmapped', 'oldAllowNewDeny', 'oldDenyNewAllow'), SUM(count) DESC
          LIMIT 500`,
        { fromDay, outcomes: DISCREPANCIES }
      ),
      store.query("SELECT routeKey, SUM(count) AS count FROM accessShadowEvents WHERE day >= :fromDay GROUP BY routeKey", { fromDay }),
      store.query("SELECT id, name, username FROM Users"),
    ]);
    const settings = Object.fromEntries(settingRows.map((r) => [r.name, r]));
    const shadowMode = settings.shadowMode ? settings.shadowMode.value : "off";
    const totals = Object.fromEntries(COUNTERS.map((c) => [c, processes.reduce((n, p) => n + Number(p[c] || 0), 0)]));
    totals.maxEvalMicros = processes.reduce((n, p) => Math.max(n, Number(p.maxEvalMicros || 0)), 0);
    const watched = totals.evaluated + totals.notRoute + totals.skipped;
    const overhead = {
      requests: watched,
      averageBeforeAnswerMicros: watched ? Math.round(totals.pathMicros / watched) : 0,
      averageAfterAnswerMicros: watched ? Math.round(totals.evalMicros / watched) : 0,
      maxAfterAnswerMicros: totals.maxEvalMicros,
      databaseLoads: totals.cacheMisses,
    };
    const lastSeen = processes.length ? Date.parse(processes[0].lastSeenAt) : null;
    const forcedOff = here ? here.forcedOff : false;
    let status;
    if (shadowMode !== "on" || forcedOff) status = "off";
    else if (lastSeen === null || at - lastSeen > NOT_REPORTING_MS) {
      // Just turned on: the other server processes pick the setting up within 10 s and report within a minute.
      const since = settings.shadowMode ? Date.parse(settings.shadowMode.updatedAt) : NaN;
      status = Number.isFinite(since) && at - since <= NOT_REPORTING_MS ? "starting" : "notReporting";
    }
    else if (totals.errors || totals.flushFailures || totals.dropped || totals.unmapped || (live && live.unmapped.length)) status = "problems";
    else status = "healthy";

    const names = new Map(people.map((p) => [Number(p.id), p.name || p.username || `#${p.id}`]));
    const seen = new Map(exercised.map((r) => [r.routeKey, Number(r.count)]));
    const routes = [...routePolicies.POLICIES.values()];
    const unexercised = routes
      .filter((p) => !seen.has(p.key))
      .map((p) => ({ route: p.key, kind: p.kind, permissions: [...routePolicies.keysOf(p)], why: sensitivity(p) }));
    return {
      status,
      period,
      ready: true,
      shadowMode,
      forcedOff,
      onSince: settings.shadowMode && shadowMode === "on" ? settings.shadowMode.updatedAt : null,
      changedBy: settings.shadowMode ? settings.shadowMode.updatedBy : null,
      versions: { catalog: catalog.VERSION, policy: routePolicies.VERSION, config: Number(settings.configVersion ? settings.configVersion.value : 0) },
      retentionDays: shadow ? shadow.retentionDays : null,
      totals,
      matched: totals.matchedAllow + totals.matchedDeny,
      mismatched: totals.oldDenyNewAllow + totals.oldAllowNewDeny,
      overhead,
      processes: processes.map((p) => ({
        process: p.process,
        lastSeenAt: p.lastSeenAt,
        reporting: at - Date.parse(p.lastSeenAt) <= NOT_REPORTING_MS,
        evaluated: Number(p.evaluated),
        errors: Number(p.errors),
        flushFailures: Number(p.flushFailures),
        dropped: Number(p.dropped),
        versions: p.versions,
      })),
      coverage: {
        routes: routes.length,
        exercised: routes.filter((p) => seen.has(p.key)).length,
        unexercised,
      },
      discrepancies: discrepancies.map((d) => ({
        person: Number(d.userId) ? { id: Number(d.userId), name: names.get(Number(d.userId)) || `#${d.userId}` } : null,
        route: d.routeKey,
        outcome: d.outcome,
        detail: d.detail,
        configured: Number(d.configured) === 1,
        count: Number(d.count),
        firstAt: d.firstAt,
        lastAt: d.lastAt,
        lastStatus: d.lastStatus === null ? null : Number(d.lastStatus),
        versions: d.versions,
      })),
      live,
      here,
    };
  };
  return { report };
};

module.exports = { createShadowReport, liveCheck, sensitivity };
