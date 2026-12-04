"use strict";

// Vendor Master: create, search, duplicates, aliases, codes, optimistic updates, deactivation, profile, export,
// flags and permissions. Real MySQL, real Purchasing router.

const crypto = require("crypto");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const vendorsPublic = require("../../../modules/purchasing/vendors/public");

let db;
let app;
let admin;
let api;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await h.checkSchema(db);
  app = await h.mountApp();
});

beforeEach(async () => {
  await reset();
  admin = await h.makeAdmin(db);
  await h.setFlag(db, admin.user, "vendors", "write");
  api = h.client(app, admin);
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const create = (body) => api.post(h.V, body);

test("create needs only a name; status defaults to active; code is derived from the id; an event is written", async () => {
  const res = await create({ name: "  Northwind   Fragrance Supply " });
  assert.equal(res.status, 201);
  const vendor = res.body.vendor;
  assert.equal(vendor.name, "Northwind Fragrance Supply");
  assert.equal(vendor.normalizedName, "northwind fragrance supply");
  assert.equal(vendor.status, "active");
  assert.equal(vendor.vendorCode, `V${String(vendor.id).padStart(5, "0")}`);
  assert.equal(vendor.hasCustomCode, false);
  assert.equal(vendor.counts.invoices, 0);
  const [[row]] = await db.sequelize.query("SELECT vendorCode, createdBy FROM invoiceTrackerVendors WHERE id = :id", { replacements: { id: vendor.id } });
  assert.equal(row.vendorCode, null, "no stored code: the API derives it");
  assert.equal(row.createdBy, admin.user.id);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'vendor.created' AND vendorId = :id", { id: vendor.id }), 1);
});

test("create: prospective status, optional fields validated, unknown or sensitive fields refused", async () => {
  const ok = await create({
    name: "Cedar Row Wholesale",
    status: "prospective",
    legalName: "Cedar Row Wholesale LLC",
    categoryCode: "wholesaler",
    invoiceEmail: "AP@CedarRow.Example",
    website: "cedarrow.example",
    relationshipStartDate: "2026-03-01",
    preferredPaymentMethod: "ach",
    currency: "usd",
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.vendor.status, "prospective");
  assert.equal(ok.body.vendor.invoiceEmail, "AP@cedarrow.example");
  assert.equal(ok.body.vendor.currency, "USD");
  assert.equal(ok.body.vendor.relationshipStartDate, "2026-03-01");

  const cases = [
    [{ name: "" }, "required"],
    [{ name: "X".repeat(256) }, "too_long"],
    [{ name: "A1", status: "inactive" }, "invalid_field"],
    [{ name: "A2", categoryCode: "not_a_category" }, "unknown_category"],
    [{ name: "A3", invoiceEmail: "not-an-email" }, "invalid_email"],
    [{ name: "A4", relationshipStartDate: "2026-02-30" }, "invalid_date"],
    [{ name: "A5", taxId: "123456789" }, "use_tax_id_endpoint"],
    [{ name: "A6", surprise: 1 }, "unknown_field"],
    [{ name: "A7", preferredPaymentMethod: "bitcoin" }, "invalid_field"],
  ];
  for (const [body, code] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const res = await create(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
  }
});

test("duplicates: exact normalized name → 409 with the existing vendor; nothing is created", async () => {
  const first = (await create({ name: "Blue Harbor Imports" })).body.vendor;
  const res = await create({ name: "  BLUE   harbor imports " });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "duplicate_vendor");
  assert.equal(res.body.existing.id, first.id);
  assert.equal(res.body.existing.vendorCode, first.vendorCode);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM invoiceTrackerVendors"), 1);
});

test("duplicates: an alias match → 409 with the alias owner", async () => {
  const owner = (await create({ name: "Golden Mist Distribution", aliases: ["GMD Wholesale"] })).body.vendor;
  const res = await create({ name: "gmd wholesale" });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "duplicate_vendor");
  assert.equal(res.body.existing.id, owner.id);
  assert.equal(res.body.existing.matchedOn, "alias");
});

test("duplicates: similar names (punctuation, spacing, accents, legal suffixes) need confirmNotDuplicate", async () => {
  const a = (await create({ name: "Sea-Breeze Perfumes" })).body.vendor;
  const b = (await create({ name: "Café Lumière", confirmNotDuplicate: true })).body.vendor;
  const c = (await create({ name: "Atlas Scents Inc." })).body.vendor;

  for (const [name, expectedId] of [
    ["Sea Breeze Perfumes", a.id],
    ["SEABREEZE perfumes!", a.id],
    ["Cafe-Lumiere", b.id],
    ["Atlas Scents, LLC", c.id],
    ["Atlas Scents", c.id],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await create({ name });
    assert.equal(res.status, 409, name);
    assert.equal(res.body.code, "possible_duplicate", name);
    assert.deepEqual(res.body.possibleDuplicates.map((d) => d.id), [expectedId], name);
  }
  // The database collation ignores accents and case, so this is the same name (the unique key agrees).
  const accented = await create({ name: "CAFE LUMIERE", confirmNotDuplicate: true });
  assert.equal(accented.status, 409);
  assert.equal(accented.body.code, "duplicate_vendor");
  assert.equal(accented.body.existing.id, b.id);
  const forced = await create({ name: "Sea Breeze Perfumes", confirmNotDuplicate: true });
  assert.equal(forced.status, 201);
  // An unrelated name is not flagged.
  assert.equal((await create({ name: "Orchard Lane Supply" })).status, 201);

  const check = await api.get(`${h.V}/check-name?name=${encodeURIComponent("sea breeze PERFUMES")}`);
  assert.equal(check.status, 200);
  assert.equal(check.body.exact.id, forced.body.vendor.id);
  assert.deepEqual(check.body.possibleDuplicates.map((d) => d.id), [a.id]);
});

test("aliases: unique across vendors, never another vendor's name, never the vendor's own name; removable", async () => {
  const a = (await create({ name: "Amber Coast Trading" })).body.vendor;
  const b = (await create({ name: "Birch Valley Goods" })).body.vendor;
  const added = await api.post(`${h.V}/${a.id}/aliases`, { alias: "ACT  Fragrances" });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body.vendor.aliases.map((x) => x.alias), ["ACT Fragrances"]);

  const taken = await api.post(`${h.V}/${b.id}/aliases`, { alias: "act fragrances" });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.code, "alias_conflict");
  assert.equal(taken.body.existing.id, a.id);

  const otherName = await api.post(`${h.V}/${a.id}/aliases`, { alias: "BIRCH valley goods" });
  assert.equal(otherName.status, 409);
  assert.equal(otherName.body.code, "alias_conflict");

  const own = await api.post(`${h.V}/${a.id}/aliases`, { alias: "amber coast trading" });
  assert.equal(own.status, 400);
  assert.equal(own.body.code, "alias_is_name");

  const again = await api.post(`${h.V}/${a.id}/aliases`, { alias: "ACT Fragrances" });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "alias_exists");

  const aliasId = added.body.alias.id;
  const removed = await api.del(`${h.V}/${a.id}/aliases/${aliasId}`, { reason: "typo alias" });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.vendor.aliases, []);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM purchasingEvents WHERE action IN ('vendor.alias_added','vendor.alias_removed')"), 2);
});

