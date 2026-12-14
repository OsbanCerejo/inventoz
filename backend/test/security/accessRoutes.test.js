"use strict";

// Checkpoint 2: every route of the server has an access policy (docs/permissions/PERMISSIONS-DESIGN.md section 13,
// rule 1), read from an app mounted like index.js, every method separately, routers inside routers and routes added in
// loops included. Also:
// - no policy names a route that doesn't exist, or a permission that doesn't exist;
// - each policy's `today` is exactly what today's code checks (read from the code: login, ticks, admins-only,
//   Purchasing guards, Operating Expenses levels), so the review compares against the truth;
// - a handler with its own checks inside declares them (todayInline, conditions, record rule or fields);
// - the public and service lists are explicit and short;
// - the route finder used by shadow mode sends every route's address back to that same route, HEAD to GET, and sees a
//   route added after start.
// The running server repeats the coverage check on the owner's page (unmapped and stale routes), which also covers
// anything index.js mounts in a way this file doesn't read.

require("../support/env");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { legacyRoutes } = require("../support/legacyRoutes");
const routePolicies = require("../../core/access/routePolicies");
const catalog = require("../../core/access/catalog");
const { formatToday } = require("../../core/access/rules");
const { findRoute, sampleUrl, createRouteIndex, listRoutes } = require("../../core/access/routeTable");

const ROUTES = legacyRoutes();
const KEYS = ROUTES.map((r) => r.key);

test("the app was read in full (sanity check)", () => {
  assert.ok(ROUTES.length > 430, `only ${ROUTES.length} routes found`);
  for (const k of ["GET /health", "OPTIONS *", "POST /auth/login", "GET /api/purchasing/vendors/", "GET /api/opex/me", "GET /api/access/overview", "POST /tiktok/fulfillment/scan-item"]) {
    assert.ok(KEYS.includes(k), `${k} is in the list`);
  }
  assert.equal(new Set(KEYS).size, KEYS.length, "one entry per method and path");
});

test("every route has a policy, and every policy has a route", () => {
  const unmapped = KEYS.filter((k) => !routePolicies.POLICIES.has(k));
  assert.deepEqual(unmapped, [], `routes without a policy (add them to core/access/routePolicies.js):\n${unmapped.join("\n")}`);
  const stale = [...routePolicies.POLICIES.keys()].filter((k) => !KEYS.includes(k));
  assert.deepEqual(stale, [], `policies for routes that don't exist:\n${stale.join("\n")}`);
});

test("every policy is well formed and names only real permissions", () => {
  for (const p of routePolicies.POLICIES.values()) {
    assert.ok(routePolicies.KINDS.includes(p.kind), `${p.key}: kind`);
    if (p.kind === "permission") assert.ok(p.need.length + p.anyOf.length > 0, `${p.key}: a permission route names at least one permission`);
    else assert.equal(p.need.length + p.anyOf.length, 0, `${p.key}: only permission routes name permissions`);
    const named = [...routePolicies.keysOf(p), ...p.fields.flatMap((f) => [...f.need, ...f.anyOf])];
    for (const k of named) assert.ok(catalog.has(k), `${p.key} names ${k}, which is in the list`);
    for (const s of p.switches) assert.ok(["read", "write"].includes(s.need), `${p.key}: switch level`);
    for (const c of p.conditions) assert.ok(c.id && c.note && c.need.length + c.anyOf.length > 0, `${p.key}: condition ${c.id}`);
    if (p.kind !== "public" && p.kind !== "service") assert.notEqual(p.today, "public", `${p.key}: open today but not in the new rules`);
  }
  const used = new Set();
  for (const p of routePolicies.POLICIES.values()) for (const k of routePolicies.keysOf(p)) used.add(k);
  const unused = catalog.ALL.filter((e) => !catalog.isDataPermission(e.key) && !used.has(e.key)).map((e) => e.key);
  assert.deepEqual(unused, [], "every permission outside Sensitive information opens at least one route");
});

test("each policy says exactly what today's code checks", () => {
  const wrong = ROUTES.filter((r) => routePolicies.get(r.key) && routePolicies.get(r.key).today !== formatToday(r.today)).map(
    (r) => `${r.key}: policy says "${routePolicies.get(r.key).today}", code checks "${formatToday(r.today)}"`
  );
  assert.deepEqual(wrong, [], wrong.join("\n"));
});

test("a handler with checks of its own declares them", () => {
  const silent = ROUTES.filter((r) => r.today.inline)
    .map((r) => routePolicies.get(r.key))
    .filter((p) => p && !p.todayInline && !p.conditions.length && !p.resource && !p.fields.length)
    .map((p) => p.key);
  assert.deepEqual(silent, [], `routes whose handler checks access itself, without a declared rule:\n${silent.join("\n")}`);
});

test("the public and service routes are exactly these", () => {
  const open = [...routePolicies.POLICIES.values()].filter((p) => p.kind === "public" || p.kind === "service").map((p) => `${p.kind} ${p.key}`).sort();
  assert.deepEqual(open, [
    "public GET /",
    "public GET /hba-site",
    "public GET /hba-site/*",
    "public GET /products/hba/public-catalog",
    "public GET /products/hba/site-config",
    "public POST /auth/login",
    "public POST /auth/logout",
    "public POST /auth/refresh",
    "public POST /hba-analytics/new-arrival-subscribe",
    "public POST /hba-analytics/track",
    "public POST /products/hba/submit-order",
    "service GET /health",
    "service GET /meta/version",
    "service GET /test-cors",
    "service OPTIONS *",
  ]);
  const signedIn = [...routePolicies.POLICIES.values()].filter((p) => p.kind === "signedIn").map((p) => p.key);
  assert.ok(signedIn.every((k) => k.includes("/auth/") || k === "POST /logs/addLog" || k === "GET /api/purchasing/features"), signedIn.join(", "));
});

test("the route finder sends every route's address back to that route", () => {
  const app = ROUTES[0].app;
  const index = createRouteIndex(app);
  const wrong = [];
  for (const r of ROUTES) {
    const method = r.method === "ALL" ? "GET" : r.method;
    const key = index.keyFor(method, sampleUrl(r.path));
    if (key !== r.key) wrong.push(`${r.key} -> ${key}`);
  }
  assert.deepEqual(wrong, [], wrong.join("\n"));
  assert.equal(index.keyFor("HEAD", "/health"), "GET /health", "HEAD uses the GET route, as Express does");
  assert.equal(index.keyFor("GET", "/no/such/page"), null);
  assert.equal(index.keyFor("GET", "/products/list?x=1"), "GET /products/list", "query strings are ignored");
});

test("the route finder sees routes added after start and nested routers", () => {
  const app = express();
  const inner = express.Router();
  inner.get("/:id/things", (req, res) => res.end());
  const outer = express.Router();
  outer.use("/inner", inner);
  app.use("/outer", outer);
  const index = createRouteIndex(app);
  assert.equal(index.keyFor("GET", "/outer/inner/5/things"), "GET /outer/inner/:id/things");
  for (const area of ["a", "b"]) app.post(`/loop/${area}`, (req, res) => res.end());
  assert.equal(index.keyFor("POST", "/loop/b"), "POST /loop/b", "a route registered later is found");
  assert.deepEqual(listRoutes(app).map((r) => r.key), ["GET /outer/inner/:id/things", "POST /loop/a", "POST /loop/b"]);
  assert.ok(findRoute(app, "POST", "/loop/a"));
});
