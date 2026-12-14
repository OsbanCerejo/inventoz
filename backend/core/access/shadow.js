"use strict";

// Shadow mode (checkpoint 2, docs/permissions/PERMISSIONS-DESIGN.md section 12 step 3).
//
// Today's system keeps deciding every request. When shadow mode is on, each finished request is also judged by the
// new rules (the draft roles and exceptions), and the two answers are counted: matched, today refused but the new
// rules would let in, today let in but the new rules would refuse. Requests refused by today's checks are counted too
// (401, 403, Purchasing areas that are closed to the person). Nothing is run again: the judgement happens after the
// answer has gone out, from the route, the person and the request, and it can't change the answer.
//
// Off unless the owner turns it on (Access review page, stored in accessSettings). Every server process re-reads the
// setting every 10 seconds, so turning it off takes effect within 10 seconds without a deploy. ACCESS_SHADOW=off in the
// environment keeps it off whatever the setting says.
//
// Counts are kept in memory and written every 30 seconds: per day, person, route, outcome and versions (with first
// and last time seen), and per hour and process (totals, failures, time spent). Rows older than
// ACCESS_SHADOW_RETENTION_DAYS (default 30) are removed. Missing tables, a database that can't be written and errors
// in the judgement never touch the request; they are counted and shown on the owner's page, and a process that stops
// writing shows as "not reporting".
//
// Checkpoint 3: for a person switched over, the new rules decide (core/access/enforce.js), so the comparison runs the
// other way round: the new rules' answer for the route is compared with what today's checks (their ticks, the
// Administrator setting, Purchasing areas, the Operating Expenses list) would have said. The outcomes are the same
// four, with "switched over" in the detail, so a difference still shows on the owner's page.

const crypto = require("crypto");
const os = require("os");
const catalog = require("./catalog");
const routePolicies = require("./routePolicies");
const { decideRoute, effectiveAccess } = require("./engine");
const { createRouteIndex } = require("./routeTable");
const { toDb } = require("./store");
const { passes } = require("./rules");

const SETTINGS_MS = 10 * 1000;
const FLUSH_MS = 30 * 1000;
const ACCESS_TTL_MS = 60 * 1000;
const SWITCH_TTL_MS = 30 * 1000;
const MAX_EVENT_KEYS = 5000;
const RETENTION_EVERY_MS = 60 * 60 * 1000;
const DISCREPANCIES = ["oldDenyNewAllow", "oldAllowNewDeny", "unmapped", "error"];

// Refusals that come from today's route checks themselves (login, ticks, admins-only, Purchasing areas, Opex list).
const ROUTE_CHECK_CODES = new Set(["area_off", "not_in_audience", "area_read_only", "disabled_by_environment", "writes_disabled_by_environment", "no_access", "view_only", "owner_only", "admins_only"]);
const SECURITY_RULE_CODES = new Set(["mfa_required", "mfa_recent_required"]);

const hourOf = (ms) => {
  const d = new Date(ms);
  d.setUTCMinutes(0, 0, 0);
  return toDb(d).slice(0, 19);
};
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const short = (text, max) => (text === null || text === undefined ? null : String(text).slice(0, max));

/** Today's answer, from the status and what the answer said. */
const classifyOld = (status, body) => {
  const code = body && typeof body === "object" ? body.code : null;
  if (status >= 500 || status === 429) return { old: "skip" };
  if (code && SECURITY_RULE_CODES.has(code)) return { old: "securityRule", code };
  if (status === 401) return { old: "deny", code: "notSignedIn" };
  if (status === 403) return { old: "deny", code: code || null, message: body && typeof body === "object" ? short(body.error, 120) : null };
  if (status === 404 && code && ROUTE_CHECK_CODES.has(code)) return { old: "deny", code };
  return { old: "allow" };
};

const emptyCounters = () => ({
  evaluated: 0,
  matchedAllow: 0,
  matchedDeny: 0,
  oldDenyNewAllow: 0,
  oldAllowNewDeny: 0,
  refusedInAction: 0,
  errors: 0,
  unmapped: 0,
  notRoute: 0,
  skipped: 0,
  dropped: 0,
  flushFailures: 0,
  cacheMisses: 0,
  pathMicros: 0,
  evalMicros: 0,
  maxEvalMicros: 0,
});

/**
 * deps = { store, purchasing: { evaluate }, today (createTodayLoader, for switched people), env, now, processName, log }
 */