test("vendor codes: custom codes are unique and may not look like another vendor's derived code", async () => {
  const a = (await create({ name: "Code Alpha", vendorCode: "alpha-01" })).body.vendor;
  assert.equal(a.vendorCode, "ALPHA-01");
  assert.equal(a.hasCustomCode, true);
  const dup = await create({ name: "Code Beta", vendorCode: "ALPHA-01" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "vendor_code_taken");
  const reserved = await create({ name: "Code Gamma", vendorCode: "V00007" });
  assert.equal(reserved.status, 400);
  assert.equal(reserved.body.code, "reserved_vendor_code");
  const bad = await create({ name: "Code Delta", vendorCode: "no spaces allowed" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "invalid_vendor_code");

  // A vendor may take its own derived code explicitly; another vendor may not take it.
  const b = (await create({ name: "Code Epsilon" })).body.vendor;
  const own = await api.put(`${h.V}/${b.id}`, { vendorCode: b.vendorCode, expectedUpdatedAt: b.updatedAt });
  assert.equal(own.status, 200);
  const steal = await api.put(`${h.V}/${a.id}`, { vendorCode: b.vendorCode, expectedUpdatedAt: a.updatedAt });
  assert.equal(steal.status, 400);
  assert.equal(steal.body.code, "reserved_vendor_code");

  // Search finds a vendor by its derived code.
  const found = await api.get(`${h.V}?q=${b.vendorCode}`);
  assert.deepEqual(found.body.items.map((x) => x.id), [b.id]);
});

test("update: expectedUpdatedAt is required; a stale copy is refused; two edits in the same second still conflict", async () => {
  const v1 = (await create({ name: "Lotus Lane Supply" })).body.vendor;
  const missing = await api.put(`${h.V}/${v1.id}`, { legalName: "Lotus Lane Supply Co" });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "expected_updated_at_required");

  const first = await api.put(`${h.V}/${v1.id}`, { legalName: "Lotus Lane Supply Co", expectedUpdatedAt: v1.updatedAt });
  assert.equal(first.status, 200);
  assert.notEqual(first.body.vendor.updatedAt, v1.updatedAt, "the version moves even within the same second");

  const stale = await api.put(`${h.V}/${v1.id}`, { legalName: "Someone Else", expectedUpdatedAt: v1.updatedAt });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "stale_vendor");
  assert.equal(stale.body.currentUpdatedAt, first.body.vendor.updatedAt);

  // Two writers holding the same version at the same moment: exactly one wins.
  const fresh = first.body.vendor.updatedAt;
  const [r1, r2] = await Promise.all([
    api.put(`${h.V}/${v1.id}`, { notes: "writer one", expectedUpdatedAt: fresh }),
    api.put(`${h.V}/${v1.id}`, { notes: "writer two", expectedUpdatedAt: fresh }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);

  const [events] = await db.sequelize.query("SELECT beforeJson, afterJson FROM purchasingEvents WHERE action = 'vendor.updated' ORDER BY id LIMIT 1");
  const before = typeof events[0].beforeJson === "string" ? JSON.parse(events[0].beforeJson) : events[0].beforeJson;
  assert.deepEqual(before, { legalName: null });
});

test("update: rename checks duplicates and keeps the old name as an alias; status only prospective/active", async () => {
  const a = (await create({ name: "Old Mill Traders" })).body.vendor;
  const b = (await create({ name: "River Stone Goods" })).body.vendor;
  const clash = await api.put(`${h.V}/${a.id}`, { name: "river stone goods", expectedUpdatedAt: a.updatedAt });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.code, "duplicate_vendor");
  assert.equal(clash.body.existing.id, b.id);

  const renamed = await api.put(`${h.V}/${a.id}`, { name: "New Mill Traders", expectedUpdatedAt: a.updatedAt });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.vendor.name, "New Mill Traders");
  assert.equal(renamed.body.vendor.normalizedName, "new mill traders");
  assert.deepEqual(renamed.body.vendor.aliases.map((x) => x.alias), ["Old Mill Traders"]);
  // The old name now resolves to the same vendor (as an alias).
  const again = await create({ name: "Old Mill Traders" });
  assert.equal(again.status, 409);
  assert.equal(again.body.existing.id, a.id);

  const inactive = await api.put(`${h.V}/${a.id}`, { status: "inactive", expectedUpdatedAt: renamed.body.vendor.updatedAt });
  assert.equal(inactive.status, 400);

  // Renaming back to the old name (now an alias) swaps them: the alias goes, the new old name becomes one.
  const back = await api.put(`${h.V}/${a.id}`, { name: "Old Mill Traders", expectedUpdatedAt: renamed.body.vendor.updatedAt });
  assert.equal(back.status, 200);
  assert.deepEqual(back.body.vendor.aliases.map((x) => x.alias), ["New Mill Traders"]);
});

