"use strict";

// The switch (checkpoint 3, docs/security/CHECKPOINT3-PLAN.md sections 1 and 4). Asked by the login check
// (middleware/auth.js) on every signed-in request, after the person is known:
//
//   not switched   today's checks decide, as before (the answer is { enforced: false })
//   switched       the route's rule (routePolicies.js) decides from the person's roles and exceptions; today's ticks
//                  and admins-only gates step aside for that route (they see req.accessEnforced). Checks inside actions,
//                  Purchasing's areas and audiences and the Operating Expenses list still run on top.
//
// Who is switched: the setting enforceMode (accessSettings) is off, some or all. With some, a person is switched while
// they have an open accessEnforcement row; with all, everyone but the owner is (the owner can still be switched one by
// one). ACCESS_ENFORCE=off in the environment switches everyone back to today's checks, whatever the setting says.
// Before checkpoint 3's database change is applied, nobody is switched.
//
// Fail closed: a switched person is refused a route with no rule, and refused with "try again" (503) when their check
// can't be made (for example the database doesn't answer); never let through on today's checks, which may be out of
// date for them. A person whose switch state can't be read is treated as switched unless the last answer for them (in
// this process) was "not switched" and the switch isn't on Everyone.
//
// Next click: each person's access is kept per Users.accessVersion, which goes up in the same transaction as any change
// that can alter it, so every process uses the new access on the next request. The configuration counter (raised by
// every change on the Access pages) is part of the key too, so a database put back from a backup, where the versions
// start again, never reuses access kept from before. It is also recomputed at the next start or end date of a
// temporary role or exception, and at least every 60 seconds.

const os = require("os");
const routePolicies = require("./routePolicies");
const { effectiveAccess, decideRoute } = require("./engine");
const { createRouteIndex } = require("./routeTable");
const { accessStore, toDb } = require("./store");

const MODES = Object.freeze(["off", "some", "all"]);
const MODE_MS = 2 * 1000;
const ACCESS_TTL_MS = 60 * 1000;
const READY_RECHECK_MS = 30 * 1000;
const FLUSH_MS = 60 * 1000;
const RETENTION_DAYS = 30;
const MAX_REMEMBERED = 20000;

const NOT_ENFORCED = Object.freeze({ enforced: false });

const short = (text, max) => (text === null || text === undefined ? null : String(text).slice(0, max));
const hourOf = (ms) => {
  const d = new Date(ms);
  d.setUTCMinutes(0, 0, 0);
  return toDb(d).slice(0, 19);
};

/** The error thrown when a switched person's check can't be made: the login check answers 503 "try again". */
class AccessCheckFailed extends Error {
  constructor(cause) {
    super(`Access check failed: ${cause && cause.message ? cause.message : cause}`);
    this.code = "access_check_failed";
  }
}

/**
 * deps = { sequelize, store (createAccessStore), env, now: () => ms, processName, log }
 */
