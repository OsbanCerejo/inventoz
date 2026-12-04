"use strict";

// Vendor notes (add, soft delete with a reason) and the activity feed (purchasingEvents for the vendor, newest
// first, paged, redacted).

const crypto = require("crypto");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const { recordEvent, withTransaction } = require("../../../modules/purchasing/shared/db");

let db;
let app;
let admin;
let api;
let vendor;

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
  vendor = (await api.post(h.V, { name: "Notes Test Vendor" })).body.vendor;
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const N = () => `${h.V}/${vendor.id}/notes`;

test("notes: add (pinned first, newest first), soft delete with a reason, deleted notes hidden but kept", async () => {
  const a = (await api.post(N(), { body: "Call before 10am" })).body.note;
  const b = (await api.post(N(), { body: "Pinned: ask for the net 45 promo", pinned: true })).body.note;
  const c = (await api.post(N(), { body: "Ships from NJ" })).body.note;
  assert.equal((await api.post(N(), { body: "   " })).status, 400);
  assert.equal((await api.post(N(), { body: "x", color: "red" })).status, 400);

  const list = (await api.get(N())).body;
  assert.equal(list[0].id, b.id);
  assert.deepEqual(list.slice(1).map((n) => n.id).sort(), [a.id, c.id].sort());
  assert.equal(list[0].createdByName, admin.user.name);

  assert.equal((await api.del(`${N()}/${a.id}`, {})).status, 400);
  const del = await api.del(`${N()}/${a.id}`, { reason: "outdated information" });
  assert.equal(del.status, 200);
  assert.ok(del.body.note.deletedAt);
  assert.equal(del.body.note.deletedBy, admin.user.id);
  assert.ok(!(await api.get(N())).body.some((n) => n.id === a.id));
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM vendorNotes WHERE id = :id", { id: a.id }), 1, "kept in the table");
  assert.equal((await api.del(`${N()}/${a.id}`, { reason: "outdated information" })).body.code, "already_deleted");
  assert.equal((await api.del(`${N()}/999999`, { reason: "does not exist" })).status, 404);
});

test("activity: the vendor's events newest first, paged, with user names; other vendors' events excluded", async () => {
  const other = (await api.post(h.V, { name: "Other Activity Vendor" })).body.vendor;
  await api.post(N(), { body: "first" });
  await api.post(`${h.V}/${vendor.id}/contacts`, { name: "Activity Person" });
  await api.put(`${h.V}/${vendor.id}`, { legalName: "Notes Test Vendor LLC", expectedUpdatedAt: vendor.updatedAt });
  await api.post(`${h.V}/${other.id}/notes`, { body: "not mine" });

  const page1 = await api.get(`${h.V}/${vendor.id}/activity?pageSize=2`);
  assert.equal(page1.status, 200);
  assert.equal(page1.body.total, 4);
  assert.deepEqual(page1.body.items.map((e) => e.action), ["vendor.updated", "vendor.contact_added"]);
  assert.equal(page1.body.items[0].userName, admin.user.name);
  assert.deepEqual(page1.body.items[0].after, { legalName: "Notes Test Vendor LLC" });
  const page2 = await api.get(`${h.V}/${vendor.id}/activity?pageSize=2&page=2`);
  assert.deepEqual(page2.body.items.map((e) => e.action), ["vendor.note_added", "vendor.created"]);
  assert.equal((await api.get(`${h.V}/${vendor.id}/activity?pageSize=0`)).status, 400);
});

test("activity is redacted: a full identifier under a sensitive key never comes back, last-four fields do", async () => {
  await withTransaction(db.sequelize, (t) =>
    recordEvent(db.sequelize, t, {
      action: "test.planted",
      entityType: "vendor",
      entityId: vendor.id,
      vendorId: vendor.id,
      after: { accountNumber: h.FAKE.accountNumber, nested: { iban: h.FAKE.iban, taxId: h.FAKE.taxId }, accountNumberLast4: "6789", ourAccountNumber: "CUST-42", hasInstructions: true },
    })
  );
  const res = await api.get(`${h.V}/${vendor.id}/activity`);
  const planted = res.body.items.find((e) => e.action === "test.planted");
  assert.deepEqual(planted.after, {
    accountNumber: "[redacted]",
    nested: { iban: "[redacted]", taxId: "[redacted]" },
    accountNumberLast4: "6789",
    ourAccountNumber: "CUST-42",
    hasInstructions: true,
  });
  assert.ok(!JSON.stringify(res.body).includes(h.FAKE.accountNumber));
});

test("notes and activity follow permissions; a merged vendor takes no new notes", async () => {
  const nobody = h.client(app, await h.makeUser(db));
  assert.equal((await nobody.get(N())).status, 403);
  assert.equal((await nobody.get(`${h.V}/${vendor.id}/activity`)).status, 403);
  const viewer = h.client(app, await h.makeUser(db, ["vendors.view"]));
  assert.equal((await viewer.get(`${h.V}/${vendor.id}/activity`)).status, 200);
  assert.equal((await viewer.post(N(), { body: "viewer note" })).status, 403);

  const target = (await api.post(h.V, { name: "Notes Merge Target" })).body.vendor;
  await api.post(`${h.V}/${vendor.id}/merge`, { targetVendorId: target.id, reason: "merge for notes test" });
  const res = await api.post(N(), { body: "too late" });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "vendor_merged");
  assert.equal(res.body.mergedIntoVendorId, target.id);
});