test("search: text over name, legal name, code, aliases and contact emails; status and category filters; paging and sort", async () => {
  const mk = async (body) => (await create({ confirmNotDuplicate: true, ...body })).body.vendor;
  const a = await mk({ name: "Aurora Essence", legalName: "Aurora Essence Holdings LLC", categoryCode: "distributor" });
  const b = await mk({ name: "Bramble & Co", aliases: ["Bramble Perfumery"], categoryCode: "wholesaler" });
  const c = await mk({ name: "Citrine Goods", status: "prospective", categoryCode: "distributor" });
  await api.post(`${h.V}/${c.id}/contacts`, { name: "Dana Rivera", email: "dana@citrine-orders.example" });
  const d = await mk({ name: "Driftwood Supply" });
  await api.post(`${h.V}/${d.id}/deactivate`, { reason: "no longer used" });

  const ids = async (qs) => (await api.get(`${h.V}?${qs}`)).body.items.map((x) => x.id);
  assert.deepEqual(await ids("q=holdings"), [a.id]);
  assert.deepEqual(await ids("q=perfumery"), [b.id]);
  assert.deepEqual(await ids("q=citrine-orders"), [c.id]);
  assert.deepEqual(await ids("q=100%25"), []); // a literal % is not a wildcard
  assert.deepEqual(await ids("status=prospective"), [c.id]);
  assert.deepEqual(await ids("status=inactive"), [d.id]);
  assert.deepEqual(await ids("category=distributor"), [a.id, c.id]);
  assert.deepEqual(await ids("sort=name&dir=desc"), [d.id, c.id, b.id, a.id]);

  const page = await api.get(`${h.V}?pageSize=2&page=2&sort=name`);
  assert.equal(page.body.total, 4);
  assert.deepEqual(page.body.items.map((x) => x.id), [c.id, d.id]);
  assert.equal((await api.get(`${h.V}?sort=password`)).status, 400);
  assert.equal((await api.get(`${h.V}?pageSize=500`)).status, 400);
});

