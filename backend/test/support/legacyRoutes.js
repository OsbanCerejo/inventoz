"use strict";

// Checkpoint 2 test helper: every route of the server, with the checks today's system runs on it, read from the code
// itself (not from what the route policies say).
//
// Must be required before any router is loaded (each test file runs in its own process). It tags today's check
// functions as they are created, then builds an Express app with the same mounts as index.js and walks it with the
// same code the server uses at run time (core/access/routeTable.js).
//
// Each route gets `today`:
//   signedIn  a login check runs (auth, adminAuth or the "pending two-step" variant)
//   owner     a router-level check lets only the owner through
//   admin     an admins-only check runs at router or route level (adminAuth, or a function testing role === "admin")
//   ticks     permission ticks checked by checkPermission, e.g. ["products.edit"]
//   purchasing  { area, need, tick } for each Purchasing guard (area switch + audience + optional tick)
//   opex      the Operating Expenses level needed (view, edit, owner)
//   inline    true when a handler's own code checks role, ticks or owner (found in its source text)

const fs = require("fs");
const path = require("path");
const express = require("express");

const BACKEND = path.join(__dirname, "..", "..");

// 1. Tag the check functions as they are made.
const permissions = require("../../middleware/permissions");
const originalCheck = permissions.checkPermission;
permissions.checkPermission = (resource, action) => {
  const fn = originalCheck(resource, action);
  fn.legacyTick = `${resource}.${action}`;
  return fn;
};

const purchasingAccess = require("../../modules/purchasing/shared/access");
const originalGuard = purchasingAccess.guard;
purchasingAccess.guard = (featureFlags, opts) => {
  const fn = originalGuard(featureFlags, opts);
  fn.legacyPurchasing = { area: opts.area, need: opts.need || "read", tick: opts.resource ? `${opts.resource}.${opts.action}` : null };
  if (opts.ruleDecides) fn.legacyPurchasing.ruleDecides = true;
  return fn;
};

const flagService = require("../../modules/purchasing/flags/featureFlagService");
const originalCreateFlags = flagService.createFeatureFlagService;
flagService.createFeatureFlagService = (...args) => {
  const service = originalCreateFlags(...args);
  const originalRequireArea = service.requireArea;
  service.requireArea = (area, need = "read") => {
    const fn = originalRequireArea(area, need);
    fn.legacyPurchasing = { area, need, tick: null };
    return fn;
  };
  return service;
};

const opexAccess = require("../../modules/opex/access");
const originalOpexGuard = opexAccess.createAccessGuard;
opexAccess.createAccessGuard = (...args) => {
  const guard = originalOpexGuard(...args);
  const originalRequire = guard.require;
  guard.require = (needed = "view") => {
    const fn = originalRequire(needed);
    fn.legacyOpex = needed;
    return fn;
  };
  return guard;
};

const { auth, adminAuth, authAllowingPendingMfa } = require("../../middleware/auth");
const { listRoutes } = require("../../core/access/routeTable");

// 2. An app with index.js's mounts, in index.js's order.
const indexSource = () => fs.readFileSync(path.join(BACKEND, "index.js"), "utf8");

