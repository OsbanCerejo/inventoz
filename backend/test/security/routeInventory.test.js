"use strict";

// Phase 0 security: a list of every route the server mounts (read from index.js, then from each router), checked for:
// 1. a login check (auth or adminAuth) on the route or on its router, except the public website and sign-in routes
//    named below;
// 2. no route that changes data (POST, PUT, PATCH, DELETE) guarded only by a "view" permission, except the reads and
//    "mark my notification read" named below.
// This is the "closed unless opened" safety net: a new route without a login check fails here. It complements the
// outcome tests (sessions, userEscalation, routes), which call the routes for real.

require("../support/env");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Tag each permission check with its key before any router is loaded (each test file runs in its own process).
const permissions = require("../../middleware/permissions");
const originalCheck = permissions.checkPermission;
permissions.checkPermission = (resource, action) => {
  const fn = originalCheck(resource, action);
  fn.permissionKey = `${resource}.${action}`;
  return fn;
};
const { auth, adminAuth, authAllowingPendingMfa } = require("../../middleware/auth");

const BACKEND = path.join(__dirname, "..", "..");

/** [mount path, router] for every app.use("/x", router) in index.js. */
const mountedRouters = () => {
  const src = fs.readFileSync(path.join(BACKEND, "index.js"), "utf8");
  const requires = new Map();
  for (const m of src.matchAll(/const (\w+) = require\("\.\/(routes\/\w+)"\);/g)) requires.set(m[1], m[2]);
  const mounts = [];
  for (const m of src.matchAll(/app\.use\("([^"]+)", (\w+)\);/g)) {
    if (requires.has(m[2])) mounts.push([m[1], require(path.join(BACKEND, requires.get(m[2])))]);
  }
  // The two module routers.
  if (/app\.use\("\/api\/purchasing", purchasing\.router\)/.test(src)) mounts.push(["/api/purchasing", require(path.join(BACKEND, "modules/purchasing")).router]);
  if (/app\.use\("\/api\/opex", require\("\.\/modules\/opex"\)\.router\)/.test(src)) mounts.push(["/api/opex", require(path.join(BACKEND, "modules/opex")).router]);
  return mounts;
};

const isLogin = (fn) => fn === auth || fn === adminAuth || fn === authAllowingPendingMfa;

/** Every route under a router: { method, path, signedIn, permissionKeys }. Router-level auth applies to what follows. */
const walk = (router, prefix, inheritedLogin, out) => {
  let login = inheritedLogin;
  for (const layer of router.stack || []) {
    if (layer.route) {
      const handles = layer.route.stack.map((l) => l.handle);
      const signedIn = login || handles.some(isLogin);
      const keys = handles.map((h) => h.permissionKey).filter(Boolean);
      for (const method of Object.keys(layer.route.methods)) {
        out.push({ method: method.toUpperCase(), path: prefix + layer.route.path, signedIn, permissionKeys: keys });
      }
    } else if (isLogin(layer.handle)) {
      login = true;
    } else if (layer.handle && layer.handle.stack) {
      const sub = layer.regexp && layer.regexp.source !== "^\\/?(?=\\/|$)" ? String(layer.regexp.source).replace(/\\\//g, "/").replace(/^\^|\/\?\(\?=\/\|\$\)$/g, "").replace(/\(\?:\(\[\^\/\]\+\?\)\)/g, ":param") : "";
      walk(layer.handle, prefix + sub, login, out);
    }
  }
  return out;
};

const ALL = (() => {
  const out = [];
  for (const [mount, router] of mountedRouters()) walk(router, mount, false, out);
  return out;
})();

// Deliberately public: signing in, and the public HBA website (catalog, order form, visit counts, new-arrival emails).
const PUBLIC = new Set([
  "POST /auth/login",
  "POST /auth/refresh",
  "POST /auth/logout",
  "GET /products/hba/public-catalog",
  "GET /products/hba/site-config",
  "POST /products/hba/submit-order",
  "POST /hba-analytics/track",
  "POST /hba-analytics/new-arrival-subscribe",
]);

// Writes allowed with "view": marking your own notifications read, and a barcode search sent as POST.
const VIEW_WRITES = new Set([
  "PATCH /customer-service/notifications/read-all",
  "PATCH /customer-service/notifications/:notifId/read",
  "POST /whatnot/search-barcode",
  // Checkpoint 3: a preview of giving or taking back a role; it computes the difference and saves nothing.
  "POST /api/users/:id/access/preview",
]);

test("the inventory found the routers (sanity check)", () => {
  assert.ok(ALL.length > 300, `only ${ALL.length} routes found`);
  for (const p of ["POST /ebayAPI/updateQuantity", "POST /logs/addLog", "PUT /api/users/:id", "POST /tiktok/fulfillment/scan-item"]) {
    assert.ok(ALL.some((r) => `${r.method} ${r.path}` === p), `${p} is in the list`);
  }
  assert.ok(ALL.some((r) => r.path.startsWith("/api/purchasing/")), "Purchasing routes are in the list");
  assert.ok(ALL.some((r) => r.path.startsWith("/api/opex/")), "Operating Expenses routes are in the list");
});

test("every route needs a login, except the sign-in routes and the public website", () => {
  const open = ALL.filter((r) => !r.signedIn).map((r) => `${r.method} ${r.path}`);
  const unexpected = open.filter((k) => !PUBLIC.has(k));
  assert.deepEqual(unexpected, [], `routes without a login check:\n${unexpected.join("\n")}`);
  const stale = [...PUBLIC].filter((k) => !open.includes(k));
  assert.deepEqual(stale, [], "every route on the public list exists and is still public");
});

test("no route that changes data is guarded only by a view permission", () => {
  const loose = ALL.filter(
    (r) =>
      ["POST", "PUT", "PATCH", "DELETE"].includes(r.method) &&
      r.permissionKeys.length > 0 &&
      r.permissionKeys.every((k) => k.endsWith(".view"))
  ).map((r) => `${r.method} ${r.path}`);
  const unexpected = loose.filter((k) => !VIEW_WRITES.has(k));
  assert.deepEqual(unexpected, [], `writes that need only view:\n${unexpected.join("\n")}`);
});