test("deactivate and reactivate: a reason is required, history is kept, and Purchasing refuses inactive vendors", async () => {
  const vendor = (await create({ name: "Willow Creek Supply" })).body.vendor;
  const invoiceId = await h.legacyInvoice(db, vendor.id);
  await api.post(`${h.V}/${vendor.id}/contacts`, { name: "Sam Ortiz", email: "sam@willow.example" });

  const noReason = await api.post(`${h.V}/${vendor.id}/deactivate`, { reason: "x" });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");

  const off = await api.post(`${h.V}/${vendor.id}/deactivate`, { reason: "vendor closed its US branch" });
  assert.equal(off.status, 200);
  assert.equal(off.body.vendor.status, "inactive");
  assert.equal(off.body.vendor.deactivationReason, "vendor closed its US branch");
  assert.equal(off.body.vendor.deactivatedBy, admin.user.id);
  assert.equal(off.body.vendor.counts.invoices, 1);
  assert.equal(off.body.vendor.counts.activeContacts, 1);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM invoiceTrackerInvoices WHERE id = :id AND vendorId = :v", { id: invoiceId, v: vendor.id }), 1);

  await assert.rejects(vendorsPublic.assertVendorUsable(vendor.id), { status: 409, code: "vendor_inactive" });
  assert.equal((await api.post(`${h.V}/${vendor.id}/deactivate`, { reason: "again please" })).body.code, "already_inactive");

  const on = await api.post(`${h.V}/${vendor.id}/reactivate`, { reason: "branch reopened" });
  assert.equal(on.status, 200);
  assert.equal(on.body.vendor.status, "active");
  assert.equal(on.body.vendor.deactivatedAt, null);
  assert.deepEqual(await vendorsPublic.assertVendorUsable(vendor.id), { id: vendor.id, vendorCode: vendor.vendorCode, name: vendor.name, status: "active", mergedIntoVendorId: null });
  await assert.rejects(vendorsPublic.assertVendorUsable(999999), { status: 404 });

  const activity = await api.get(`${h.V}/${vendor.id}/activity`);
  const actions = activity.body.items.map((e) => e.action);
  assert.ok(actions.includes("vendor.deactivated") && actions.includes("vendor.reactivated"));
  assert.equal(activity.body.items.find((e) => e.action === "vendor.deactivated").reason, "vendor closed its US branch");
});

test("prospective vendors are usable by Purchasing", async () => {
  const vendor = (await create({ name: "Prospect Hill Trading", status: "prospective" })).body.vendor;
  assert.equal((await vendorsPublic.assertVendorUsable(vendor.id)).status, "prospective");
});

test("purchasing profile: get defaults, put validates and stores cents exactly, events record the diff", async () => {
  const vendor = (await create({ name: "Ivy Ridge Fragrance" })).body.vendor;
  const empty = await api.get(`${h.V}/${vendor.id}/profile`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.minOrderValueCents, null);

  const put = await api.put(`${h.V}/${vendor.id}/profile`, { minOrderValueCents: 150001, minOrderQty: 12, leadTimeDays: 5, shippingTerms: "FOB origin" });
  assert.equal(put.status, 200);
  assert.equal(put.body.profile.minOrderValueCents, 150001);
  const [[raw]] = await db.sequelize.query("SELECT minOrderValue FROM vendorPurchasingProfiles WHERE vendorId = :id", { replacements: { id: vendor.id } });
  assert.equal(raw.minOrderValue, "1500.01");

  const again = await api.put(`${h.V}/${vendor.id}/profile`, { leadTimeDays: 7 });
  assert.equal(again.body.profile.leadTimeDays, 7);
  assert.equal(again.body.profile.minOrderValueCents, 150001, "fields not sent are unchanged");

  for (const body of [{ minOrderValueCents: 10.5 }, { minOrderValueCents: -1 }, { leadTimeDays: -2 }, { unknown: 1 }]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await api.put(`${h.V}/${vendor.id}/profile`, body)).status, 400, JSON.stringify(body));
  }
});