const buildApp = () => {
  const src = indexSource();
  const app = express();
  const requires = new Map();
  for (const m of src.matchAll(/const (\w+) = require\("\.\/(routes\/\w+)"\);/g)) requires.set(m[1], m[2]);
  // Mounts and app-level routes in source order.
  const statements = [];
  for (const m of src.matchAll(/app\.use\("([^"]+)", (\w+)\);/g)) {
    if (requires.has(m[2])) statements.push({ at: m.index, kind: "router", mount: m[1], file: requires.get(m[2]) });
  }
  if (/app\.use\("\/api\/purchasing", purchasing\.router\)/.test(src)) {
    statements.push({ at: src.indexOf('app.use("/api/purchasing"'), kind: "module", mount: "/api/purchasing", file: "modules/purchasing" });
  }
  if (/app\.use\("\/api\/opex", require\("\.\/modules\/opex"\)\.router\)/.test(src)) {
    statements.push({ at: src.indexOf('app.use("/api/opex"'), kind: "module", mount: "/api/opex", file: "modules/opex" });
  }
  if (/app\.use\("\/api\/access", access\.router\)/.test(src)) {
    statements.push({ at: src.indexOf('app.use("/api/access"'), kind: "access", mount: "/api/access" });
  }
  for (const m of src.matchAll(/app\.(get|post|put|patch|delete|all|options)\(\s*['"]([^'"]+)['"]/g)) {
    statements.push({ at: m.index, kind: "route", method: m[1], path: m[2] });
  }
  statements.sort((a, b) => a.at - b.at);
  const placeholder = (req, res) => res.status(200).end();
  for (const s of statements) {
    if (s.kind === "router") app.use(s.mount, require(path.join(BACKEND, s.file)));
    else if (s.kind === "module") app.use(s.mount, require(path.join(BACKEND, s.file)).router);
    else if (s.kind === "access") {
      const { createAccess } = require(path.join(BACKEND, "core/access"));
      const purchasing = require(path.join(BACKEND, "modules/purchasing"));
      const opex = require(path.join(BACKEND, "modules/opex"));
      app.use(s.mount, createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf }).router);
    }
    else app[s.method](s.path, placeholder);
  }
  return app;
};

const isLogin = (fn) => fn === auth || fn === adminAuth || fn === authAllowingPendingMfa;
const ADMIN_TEXT = /role\s*!==\s*['"]admin['"]|role\s*===\s*['"]admin['"]/;
const INLINE_TEXT = /role\s*[!=]==\s*['"]admin['"]|hasResourceAction\(|isOwner|isAdmin\(/;

const describe = (fns) => {
  const today = { signedIn: false, admin: false, ticks: [], purchasing: [], opex: null };
  for (const fn of fns) {
    if (!fn) continue;
    if (isLogin(fn)) today.signedIn = true;
    if (fn === adminAuth) today.admin = true;
    if (fn.legacyTick) today.ticks.push(fn.legacyTick);
    if (fn.legacyPurchasing) today.purchasing.push(fn.legacyPurchasing);
    if (fn.legacyOpex) today.opex = fn.legacyOpex;
  }
  return today;
};

let cached = null;
/** [{ key, method, path, today: { signedIn, admin, ticks, purchasing, opex, inline } }] in Express order. */
const legacyRoutes = () => {
  if (cached) return cached;
  const app = buildApp();
  cached = listRoutes(app).map((r) => {
    const before = describe(r.chain);
    const own = describe(r.handlers);
    // A router-level function (not a known check) that tests role === "admin": an admins-only router (Logs, SKU merge).
    const routerAdmin = r.chain.some((fn) => !isLogin(fn) && fn !== adminAuth && ADMIN_TEXT.test(String(fn)) && String(fn).length < 400);
    const handlerAdmin = r.handlers.slice(0, -1).some((fn) => !isLogin(fn) && fn !== adminAuth && !fn.legacyTick && !fn.legacyPurchasing && ADMIN_TEXT.test(String(fn)) && String(fn).length < 400);
    // A router-level function that lets only the owner through (the access review).
    const routerOwner = r.chain.some((fn) => !isLogin(fn) && /isOwner/.test(String(fn)) && String(fn).length < 600);
    const last = r.handlers[r.handlers.length - 1];
    const today = {
      signedIn: before.signedIn || own.signedIn,
      owner: routerOwner,
      admin: before.admin || own.admin || routerAdmin || handlerAdmin,
      ticks: [...new Set([...before.ticks, ...own.ticks])].sort(),
      purchasing: [...before.purchasing, ...own.purchasing],
      opex: own.opex || before.opex,
      inline: !!last && INLINE_TEXT.test(String(last)),
    };
    return { key: r.key, method: r.method, path: r.path, today, app };
  });
  return cached;
};

module.exports = { legacyRoutes, buildApp };