const createEnforcer = ({ sequelize = null, store = null, env = process.env, now = () => Date.now(), processName = null, log = console } = {}) => {
  const db = () => sequelize || require("../../models").sequelize;
  const st = () => store || accessStore();
  const q = async (sql, replacements = {}) => {
    const [rows] = await db().query(sql, { replacements });
    return rows;
  };
  const proc = short(processName || `${os.hostname()}:${process.pid}`, 64);
  const forcedOff = () => String(env.ACCESS_ENFORCE || "").trim().toLowerCase() === "off";

  const state = { ready: false, readyCheckedAt: 0, mode: null, modeReadAt: 0, lastError: null, lastErrorAt: null };
  const lastSwitched = new Map();
  const cache = new Map();
  const indexes = new WeakMap();
  let counters = { allowed: 0, refused: 0, failures: 0 };
  const sinceStart = { allowed: 0, refused: 0, failures: 0 };
  let flushTimer = null;
  let flushing = null;
  let lastRetention = 0;

  const noteError = (error, where) => {
    state.lastError = short(`${where}: ${error && error.message ? error.message : error}`, 255);
    state.lastErrorAt = now();
  };
  const add = (name) => {
    counters[name] += 1;
    sinceStart[name] += 1;
    ensureTimer();
  };

  /** True once checkpoint 3's database change is applied. Never throws. */
  const schemaReady = async () => {
    if (state.ready) return true;
    if (now() - state.readyCheckedAt < READY_RECHECK_MS && state.readyCheckedAt !== 0) return false;
    state.readyCheckedAt = now();
    try {
      const [tables, columns] = await Promise.all([
        q(
          `SELECT LOWER(TABLE_NAME) AS name FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN ('accessenforcement', 'accessgrantauthority', 'accessenforcementhealth')`
        ),
        q(
          `SELECT LOWER(TABLE_NAME) AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND ((LOWER(TABLE_NAME) = 'users' AND COLUMN_NAME = 'accessVersion')
               OR (LOWER(TABLE_NAME) = 'accessroles' AND COLUMN_NAME = 'retiredAt'))`
        ),
      ]);
      state.ready = tables.length === 3 && columns.length === 2;
    } catch (error) {
      state.ready = false;
    }
    return state.ready;
  };
  /** Forgets what this process keeps in memory: people's access, switch answers and the setting. */
  const forget = () => {
    cache.clear();
    lastSwitched.clear();
    state.mode = null;
    state.modeReadAt = 0;
  };
  /** Checks the tables again on the next request, and forgets what is kept (the tests reset the database). */
  const resetReady = () => {
    state.ready = false;
    state.readyCheckedAt = 0;
    forget();
  };

  const readMode = async () => {
    const rows = await q("SELECT value FROM accessSettings WHERE name = 'enforceMode'");
    const value = rows.length ? String(rows[0].value) : "off";
    state.mode = MODES.includes(value) ? value : "off";
    state.modeReadAt = now();
    return state.mode;
  };
  /** The setting, read again when older than 2 seconds (at once in the process that changed it: refresh()). */
  const currentMode = async () => {
    if (state.mode !== null && now() - state.modeReadAt < MODE_MS) return state.mode;
    try {
      return await readMode();
    } catch (error) {
      noteError(error, "reading the switch");
      if (state.mode !== null) return state.mode;
      throw error;
    }
  };

  const personState = async (userId) => {
    const rows = await q(
      `SELECT u.accessVersion AS accessVersion,
              (SELECT COUNT(*) FROM accessEnforcement e WHERE e.userId = u.id AND e.openSlot = 1) AS openRows,
              (SELECT s.userId FROM userSecurity s WHERE s.ownerSlot = 1 LIMIT 1) AS ownerUserId,
              (SELECT a.value FROM accessSettings a WHERE a.name = 'configVersion') AS configVersion
         FROM Users u WHERE u.id = :userId`,
      { userId }
    );
    if (!rows.length) return null;
    const r = rows[0];
    return {
      accessVersion: Number(r.accessVersion) || 0,
      open: Number(r.openRows) > 0,
      ownerUserId: r.ownerUserId === null || r.ownerUserId === undefined ? null : Number(r.ownerUserId),
      configVersion: Number(r.configVersion) || 0,
    };
  };

  const remember = (userId, switched) => {
    if (lastSwitched.size >= MAX_REMEMBERED && !lastSwitched.has(userId)) lastSwitched.clear();
    lastSwitched.set(userId, switched);
  };

  /**
   * One person's access, kept per accessVersion, configuration counter and owner, until the next start or end date, at
   * most 60 seconds.
   */
  const accessFor = async (userId, { accessVersion, configVersion, ownerUserId, isOwner }) => {
    const at = now();
    const kept = cache.get(userId);
    const same = kept && kept.accessVersion === accessVersion && kept.configVersion === configVersion && kept.ownerUserId === ownerUserId;
    if (same && at < kept.until) return kept.access;
    let access;
    if (isOwner) access = effectiveAccess({ isOwner: true }, at);
    else {
      const { byUser } = await st().configsFor([userId]);
      const config = byUser.get(userId) || { roles: [], exceptions: [] };
      access = effectiveAccess({ isOwner: false, ownerUserId, roles: config.roles, exceptions: config.exceptions }, at);
    }
    const until = Math.min(at + ACCESS_TTL_MS, access.validUntil === null || access.validUntil === undefined ? Infinity : access.validUntil);
    if (cache.size >= MAX_REMEMBERED && !cache.has(userId)) cache.clear();
    cache.set(userId, { accessVersion, configVersion, ownerUserId, until, access });
    return access;
  };

  /** The route a request goes to ("GET /products/list"), from the app's own routes; null when none. */
  const routeKeyOf = (req) => {
    const app = req.app;
    if (!app) return null;
    let index = indexes.get(app);
    if (!index) {
      index = createRouteIndex(app);
      indexes.set(app, index);
    }
    return index.keyFor(req.method, req.originalUrl || req.url);
  };

  /**
   * Whether the switch applies to this signed-in request and, if so, what the new rules say.
   * Returns { enforced: false } or { enforced: true, allow, reason, missing, inAction, routeKey, isOwner, access,
   * accessVersion }. Throws AccessCheckFailed when a person who is (or may be) switched can't be checked.
   */
  const check = async (req) => {
    if (forcedOff() || !req || !req.user) return NOT_ENFORCED;
    if (!(await schemaReady())) return NOT_ENFORCED;
    const userId = Number(req.user.id);
    let mode;
    try {
      mode = await currentMode();
    } catch (error) {
      add("failures");
      throw new AccessCheckFailed(error);
    }
    if (mode === "off") return NOT_ENFORCED;

    let person;
    try {
      person = await personState(userId);
    } catch (error) {
      noteError(error, "reading a person's switch");
      if (mode !== "all" && lastSwitched.get(userId) === false) return NOT_ENFORCED;
      add("failures");
      throw new AccessCheckFailed(error);
    }
    if (!person) return NOT_ENFORCED;
    const isOwner = person.ownerUserId !== null && person.ownerUserId === userId;
    const switched = person.open || (mode === "all" && !isOwner);
    remember(userId, switched);
    if (!switched) return NOT_ENFORCED;

    try {
      const access = await accessFor(userId, { ...person, isOwner });
      const routeKey = routeKeyOf(req);
      const policy = routeKey ? routePolicies.get(routeKey) : null;
      const decision = policy
        ? decideRoute(policy, { signedIn: true, isOwner, allowed: access.allowed }, { switchOpen: () => true, req })
        : { allow: false, reason: "noRule", missing: [], inAction: [] };
      add(decision.allow ? "allowed" : "refused");
      return {
        enforced: true,
        allow: decision.allow,
        reason: decision.reason,
        missing: decision.missing || [],
        inAction: decision.inAction || [],
        routeKey,
        isOwner,
        access,
        accessVersion: person.accessVersion,
      };
    } catch (error) {
      noteError(error, "checking a request");
      add("failures");
      throw new AccessCheckFailed(error);
    }
  };

  const ensureTimer = () => {
    if (flushTimer) return;
    flushTimer = setInterval(() => {
      flush().catch(() => {});
    }, FLUSH_MS);
    if (flushTimer.unref) flushTimer.unref();
  };

  /** Writes this process's counts for the hour (accessEnforcementHealth). */
  const flush = async () => {
    if (flushing) return flushing;
    flushing = (async () => {
      const snapshot = counters;
      counters = { allowed: 0, refused: 0, failures: 0 };
      if (!snapshot.allowed && !snapshot.refused && !snapshot.failures) return;
      try {
        if (!(await schemaReady())) return;
        const at = now();
        const recentError = state.lastError && state.lastErrorAt && at - state.lastErrorAt < FLUSH_MS * 2 ? state.lastError : null;
        await q(
          `INSERT INTO accessEnforcementHealth (hour, process, allowed, refused, failures, lastError, lastSeenAt)
           VALUES (:hour, :process, :allowed, :refused, :failures, :lastError, :seen)
           ON DUPLICATE KEY UPDATE allowed = allowed + VALUES(allowed), refused = refused + VALUES(refused),
             failures = failures + VALUES(failures), lastError = COALESCE(VALUES(lastError), lastError), lastSeenAt = VALUES(lastSeenAt)`,
          { hour: hourOf(at), process: proc, ...snapshot, lastError: recentError, seen: toDb(at) }
        );
        if (at - lastRetention > 60 * 60 * 1000) {
          lastRetention = at;
          await q("DELETE FROM accessEnforcementHealth WHERE hour < :hour LIMIT 20000", { hour: hourOf(at - RETENTION_DAYS * 24 * 60 * 60 * 1000) });
        }
      } catch (error) {
        noteError(error, "writing the counts");
        counters.allowed += snapshot.allowed;
        counters.refused += snapshot.refused;
        counters.failures += snapshot.failures;
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };

  /** After a change in this process: read the switch again on the next request. */
  const refresh = () => {
    state.modeReadAt = 0;
  };

  const status = () => ({
    forcedOff: forcedOff(),
    ready: state.ready,
    mode: state.mode,
    process: proc,
    sinceStart: { ...sinceStart },
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt === null ? null : new Date(state.lastErrorAt).toISOString(),
  });

  const stop = () => {
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = null;
  };

  return { check, refresh, status, flush, stop, schemaReady, resetReady, forget, forcedOff, routeKeyOf };
};

// One per process, shared by the login check and the access pages (core/access/index.js sets it).
let shared = null;
const setEnforcer = (enforcer) => {
  if (shared && shared !== enforcer) shared.stop();
  shared = enforcer;
};
const enforcer = () => {
  if (!shared) shared = createEnforcer();
  return shared;
};

/** True when the switch has already decided this request and let it through (today's ticks and admin gates step aside). */
const decidedByNewRules = (req) => !!(req && req.accessEnforced && req.accessEnforced.enforced && req.accessEnforced.allow);

module.exports = { createEnforcer, setEnforcer, enforcer, decidedByNewRules, AccessCheckFailed, MODES };