test("flags: off → 404 for everyone, admins included; read-only → writes 403 area_read_only", async () => {
  const vendor = (await create({ name: "Flag Test Vendor" })).body.vendor;
  await h.setFlag(db, admin.user, "vendors", "off");
  assert.equal((await api.get(h.V)).status, 404);
  assert.equal((await api.get(`${h.V}/${vendor.id}`)).status, 404);
  await h.setFlag(db, admin.user, "vendors", "read");
  assert.equal((await api.get(`${h.V}/${vendor.id}`)).status, 200);
  const w = await create({ name: "Should Not Exist" });
  assert.equal(w.status, 403);
  assert.equal(w.body.code, "area_read_only");
  assert.equal((await app.request("GET", h.V)).status, 401);
});

test("permissions: view, create, edit and merge are separate; a user without them gets 403", async () => {
  const vendor = (await create({ name: "Permission Test Vendor" })).body.vendor;
  const nobody = h.client(app, await h.makeUser(db));
  const viewer = h.client(app, await h.makeUser(db, ["vendors.view"]));
  const creator = h.client(app, await h.makeUser(db, ["vendors.view", "vendors.create"]));
  const editor = h.client(app, await h.makeUser(db, ["vendors.view", "vendors.edit"]));

  const denied = await nobody.get(h.V);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.permission, "vendors.view");
  assert.equal((await viewer.get(`${h.V}/${vendor.id}`)).status, 200);
  assert.equal((await viewer.post(h.V, { name: "Viewer Made This" })).status, 403);
  assert.equal((await creator.post(h.V, { name: "Creator Made This" })).status, 201);
  assert.equal((await creator.put(`${h.V}/${vendor.id}`, { notes: "x", expectedUpdatedAt: vendor.updatedAt })).status, 403);
  assert.equal((await editor.put(`${h.V}/${vendor.id}`, { notes: "edited", expectedUpdatedAt: vendor.updatedAt })).status, 200);
  assert.equal((await editor.post(`${h.V}/${vendor.id}/deactivate`, { reason: "editor cannot do this" })).status, 403);
  assert.equal((await editor.post(`${h.V}/${vendor.id}/tax-id/reveal`, { reason: "curious about it" })).status, 403);
});

test("create is idempotent with an Idempotency-Key: a retry returns the same vendor", async () => {
  const send = async (body, key) => {
    const res = await fetch(`${app.base}${h.V}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin.token}`, ...(key ? { "Idempotency-Key": key } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const a = await send({ name: "Retry Safe Vendor" }, "vendor-create-0001");
  const b = await send({ name: "Retry Safe Vendor" }, "vendor-create-0001");
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(b.body.replayed, true);
  assert.equal(a.body.vendor.id, b.body.vendor.id);
  const reused = await send({ name: "A Different Vendor" }, "vendor-create-0001");
  assert.equal(reused.status, 409);
  assert.equal(reused.body.code, "request_id_reused");
  // body.requestId works the same way.
  const c = await send({ name: "Body Key Vendor", requestId: "vendor-create-0002" });
  const d = await send({ name: "Body Key Vendor", requestId: "vendor-create-0002" });
  assert.equal(c.status, 201);
  assert.equal(d.body.replayed, true);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM invoiceTrackerVendors"), 2);
});

test("export: CSV of vendors with masked tax ids only, formula injection neutralized", async () => {
  const vendor = (await create({ name: "=HYPERLINK(\"x\")", confirmNotDuplicate: true })).body.vendor;
  await api.put(`${h.V}/${vendor.id}/tax-id`, { taxId: h.FAKE.taxId });
  const res = await app.request("GET", `${h.V}/export.csv`, { token: admin.token });
  assert.equal(res.status, 200);
  const text = String(res.body);
  assert.ok(text.startsWith("vendorCode,name,"));
  assert.ok(text.includes("*****4321"));
  assert.ok(!text.includes(h.FAKE.taxIdDigits) && !text.includes(h.FAKE.taxId));
  assert.ok(text.includes(`"'=HYPERLINK(""x"")"`));
});
