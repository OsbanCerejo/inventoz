"use strict";

// Screens and permissions (docs/permissions/SCREENS-AND-PERMISSIONS.md):
// - step 1: the list a screen loads first opens with the screen's own permission (Packing, the fulfillment and
//   sorting screens, the checklists, Purchasing tabs, the Users list for Purchasing settings), and the product
//   lookup for Packing and Marketplace Orders leaves out the money columns;
// - step 3: the screen map is current with the frontend's code, every screen has a name, every request it makes has
//   a route rule; which screens each permission is used on, and which screens a set of permissions opens;
// - Purchasing: only the two list routes let the new rule decide for switched people; the others still check the tick.

require("../support/env");
const { legacyRoutes } = require("../support/legacyRoutes");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, call } = require("./helpers");
const catalog = require("../../core/access/catalog");
const routePolicies = require("../../core/access/routePolicies");
const { effectiveAccess, decideRoute } = require("../../core/access/engine");
const screens = require("../../core/access/screens");
const MAP = require("../../core/access/screenMap.json");
const purchasingAccess = require("../../modules/purchasing/shared/access");
const { STARTER_ROLES } = require("../../migrations/20261213_security_030_access_review");
const { MOVE } = require("../../migrations/20261214_security_050_permission_jobs");

const TYPESCRIPT = path.join(__dirname, "..", "..", "..", "frontend", "inventory-helper", "node_modules", "typescript");
const frontendInstalled = fs.existsSync(TYPESCRIPT);

