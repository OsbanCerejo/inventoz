"use strict";

// Invoice Tracker compatibility: the Vendor Master uses the same table and ids, and the Invoice Tracker (unchanged)
// keeps finding, creating and opening vendors and invoices exactly as before.

const crypto = require("crypto");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const { normalizeVendorName } = require("../../../modules/purchasing/vendors/names");

let db;
let app;
let admin;
let api;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await h.checkSchema(db);
  app = await h.mountApp({ invoiceTracker: true });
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

const itInvoice = (who, overrides) =>
  app.request("POST", "/invoice-tracker", {
    token: who.token,
    body: { invoiceNumber: `INV-${crypto.randomBytes(4).toString("hex")}`, orderDate: "2026-11-02", items: [], miscellaneousAmount: 0, shippingAmount: 0, ...overrides },
  });

test("names normalize exactly as the Invoice Tracker does (same function, checked through its own route)", async () => {
  const names = ["  Mixed   CASE  Vendor ", "Tab\tSeparated\tName", "Line\nBreak Vendor", "Ünïcödé Fragrances", "Already normal"];
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const res = await app.request("POST", "/invoice-tracker/vendors", { token: admin.token, body: { name } });
    assert.ok([200, 201].includes(res.status), name);
    assert.equal(res.body.normalizedName, normalizeVendorName(name), JSON.stringify(name));
  }
});

test("a vendor created here is found by the Invoice Tracker's create route when an invoice is typed with its name", async () => {
  const vendor = (await api.post(h.V, { name: "Harborview Fragrance Co" })).body.vendor;
  const res = await itInvoice(admin, { vendorName: "  harborview   FRAGRANCE co " });
  assert.equal(res.status, 201);
  assert.equal(res.body.vendorId, vendor.id);
  assert.equal(res.body.vendorName, "Harborview Fragrance Co");
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM invoiceTrackerVendors"), 1, "no second vendor was created");
  const detail = await api.get(`${h.V}/${vendor.id}`);
  assert.equal(detail.body.counts.invoices, 1);
});

test("a vendor auto-created by the Invoice Tracker appears in the vendor list with its derived code", async () => {
  const res = await itInvoice(admin, { vendorName: "Brand New Typed Vendor" });
  assert.equal(res.status, 201);
  const [[row]] = await db.sequelize.query("SELECT id, vendorCode, status FROM invoiceTrackerVendors WHERE id = :id", { replacements: { id: res.body.vendorId } });
  assert.equal(row.vendorCode, null);
  assert.equal(row.status, "active", "the column default keeps Invoice Tracker vendors active");
  const list = await api.get(`${h.V}?q=brand new typed`);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].id, row.id);
  assert.equal(list.body.items[0].vendorCode, `V${String(row.id).padStart(5, "0")}`);
  assert.equal(list.body.items[0].invoiceCount, 1);
  const byCode = await api.get(`${h.V}?q=${list.body.items[0].vendorCode}`);
  assert.deepEqual(byCode.body.items.map((v) => v.id), [row.id]);
});

test("existing vendor ids and relationships are preserved: Vendor Master data extends the same rows", async () => {
  const legacyId = await h.legacyVendor(db, "Legacy Era Vendor");
  const invoiceId = await h.legacyInvoice(db, legacyId);
  const S = `${h.V}/${legacyId}`;
  const current = (await api.get(S)).body;
  const upd = await api.put(S, { legalName: "Legacy Era Vendor Inc", categoryCode: "distributor", expectedUpdatedAt: current.updatedAt });
  assert.equal(upd.status, 200);
  await api.post(`${S}/contacts`, { name: "Long Time Rep", email: "rep@legacy-era.example" });
  await api.put(`${S}/tax-id`, { taxId: h.FAKE.taxId });

  const [[vendorRow]] = await db.sequelize.query("SELECT id, name, normalizedName FROM invoiceTrackerVendors WHERE id = :id", { replacements: { id: legacyId } });
  assert.deepEqual(vendorRow, { id: legacyId, name: "Legacy Era Vendor", normalizedName: "legacy era vendor" });
  const opened = await app.request("GET", `/invoice-tracker/${invoiceId}`, { token: admin.token });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.vendorId, legacyId);
  const itVendors = await app.request("GET", "/invoice-tracker/vendors", { token: admin.token });
  assert.deepEqual(itVendors.body, [{ id: legacyId, name: "Legacy Era Vendor", normalizedName: "legacy era vendor" }]);
  // Picking the vendor by id in the Invoice Tracker still works.
  const byId = await itInvoice(admin, { vendorId: legacyId });
  assert.equal(byId.status, 201);
  assert.equal(byId.body.vendorId, legacyId);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM invoiceTrackerVendors"), 1);
});

test("the Invoice Tracker keeps working for inactive vendors (Purchasing alone refuses them)", async () => {
  const vendor = (await api.post(h.V, { name: "Seasonal Supplier" })).body.vendor;
  const invoiceId = await h.legacyInvoice(db, vendor.id);
  await api.post(`${h.V}/${vendor.id}/deactivate`, { reason: "off season for now" });
  assert.equal((await app.request("GET", `/invoice-tracker/${invoiceId}`, { token: admin.token })).status, 200);
  const typed = await itInvoice(admin, { vendorName: "seasonal supplier" });
  assert.equal(typed.status, 201, "the Invoice Tracker is not changed");
  assert.equal(typed.body.vendorId, vendor.id);
});

test("the Invoice Tracker's own vendor creation still works next to the Vendor Master", async () => {
  const res = await app.request("POST", "/invoice-tracker/vendors", { token: admin.token, body: { name: "Typed In Tracker" } });
  assert.equal(res.status, 201);
  const dup = await api.post(h.V, { name: "typed in tracker" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.existing.id, res.body.id);
});