const createShadow = ({ store, purchasing, today = null, env = process.env, now = () => Date.now(), processName = null, log = console } = {}) => {
  const proc = short(processName || `${os.hostname()}:${process.pid}`, 64);
  const forcedOff = () => String(env.ACCESS_SHADOW || "").toLowerCase() === "off";
  const retentionDays = Math.max(1, Math.min(365, Number(env.ACCESS_SHADOW_RETENTION_DAYS) || 30));
  // How often counts are saved (default 30 s; the browser tests use 1 s).
  const flushMs = Math.max(1000, Math.min(5 * 60 * 1000, Number(env.ACCESS_SHADOW_FLUSH_MS) || FLUSH_MS));

  const state = { on: false, configVersion: 0, ownerUserId: null, readAt: 0, reading: null, tablesReady: false, lastError: null, lastErrorAt: null };
  let counters = emptyCounters();
  let sinceStart = emptyCounters();
  let events = new Map();
  let flushTimer = null;
  let flushing = null;
  let lastRetention = 0;
  let index = null;
  const accessCache = new Map();
  let switchCache = { at: 0, map: new Map() };

  const noteError = (error, where) => {
    state.lastError = short(`${where}: ${error && error.message ? error.message : error}`, 255);
    state.lastErrorAt = now();
  };

  const readState = async () => {
    try {
      if (forcedOff()) {
        state.on = false;
        return;
      }
      state.tablesReady = await store.tablesReady();
      if (!state.tablesReady) {
        state.on = false;
        return;
      }
      const s = await store.settings();
      if (s.configVersion !== state.configVersion) accessCache.clear();
      state.configVersion = s.configVersion;
      state.on = s.shadowMode === "on";
      const rows = await store.query("SELECT userId FROM userSecurity WHERE ownerSlot = 1").catch(() => []);
      state.ownerUserId = rows.length === 1 ? Number(rows[0].userId) : null;
      if (state.on) ensureTimer();
    } catch (error) {
      noteError(error, "reading the setting");
      state.on = false;
    } finally {
      state.readAt = now();
    }
  };

  /** Re-reads the setting when it is older than 10 seconds; never waits for it. */
  const refreshSoon = () => {
    if (state.reading || now() - state.readAt < SETTINGS_MS) return;
    state.reading = readState().finally(() => {
      state.reading = null;
    });
  };

  const ensureTimer = () => {
    if (flushTimer) return;
    flushTimer = setInterval(() => {
      flush().catch(() => {});
    }, flushMs);
    if (flushTimer.unref) flushTimer.unref();
  };

  const add = (name, n = 1) => {
    counters[name] += n;
    sinceStart[name] += n;
  };

  const versionsText = () => `${catalog.VERSION}:${routePolicies.VERSION}:${state.configVersion}`;

  const recordEvent = ({ userId, routeKey, outcome, detail, configured, status }) => {
    const at = now();
    const day = dayOf(at);
    const versions = versionsText();
    const key = crypto
      .createHash("sha1")
      .update([day, userId || 0, routeKey, outcome, detail || "", versions, configured ? 1 : 0].join("|"))
      .digest("hex");
    const existing = events.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastAt = at;
      existing.lastStatus = status;
      return;
    }
    if (events.size >= MAX_EVENT_KEYS) {
      add("dropped");
      return;
    }
    events.set(key, { key, day, userId: userId || 0, routeKey: short(routeKey, 255), outcome, detail: short(detail, 500), configured: !!configured, versions, count: 1, firstAt: at, lastAt: at, lastStatus: status });
  };

  /** Effective draft access for one person, cached per draft counter, until the next start or end date, at most 60 s. */
  const accessFor = async (userId) => {
    const at = now();
    const cached = accessCache.get(userId);
    if (cached && cached.configVersion === state.configVersion && at < cached.until) return cached;
    add("cacheMisses");
    const { byUser } = await store.configsFor([userId]);
    const config = byUser.get(userId) || { roles: [], exceptions: [] };
    const access = effectiveAccess({ isOwner: false, ownerUserId: state.ownerUserId, roles: config.roles, exceptions: config.exceptions }, at);
    const until = Math.min(at + ACCESS_TTL_MS, access.validUntil === null ? Infinity : access.validUntil);
    const entry = { configVersion: state.configVersion, until, access, configured: config.roles.length > 0 || config.exceptions.length > 0 };
    accessCache.set(userId, entry);
    return entry;
  };

  const switchOpenMap = async () => {
    if (now() - switchCache.at < SWITCH_TTL_MS) return switchCache.map;
    const map = new Map();
    const anyone = { id: 0, role: "admin" };
    const pairs = new Set();
    for (const p of routePolicies.POLICIES.values()) p.switches.forEach((s) => pairs.add(`${s.area}/${s.need}`));
    for (const pair of pairs) {
      const [area, need] = pair.split("/");
      // eslint-disable-next-line no-await-in-loop
      const d = await purchasing.evaluate(anyone, area, need);
      map.set(pair, !!(d.allowed || d.reason === "not_in_audience"));
    }
    switchCache = { at: now(), map };
    return map;
  };

  const elapsedMicros = (start) => Number((process.hrtime.bigint() - start) / 1000n);

  // Today's view of a switched person (ticks, Administrator, areas, list), kept up to 60 seconds.
  const personCache = new Map();
  const todayPerson = async (userId) => {
    const at = now();
    const kept = personCache.get(userId);
    if (kept && at - kept.at < ACCESS_TTL_MS) return kept.person;
    const { people } = await today.load([userId]);
    const person = people.get(userId) || null;
    if (personCache.size > 2000) personCache.clear();
    personCache.set(userId, { at, person });
    return person;
  };

  /** A switched person's request: the new rules decided; would today's checks have said the same? */
  const evaluateSwitched = async (req, res, routeKey) => {
    const decided = req.accessEnforced;
    const userId = Number(req.user.id);
    if (res.statusCode >= 500 || res.statusCode === 429 || !today) {
      add("skipped");
      return;
    }
    const policy = routePolicies.get(routeKey);
    add("evaluated");
    if (!policy) {
      add("unmapped");
      recordEvent({ userId, routeKey, outcome: "unmapped", detail: "switched over", configured: true, status: res.statusCode });
      return;
    }
    const person = await todayPerson(userId);
    const oldAllow = !!person && person.active && passes(policy.today, person) && passes(policy.todayInline, person);
    const newAllow = !!decided.allow;
    let outcome;
    let detail = "switched over";
    if (oldAllow && newAllow) outcome = "matchedAllow";
    else if (!oldAllow && !newAllow) outcome = "matchedDeny";
    else if (oldAllow) {
      outcome = "oldAllowNewDeny";
      detail = `switched over; needs ${(decided.missing || []).join(", ") || decided.reason}`;
    } else {
      outcome = "oldDenyNewAllow";
      detail = "switched over; today's checks would refuse";
    }
    add(outcome);
    recordEvent({ userId, routeKey, outcome, detail, configured: true, status: res.statusCode });
  };

  const evaluate = async (req, res, captured, app) => {
    const started = process.hrtime.bigint();
    let routeKey = null;
    try {
      if (!index || index.app !== app) index = { app, ...createRouteIndex(app) };
      routeKey = index.keyFor(req.method, req.originalUrl || req.url);
      if (!routeKey) {
        add("notRoute");
        return;
      }
      if (req.accessEnforced && req.accessEnforced.enforced && req.user) {
        await evaluateSwitched(req, res, routeKey);
        return;
      }
      const old = classifyOld(res.statusCode, captured.body);
      if (old.old === "skip") {
        add("skipped");
        return;
      }
      const user = req.user || null;
      const userId = user ? Number(user.id) : 0;
      const policy = routePolicies.get(routeKey);
      if (!policy) {
        add("evaluated");
        add("unmapped");
        recordEvent({ userId, routeKey, outcome: "unmapped", detail: null, configured: false, status: res.statusCode });
        return;
      }
      add("evaluated");
      if (old.old === "securityRule") {
        add("matchedDeny");
        recordEvent({ userId, routeKey, outcome: "matchedDeny", detail: `securityRule:${old.code}`, configured: false, status: res.statusCode });
        return;
      }
      const isOwner = !!(req.security && req.security.isOwner) || (user && state.ownerUserId !== null && userId === state.ownerUserId);
      let who = { signedIn: false, isOwner: false, allowed: new Set() };
      let configured = false;
      if (user) {
        if (isOwner) who = { signedIn: true, isOwner: true, allowed: new Set() };
        else {
          const entry = await accessFor(userId);
          who = { signedIn: true, isOwner: false, allowed: entry.access.allowed };
          configured = entry.configured;
        }
      }
      const switches = policy.switches.length ? await switchOpenMap() : null;
      const decision = decideRoute(policy, who, { switchOpen: (area, need) => (switches ? switches.get(`${area}/${need}`) !== false : true), req });
      let outcome;
      let detail = null;
      if (old.old === "allow" && decision.allow) outcome = "matchedAllow";
      else if (old.old === "deny" && !decision.allow) outcome = "matchedDeny";
      else if (old.old === "allow") {
        outcome = "oldAllowNewDeny";
        detail = `needs ${decision.missing.join(", ") || decision.reason}`;
      } else {
        outcome = "oldDenyNewAllow";
        const said = old.code ? `refused (${old.code})` : old.message ? `refused: ${old.message}` : `refused (${res.statusCode})`;
        const inAction = decision.inAction.length && !(old.code && ROUTE_CHECK_CODES.has(old.code)) && old.code !== "notSignedIn";
        if (inAction) add("refusedInAction");
        detail = inAction ? `${said}; checked inside the action: ${decision.inAction.join(", ")}` : said;
      }
      add(outcome);
      recordEvent({ userId, routeKey, outcome, detail, configured, status: res.statusCode });
    } catch (error) {
      add("evaluated");
      add("errors");
      noteError(error, "judging a request");
      recordEvent({ userId: req.user ? Number(req.user.id) : 0, routeKey: routeKey || `${req.method} ?`, outcome: "error", detail: short(error && error.message, 200), configured: false, status: res.statusCode });
    } finally {
      const micros = elapsedMicros(started);
      add("evalMicros", micros);
      if (micros > counters.maxEvalMicros) counters.maxEvalMicros = micros;
      if (micros > sinceStart.maxEvalMicros) sinceStart.maxEvalMicros = micros;
    }
  };

  /** Express middleware. Placed before every router in index.js. */
  const middleware = (req, res, next) => {
    let started = null;
    try {
      refreshSoon();
      if (!state.on) return next();
      started = process.hrtime.bigint();
      if (req.method === "OPTIONS") {
        add("skipped");
        return next();
      }
      const captured = { body: null };
      const originalJson = res.json;
      res.json = function shadowJson(body) {
        try {
          if (res.statusCode >= 400) captured.body = body && typeof body === "object" ? { code: body.code, error: body.error } : null;
        } catch (error) {
          // never matters to the answer
        }
        return originalJson.call(this, body);
      };
      const app = req.app;
      let done = false;
      res.on("finish", () => {
        done = true;
        evaluate(req, res, captured, app).catch(() => {});
      });
      res.on("close", () => {
        if (!done) add("skipped");
      });
    } catch (error) {
      noteError(error, "watching a request");
    } finally {
      if (started !== null) add("pathMicros", elapsedMicros(started));
    }
    return next();
  };

  const flush = async () => {
    if (flushing) return flushing;
    flushing = (async () => {
      const batch = events;
      const snapshot = counters;
      events = new Map();
      counters = emptyCounters();
      if (!state.on && batch.size === 0 && snapshot.evaluated === 0 && snapshot.notRoute === 0) return;
      try {
        if (!(await store.tablesReady())) throw new Error("the shadow mode tables are missing");
        const rows = [...batch.values()];
        for (let i = 0; i < rows.length; i += 200) {
          const part = rows.slice(i, i + 200);
          const values = part.map((_, j) => `(:k${j}, :d${j}, :u${j}, :r${j}, :o${j}, :c${j}, :dt${j}, :cv${j}, :pv${j}, :fv${j}, :s${j}, :n${j}, :f${j}, :l${j})`).join(", ");
          const replacements = {};
          part.forEach((e, j) => {
            const [cv, pv, fv] = e.versions.split(":");
            Object.assign(replacements, {
              [`k${j}`]: e.key,
              [`d${j}`]: e.day,
              [`u${j}`]: e.userId,
              [`r${j}`]: e.routeKey,
              [`o${j}`]: e.outcome,
              [`c${j}`]: e.configured ? 1 : 0,
              [`dt${j}`]: e.detail,
              [`cv${j}`]: cv,
              [`pv${j}`]: pv,
              [`fv${j}`]: Number(fv) || 0,
              [`s${j}`]: e.lastStatus || null,
              [`n${j}`]: e.count,
              [`f${j}`]: toDb(e.firstAt),
              [`l${j}`]: toDb(e.lastAt),
            });
          });
          // eslint-disable-next-line no-await-in-loop
          await store.query(
            `INSERT INTO accessShadowEvents (eventKey, day, userId, routeKey, outcome, configured, detail, catalogVersion, policyVersion, configVersion, lastStatus, count, firstAt, lastAt)
             VALUES ${values}
             ON DUPLICATE KEY UPDATE count = count + VALUES(count), lastAt = GREATEST(lastAt, VALUES(lastAt)), lastStatus = VALUES(lastStatus)`,
            replacements
          );
        }
        const at = now();
        await store.query(
          `INSERT INTO accessShadowHealth (hour, process, evaluated, matchedAllow, matchedDeny, oldDenyNewAllow, oldAllowNewDeny, refusedInAction, errors, unmapped,
             notRoute, skipped, dropped, flushFailures, cacheMisses, pathMicros, evalMicros, maxEvalMicros, versions, lastError, lastSeenAt)
           VALUES (:hour, :process, :evaluated, :matchedAllow, :matchedDeny, :oldDenyNewAllow, :oldAllowNewDeny, :refusedInAction, :errors, :unmapped,
             :notRoute, :skipped, :dropped, :flushFailures, :cacheMisses, :pathMicros, :evalMicros, :maxEvalMicros, :versions, :lastError, :seen)
           ON DUPLICATE KEY UPDATE evaluated = evaluated + VALUES(evaluated), matchedAllow = matchedAllow + VALUES(matchedAllow),
             matchedDeny = matchedDeny + VALUES(matchedDeny), oldDenyNewAllow = oldDenyNewAllow + VALUES(oldDenyNewAllow),
             oldAllowNewDeny = oldAllowNewDeny + VALUES(oldAllowNewDeny), refusedInAction = refusedInAction + VALUES(refusedInAction),
             errors = errors + VALUES(errors), unmapped = unmapped + VALUES(unmapped), notRoute = notRoute + VALUES(notRoute),
             skipped = skipped + VALUES(skipped), dropped = dropped + VALUES(dropped), flushFailures = flushFailures + VALUES(flushFailures),
             cacheMisses = cacheMisses + VALUES(cacheMisses), pathMicros = pathMicros + VALUES(pathMicros), evalMicros = evalMicros + VALUES(evalMicros),
             maxEvalMicros = GREATEST(maxEvalMicros, VALUES(maxEvalMicros)), versions = VALUES(versions),
             lastError = COALESCE(VALUES(lastError), lastError), lastSeenAt = VALUES(lastSeenAt)`,
          {
            hour: hourOf(at),
            process: proc,
            ...snapshot,
            versions: versionsText(),
            lastError: state.lastError && state.lastErrorAt && at - state.lastErrorAt < flushMs * 2 ? state.lastError : null,
            seen: toDb(at),
          }
        );
        if (at - lastRetention > RETENTION_EVERY_MS) {
          lastRetention = at;
          const cutoff = new Date(at - retentionDays * 24 * 60 * 60 * 1000);
          await store.query("DELETE FROM accessShadowEvents WHERE day < :day LIMIT 20000", { day: dayOf(cutoff.getTime()) });
          await store.query("DELETE FROM accessShadowHealth WHERE hour < :hour LIMIT 20000", { hour: hourOf(cutoff.getTime()) });
        }
      } catch (error) {
        // Keep what couldn't be written for the next try (bounded), and count the failure.
        noteError(error, "writing the counts");
        for (const [k, e] of batch) {
          const existing = events.get(k);
          if (existing) {
            existing.count += e.count;
            existing.firstAt = Math.min(existing.firstAt, e.firstAt);
          } else if (events.size < MAX_EVENT_KEYS) events.set(k, e);
          else counters.dropped += e.count;
        }
        for (const [name, value] of Object.entries(snapshot)) {
          if (name === "maxEvalMicros") counters.maxEvalMicros = Math.max(counters.maxEvalMicros, value);
          else counters[name] += value;
        }
        counters.flushFailures += 1;
        sinceStart.flushFailures += 1;
        if (log && log.error) log.error(`Access shadow mode: ${state.lastError}`);
      }
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };

  /** Turns shadow mode on or off here at once (other processes within 10 seconds). */
  const applySetting = async () => {
    state.readAt = 0;
    await readState();
  };

  const status = () => ({
    process: proc,
    on: state.on,
    forcedOff: forcedOff(),
    tablesReady: state.tablesReady,
    configVersion: state.configVersion,
    lastError: state.lastError,
    lastErrorAt: state.lastErrorAt ? new Date(state.lastErrorAt).toISOString() : null,
    sinceStart: { ...sinceStart },
    pendingEvents: events.size,
  });

  const stop = () => {
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = null;
  };

  return { middleware, flush, applySetting, status, stop, readState, retentionDays, DISCREPANCIES, _evaluate: evaluate, _classifyOld: classifyOld };
};

module.exports = { createShadow, classifyOld, DISCREPANCIES };