let db;
let app;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/products", require("../../routes/Products"));
  });
});
after(async () => {
  if (app) await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

/** What these permissions give (with what they need), as a switched person who isn't the owner. */
const holding = (keys) => {
  const access = effectiveAccess({ isOwner: false, roles: [{ id: 1, permissions: keys.map((key) => ({ key })) }], exceptions: [] }, Date.now());
  return { access, who: { signedIn: true, isOwner: false, allowed: access.allowed } };
};
const opens = (keys, route) => {
  const policy = routePolicies.get(route);
  assert.ok(policy, `${route} has a rule`);
  return decideRoute(policy, holding(keys).who).allow;
};
const starterRole = (name) => {
  const role = STARTER_ROLES.find((r) => r.name === name);
  return [...new Set(role.permissions.map((k) => MOVE[k] || k))];
};

test("the screen map is current with the frontend's code", { skip: !frontendInstalled && "the frontend's packages aren't installed here" }, () => {
  const { build, serialize } = require("../../scripts/access/screen-map");
  const fresh = JSON.parse(serialize(build()));
  assert.deepEqual(fresh, JSON.parse(JSON.stringify(MAP)), "run: node scripts/access/screen-map.js, and commit core/access/screenMap.json");
});

test("every screen has a plain name, and every request a screen makes has a route rule", () => {
  assert.ok(MAP.screens.length >= 40, `screens: ${MAP.screens.length}`);
  assert.deepEqual(MAP.screens.filter((s) => !s.name).map((s) => s.id), []);
  assert.deepEqual(MAP.noRule, [], "a request with no route rule is refused for switched people");
  for (const s of MAP.screens) {
    for (const r of s.routes) assert.ok(routePolicies.get(r), `${s.id}: ${r} has a rule`);
    for (const r of s.loads) assert.ok(s.routes.includes(r), `${s.id}: ${r} is one of its routes`);
  }
  const ids = MAP.screens.map((s) => s.id);
  for (const id of ["/products", "/orders/packingMode", "/tiktok-fulfillment", "/purchasing/invoices", "/expenses/list", "/users"]) assert.ok(ids.includes(id), id);
});

test("step 1: the list a screen loads first opens with the screen's own permission", () => {
  // Packing and Marketplace Orders: the product lookup (no money columns) and the order lookup.
  for (const route of ["GET /products/lookup", "GET /orders/order/:orderNumber"]) assert.equal(opens(["packing.scans.record"], route), true, route);
  assert.equal(opens(["packing.scans.record"], "GET /products/"), false, "the full product list still needs See products");
  assert.equal(opens(["orders.marketplace.view"], "GET /products/lookup"), true);
  assert.equal(opens(["checklist.daily.use"], "GET /products/lookup"), false);
  // Fulfillment, sorting and sales analytics: the shows lists.
  for (const key of ["fulfillment.shipments.scan", "reports.sorting.view", "reports.sales.view", "shows.live.run"]) {
    for (const route of ["GET /tiktok/shows", "GET /whatnot/shows"]) assert.equal(opens([key], route), true, `${key}: ${route}`);
  }
  assert.equal(opens(["reports.packing.view"], "GET /tiktok/shows"), false);
  // The checklists, brands for sales analytics.
  assert.equal(opens(["checklist.daily.use"], "GET /products/checklist"), true);
  assert.equal(opens(["reports.sales.view"], "GET /brands/"), true);
  // Purchasing: the vendor and invoice lists open with any Purchasing job that shows them.
  for (const key of ["purchasing.invoices.view", "purchasing.payments.view", "purchasing.receiving.receive", "purchasing.corrections.make", "purchasing.settings.manage"]) {
    assert.equal(opens([key], "GET /api/purchasing/vendors/"), true, `${key}: vendors list`);
  }
  assert.equal(opens(["purchasing.invoices.view"], "GET /api/purchasing/invoices"), true);
  assert.equal(opens(["purchasing.receiving.receive"], "GET /api/purchasing/invoices"), false);
  // Purchasing settings lists people to choose from.
  assert.equal(opens(["purchasing.settings.manage"], "GET /api/users/"), true);
  // The four roles the report said not to switch before step 1: their first lists open.
  const firstLists = {
    Packer: ["GET /products/lookup", "GET /orders/order/:orderNumber", "GET /tiktok/shows", "GET /whatnot/shows"],
    Sorter: ["GET /tiktok/shows", "GET /whatnot/shows"],
    "Warehouse Lead": ["GET /products/", "GET /products/checklist", "GET /tiktok/shows", "GET /whatnot/shows"],
    "Reports Viewer": ["GET /tiktok/shows", "GET /whatnot/shows"],
  };
  for (const [name, routes] of Object.entries(firstLists)) {
    for (const route of routes) assert.equal(opens(starterRole(name), route), true, `${name}: ${route}`);
  }
});

test("step 1: the product lookup leaves out the money columns", async () => {
  await db.Products.create({ sku: "LK-1", brand: "Test House", itemName: "Lookup", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", isActive: true, averagePrice: 12.5, retailPrice: 30 });
  const packer = await createUser(db, { role: "listing", name: "Pat Packer" });
  await grant(db, packer.user, ["products.view"]);
  const res = await call(app, "GET", "/products/lookup", { token: packer.token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = res.body.find((p) => p.sku === "LK-1");
  assert.ok(row, "the product is listed");
  assert.equal(row.itemName, "Lookup");
  for (const hidden of ["averagePrice", "retailPrice", "hbaPrice", "lastPriceUpdate"]) assert.equal(hidden in row, false, `${hidden} is left out`);
  const nobody = await createUser(db, { role: "listing", name: "No Ticks" });
  assert.equal((await call(app, "GET", "/products/lookup", { token: nobody.token })).status, 403, "today's products tick still decides");
});

test("step 3: which screens each permission is used on", () => {
  const on = (key) => screens.usedOn(key).map((s) => s.id);
  assert.ok(on("products.catalog.view").includes("/products"));
  assert.ok(screens.usedOn("products.catalog.view").find((s) => s.id === "/products").menu, "it puts Products in the menu");
  assert.ok(on("packing.scans.record").includes("/orders/packingMode"));
  assert.ok(on("fulfillment.shipments.scan").includes("/tiktok-fulfillment"));
  assert.ok(on("purchasing.invoices.view").includes("/purchasing/invoices"));
  assert.ok(on("access.users.view").includes("/users"));
  assert.deepEqual(on("data.costs.view"), [], "the money columns are checked field by field only from checkpoint 5");
  for (const e of catalog.ALL) for (const s of screens.usedOn(e.key)) assert.ok(s.name, `${e.key}: ${s.id} has a name`);
});

test("step 3: the screens a set of permissions opens", () => {
  const byId = (list) => new Map(list.map((s) => [s.id, s]));
  const packer = byId(screens.screensFor(holding(starterRole("Packer")).access));
  assert.equal(packer.get("/orders/packingMode").status, "opens");
  assert.equal(packer.get("/daily-checklist").status, "opens");
  assert.equal(packer.get("/products").status, "notInMenu");
  assert.deepEqual(packer.get("/products").menuMissing, ["products.catalog.view"]);
  assert.equal(packer.get("/audit-log").status, "admin");
  assert.ok(["opens", "partly"].includes(packer.get("/tiktok-fulfillment").status));
  const closed = packer.get("/tiktok-fulfillment").closed;
  assert.ok(closed.every((c) => c.needs.length > 0), "each closed part says what it needs");
  assert.ok(!closed.some((c) => c.route === "GET /tiktok/shows"), "the shows list opens");
  // A Purchasing tab: a setting shows it; with nothing it loads allowed, nothing there is theirs.
  assert.equal(packer.get("/purchasing/invoices").status, "noAccess");
  assert.equal(packer.get("/purchasing/invoices").menuRule, "Purchasing settings decide who sees this tab");
  // Edit Product opens from a product's Edit button.
  const listing = byId(screens.screensFor(holding(starterRole("Listing Specialist")).access));
  assert.match(listing.get("/editProduct").menuRule, /Edit button/);
  assert.notEqual(listing.get("/editProduct").status, "notInMenu");
  // The owner opens everything.
  const owner = screens.screensFor({ isOwner: true, allowed: new Set() });
  assert.deepEqual(owner.filter((s) => s.status !== "opens").map((s) => s.id), []);
});

test("Purchasing: only the vendor and invoice lists let the new rule decide; elsewhere the tick is still checked", async () => {
  const decides = legacyRoutes()
    .filter((r) => r.today.purchasing.some((g) => g.ruleDecides))
    .map((r) => r.key)
    .sort();
  assert.deepEqual(decides, ["GET /api/purchasing/invoices", "GET /api/purchasing/vendors/"]);

  const person = await createUser(db, { role: "listing", name: "Ina Invoices" });
  const flags = { requireArea: () => (req, res, next) => next() };
  const run = (opts, req) =>
    new Promise((resolve, reject) => {
      const res = { status: (code) => ({ json: (body) => resolve({ code, body }) }) };
      purchasingAccess.guard(flags, opts)(req, res, (error) => (error ? reject(error) : resolve({ code: "next" })));
    });
  const opts = { area: "invoices", need: "read", resource: "payments", action: "view" };
  const decided = { user: { id: person.user.id, role: "listing" }, accessEnforced: { enforced: true, allow: true } };
  assert.deepEqual(await run({ ...opts, ruleDecides: true }, decided), { code: "next" }, "the rule let them in: the tick steps aside");
  assert.equal((await run(opts, decided)).code, 403, "without ruleDecides the tick is still checked");
  const notSwitched = { user: { id: person.user.id, role: "listing" } };
  assert.equal((await run({ ...opts, ruleDecides: true }, notSwitched)).code, 403, "not switched: today's tick decides");
});
