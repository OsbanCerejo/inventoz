"use strict";

// Checkpoint 2: the permission list and the new access check, without a database.
// - the list is consistent (keys, kinds, dependencies, owner-controlled), and the starter roles name only real keys;
// - "never allow" beats roles and "also allow"; a denied dependency turns off what needs it, and says so;
// - dependencies are never added for you; temporary roles and exceptions start and stop on time, and the engine says
//   when its answer can change next (so a cached answer can't outlive an end date);
// - the owner holds everything; owner-controlled permissions count only when the owner gave them;
// - routes: public, signed in, owner, all-of, any-of, conditions read from the request, area switches.

require("../support/env");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../../core/access/catalog");
const routePolicies = require("../../core/access/routePolicies");
const { effectiveAccess, decideRoute } = require("../../core/access/engine");
const { passes, parse, formatToday } = require("../../core/access/rules");
const migration = require("../../migrations/20261213_security_030_access_review");
const jobsMigration = require("../../migrations/20261214_security_050_permission_jobs");

const T0 = Date.parse("2026-12-14T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const role = (name, keys, extra = {}) => ({ roleId: name.length, name, permissions: keys.map((key) => ({ key, addedBy: null })), ...extra });
const ex = (id, key, effect, extra = {}) => ({ id, key, effect, reason: "test", ...extra });

test("the permission list is consistent", () => {
  const keys = catalog.ALL.map((e) => e.key);
  assert.equal(new Set(keys).size, keys.length, "keys are unique");
  for (const e of catalog.ALL) {
    assert.match(e.key, /^[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*$/, `${e.key} is module.feature.action`);
    assert.ok(catalog.CATEGORIES.includes(e.category), `${e.key} has a known kind`);
    assert.ok(catalog.MODULES[e.module], `${e.key} belongs to a known module`);
    assert.ok(e.label && e.label.length > 3, `${e.key} has a label`);
    for (const d of e.requires) {
      assert.ok(catalog.has(d), `${e.key} needs ${d}, which exists`);
      assert.notEqual(d, e.key, `${e.key} doesn't need itself`);
    }
  }
  // No dependency loops.
  const visiting = new Set();
  const done = new Set();
  const visit = (k) => {
    if (done.has(k)) return;
    assert.ok(!visiting.has(k), `dependency loop through ${k}`);
    visiting.add(k);
    catalog.get(k).requires.forEach(visit);
    visiting.delete(k);
    done.add(k);
  };
  keys.forEach(visit);
  // Operating Expenses is owner-controlled (section 10); edit needs view by default.
  for (const k of ["opex.expenses.view", "opex.expenses.edit", "opex.access.manage"]) assert.equal(catalog.get(k).ownerControlled, true, k);
  assert.deepEqual(catalog.get("products.catalog.edit").requires, ["products.catalog.view"]);
  assert.deepEqual(catalog.get("data.profit.view").requires, ["data.costs.view", "data.revenue.view"]);
  assert.match(catalog.VERSION, /^[0-9a-f]{12}$/);
});

test("permissions are jobs: each old permission sits in exactly one job, and the database change moves to real ones", () => {
  const parts = catalog.ALL.flatMap((e) => e.includes);
  assert.deepEqual(parts.filter((k, i) => parts.indexOf(k) !== i), [], "no old permission in two jobs");
  for (const [old, [label, job]] of Object.entries(catalog.RETIRED)) {
    assert.ok(!catalog.has(old), `${old} is retired, not in the list`);
    assert.ok(label, old);
    assert.ok(catalog.get(job).includes.includes(old), `${old} is listed in ${job}`);
    assert.equal(jobsMigration.MOVE[old], job, `the database change moves ${old} to ${job}`);
  }
  for (const k of Object.keys(jobsMigration.MOVE)) assert.ok(catalog.retired(k), `${k} moved by the database change is retired`);
  assert.equal(catalog.jobOf("tiktok.shows.view"), "shows.live.run");
  assert.equal(catalog.jobOf("products.catalog.view"), "products.catalog.view");
  assert.equal(catalog.jobOf("nonsense.key.here"), null);
  assert.equal(catalog.labelOf("whatnot.shipments.scan"), `Scan Whatnot shipments (now part of "Scan shipments")`);
  const labels = catalog.ALL.map((e) => e.label);
  assert.deepEqual(labels.filter((l, i) => labels.indexOf(l) !== i), [], "no two permissions with the same name");
});

test("the starter roles are the 13 of the design and, moved to jobs, name only real permissions", () => {
  const names = migration.STARTER_ROLES.map((r) => r.name);
  assert.deepEqual(names, [
    "Owner", "Operations Manager", "Warehouse Lead", "Receiving Employee", "Packer", "Sorter", "Listing Specialist",
    "Purchasing Manager", "Accounts", "Customer Service", "Live Show Host", "Reports Viewer", "No Access",
  ]);
  for (const r of migration.STARTER_ROLES) {
    const unknown = r.permissions.map((k) => jobsMigration.MOVE[k] || k).filter((k) => !catalog.has(k));
    assert.deepEqual(unknown, [], `${r.name} names only real permissions`);
    const ownerOnly = r.permissions.map((k) => jobsMigration.MOVE[k] || k).filter((k) => catalog.get(k).ownerControlled);
    assert.deepEqual(ownerOnly, [], `${r.name} holds no owner-controlled permission (only the owner gives those)`);
  }
  const owner = migration.STARTER_ROLES[0];
  assert.equal(owner.assignable, false);
  assert.deepEqual(owner.permissions, []);
  assert.deepEqual(migration.STARTER_ROLES[12].permissions, [], "No Access is empty");
});

test("roles add up; never allow beats roles and also allow", () => {
  const access = effectiveAccess(
    {
      roles: [role("Packer", ["fulfillment.shipments.scan", "packing.scans.record"]), role("Viewer", ["products.catalog.view"])],
      exceptions: [ex(1, "products.catalog.edit", "allow"), ex(2, "packing.scans.record", "deny"), ex(3, "products.catalog.edit", "deny")],
    },
    T0
  );
  assert.ok(access.allowed.has("fulfillment.shipments.scan"));
  assert.ok(access.allowed.has("products.catalog.view"));
  assert.ok(!access.allowed.has("packing.scans.record"), "denied even though a role gives it");
  assert.ok(!access.allowed.has("products.catalog.edit"), "denied even though also allowed");
  assert.deepEqual(access.sources.get("packing.scans.record"), { roles: [{ roleId: 6, name: "Packer" }], allow: [], deny: [2] });
});

test("a denied dependency turns off what needs it, and is reported; a dependency is never added for you", () => {
  const denied = effectiveAccess({ roles: [role("Editor", ["products.catalog.view", "products.catalog.edit", "products.stock.adjust"])], exceptions: [ex(9, "products.catalog.view", "deny")] }, T0);
  assert.ok(!denied.allowed.has("products.catalog.view"));
  assert.ok(!denied.allowed.has("products.catalog.edit"), "edit needs view, which is denied");
  assert.ok(!denied.allowed.has("products.stock.adjust"));
  assert.deepEqual(
    denied.conflicts.filter((c) => c.key === "products.catalog.edit"),
    [{ key: "products.catalog.edit", kind: "dependencyDenied", needs: ["products.catalog.view"] }]
  );
  const missing = effectiveAccess({ roles: [role("Half", ["products.catalog.edit"])], exceptions: [] }, T0);
  assert.equal(missing.allowed.size, 0, "view is not added for you");
  assert.deepEqual(missing.conflicts, [{ key: "products.catalog.edit", kind: "dependencyMissing", needs: ["products.catalog.view"] }]);
  // Chains: profit needs costs and revenue.
  const chain = effectiveAccess({ roles: [role("Money", ["data.profit.view", "data.costs.view", "data.revenue.view"])], exceptions: [ex(4, "data.revenue.view", "deny")] }, T0);
  assert.ok(chain.allowed.has("data.costs.view"));
  assert.ok(!chain.allowed.has("data.profit.view"));
});

test("temporary roles and exceptions start and stop on time, and the next change time is given", () => {
  const config = {
    roles: [role("Cover", ["inbound.shipments.receive"], { expiresAt: new Date(T0 + 2 * HOUR).toISOString() })],
    exceptions: [
      ex(1, "products.catalog.view", "allow", { startsAt: new Date(T0 + HOUR).toISOString() }),
      ex(2, "inbound.shipments.receive", "deny", { expiresAt: new Date(T0 + 30 * 60 * 1000).toISOString() }),
      ex(3, "packing.scans.record", "allow", { revokedAt: new Date(T0 - HOUR).toISOString() }),
    ],
  };
  const now = effectiveAccess(config, T0);
  assert.deepEqual([...now.allowed].sort(), []);
  assert.equal(now.validUntil, T0 + 30 * 60 * 1000, "the deny ends first");
  const later = effectiveAccess(config, T0 + 45 * 60 * 1000);
  assert.deepEqual([...later.allowed].sort(), ["inbound.shipments.receive"]);
  assert.equal(later.validUntil, T0 + HOUR);
  const after = effectiveAccess(config, T0 + 90 * 60 * 1000);
  assert.deepEqual([...after.allowed].sort(), ["inbound.shipments.receive", "products.catalog.view"]);
  const end = effectiveAccess(config, T0 + 2 * HOUR);
  assert.deepEqual([...end.allowed].sort(), ["products.catalog.view"], "the role ended exactly at its end time");
  assert.equal(end.validUntil, null);
});

test("the owner holds everything; owner-controlled permissions count only when the owner gave them", () => {
  const owner = effectiveAccess({ isOwner: true, roles: [], exceptions: [ex(1, "opex.expenses.view", "deny")] }, T0);
  assert.equal(owner.allowed.size, catalog.ALL.length);
  const OWNER = 7;
  const byAdmin = effectiveAccess({ ownerUserId: OWNER, roles: [], exceptions: [ex(1, "opex.expenses.view", "allow", { createdBy: 8 })] }, T0);
  assert.ok(!byAdmin.allowed.has("opex.expenses.view"));
  assert.deepEqual(byAdmin.conflicts, [{ key: "opex.expenses.view", kind: "ownerControlled", needs: [] }]);
  const byOwner = effectiveAccess({ ownerUserId: OWNER, roles: [], exceptions: [ex(1, "opex.expenses.view", "allow", { createdBy: OWNER })] }, T0);
  assert.ok(byOwner.allowed.has("opex.expenses.view"));
  const inRole = (addedBy, assignedBy) =>
    effectiveAccess({ ownerUserId: OWNER, roles: [{ roleId: 1, name: "Money", permissions: [{ key: "opex.expenses.view", addedBy }], assignedBy }], exceptions: [] }, T0).allowed.has("opex.expenses.view");
  assert.equal(inRole(OWNER, OWNER), true);
  assert.equal(inRole(8, OWNER), false, "added to the role by someone else");
  assert.equal(inRole(OWNER, 8), false, "role given by someone else");
  const unknown = effectiveAccess({ roles: [role("Old", ["products.gone.view"])], exceptions: [] }, T0);
  assert.equal(unknown.allowed.size, 0, "an unknown key grants nothing");
  assert.equal(unknown.conflicts[0].kind, "unknownPermission");
});

test("route decisions: kinds, all-of, any-of, request conditions, switches, record rules", () => {
  const who = (keys, extra = {}) => ({ signedIn: true, isOwner: false, allowed: new Set(keys), ...extra });
  const get = (key) => routePolicies.get(key);
  assert.equal(decideRoute(get("POST /auth/login"), null).allow, true);
  assert.equal(decideRoute(get("GET /health"), null).allow, true);
  assert.equal(decideRoute(get("GET /auth/me"), null).reason, "notSignedIn");
  assert.equal(decideRoute(get("GET /auth/me"), who([])).allow, true);
  assert.equal(decideRoute(get("GET /api/access/overview"), who(catalog.ALL.map((e) => e.key))).allow, false, "owner-only routes: no permission is enough");
  assert.equal(decideRoute(get("GET /api/access/overview"), who([], { isOwner: true })).allow, true);

  const both = get("POST /invoice-tracker/:id/mark-paid");
  assert.deepEqual(both.need, ["invoiceTracker.invoices.edit", "purchasing.payments.record"]);
  assert.deepEqual(decideRoute(both, who(["invoiceTracker.invoices.edit"])).missing, ["purchasing.payments.record"]);
  assert.equal(decideRoute(both, who(both.need)).allow, true);

  // Any-of: the brand list opens with seeing products, editing them, or the sales analytics that pick a brand.
  const either = get("GET /brands/");
  assert.equal(decideRoute(either, who([])).allow, false);
  assert.equal(decideRoute(either, who(["products.catalog.edit"])).allow, true);
  assert.equal(decideRoute(either, who(["reports.sales.view"])).allow, true);

  // A condition told from the request (made up here: since the jobs, resolving a ticket is part of working it).
  const status = {
    kind: "permission", need: ["customerService.tickets.work"], anyOf: [], switches: [], fields: [], resource: { rule: "customerService.ticketScope" },
    conditions: [
      { id: "close", need: ["customerService.tickets.supervise"], anyOf: [], when: (req) => req.body.status === "closed" },
      { id: "reopen", need: ["customerService.tickets.work"], anyOf: [], when: null },
    ],
  };
  const worker = who(["customerService.tickets.work"]);
  assert.equal(decideRoute(status, worker, { req: { body: { status: "in_progress" } } }).allow, true);
  const closing = decideRoute(status, worker, { req: { body: { status: "closed" } } });
  assert.equal(closing.allow, false, "closing needs supervise");
  assert.deepEqual(closing.missing, ["customerService.tickets.supervise"]);
  assert.ok(closing.inAction.includes("customerService.ticketScope") && closing.inAction.includes("reopen"));

  const vendors = get("GET /api/purchasing/vendors/");
  assert.deepEqual(vendors.switches, [{ area: "vendors", need: "read" }]);
  const closed = decideRoute(vendors, who(["purchasing.vendors.view"]), { switchOpen: () => false });
  assert.equal(closed.reason, "switchClosed");
  assert.equal(decideRoute(vendors, who([], { isOwner: true }), { switchOpen: () => false }).allow, false, "switches apply to the owner too");
  assert.equal(decideRoute(vendors, who(["purchasing.vendors.view"]), { switchOpen: () => true }).allow, true);
});

test("today's rules: tick, admin, owner, Purchasing areas, Operating Expenses levels", () => {
  const person = (extra = {}) => ({ active: true, admin: false, owner: false, ticks: new Set(), opexLevel: null, purchasing: new Map(), ...extra });
  assert.equal(passes("tick:products.view", person({ ticks: new Set(["products.view"]) })), true);
  assert.equal(passes("tick:products.view", person()), false);
  assert.equal(passes("tick:products.view", person({ admin: true })), true, "admins pass every tick today");
  assert.equal(passes("tick:products.view", person({ admin: true, active: false })), false, "turned-off accounts get nothing");
  assert.equal(passes("admin|tick:brands.edit", person({ ticks: new Set(["brands.edit"]) })), true);
  assert.equal(passes("owner", person({ admin: true })), false);
  const pur = person({ ticks: new Set(["vendors.view"]), purchasing: new Map([["vendors/read", true]]) });
  assert.equal(passes("pur:vendors/read/vendors.view", pur), true);
  assert.equal(passes("pur:vendors/write/vendors.edit", pur), false);
  assert.equal(passes("opex:edit", person({ opexLevel: "view" })), false);
  assert.equal(passes("opex:edit", person({ opexLevel: "owner" })), true);
  assert.throws(() => parse("nonsense:x"), /Unknown access rule/);
  assert.equal(formatToday({ signedIn: true, admin: true, ticks: [], purchasing: [{ area: "corrections", need: "read", tick: null }], opex: null }), "admin+pur:corrections/read");
  assert.equal(formatToday({ signedIn: false, admin: false, ticks: [], purchasing: [], opex: null }), "public");
});

test("shadow mode reads today's answer: every kind of refusal counts as refused, server errors are left out", () => {
  const { classifyOld } = require("../../core/access/shadow");
  const cases = [
    [200, {}, "allow"],
    [201, null, "allow"],
    [404, { error: "Not found" }, "allow"], // the route let them in; the record just isn't there
    [400, { error: "Missing field" }, "allow"],
    [401, { error: "Please sign in" }, "deny"],
    [403, { error: "Access denied. listing role does not have create permission for products" }, "deny"], // ticks
    [403, { error: "Access denied. Admin privileges required." }, "deny"], // admins-only routers
    [403, { error: "You don't have permission for this.", code: "forbidden" }, "deny"], // Purchasing
    [404, { error: "Not available", code: "area_off" }, "deny"], // Purchasing area switched off
    [404, { error: "Not available", code: "not_in_audience" }, "deny"], // Purchasing area not open to them
    [403, { error: "Operating Expenses isn't available to you.", code: "no_access" }, "deny"], // Operating Expenses
    [403, { error: "View only", code: "view_only" }, "deny"],
    [403, { error: "Owner only", code: "owner_only" }, "deny"],
    [403, { error: "Confirm", code: "mfa_recent_required" }, "securityRule"], // two-step rules are counted apart
    [500, { error: "Boom" }, "skip"],
    [503, { error: "Updating" }, "skip"],
    [429, { error: "Too many" }, "skip"],
  ];
  for (const [status, body, want] of cases) assert.equal(classifyOld(status, body).old, want, `${status} ${JSON.stringify(body)}`);
});
