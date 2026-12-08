"use strict";

// Characterization tests for Release 4 (invoice entry in Purchasing): what the Invoice Tracker does TODAY, after
// the payment move (production since Dec 7) and before invoice entry is opened in Purchasing. Release 4 changes
// some of this on purpose (decisions R4-3, R4-4, R4-5); entry-after-r4.test.js shows the new behaviour after the
// opening. Until the opening every test here keeps passing: a deploy alone changes nothing an employee sees.
//
// Pinned here:
// - after receiving has started, an edit's header changes (number, shipping, notes) are ignored without an error;
// - an invoice with a payment on it can be archived, and drops out of the vendor's balance;
// - archive needs the "delete" permission, restore only "edit";
// - restore is refused while an active invoice has the same vendor and number;
// - the invoice file and payment proofs are written to uploads/ with their full server path in the database, read
//   back through the routes, and removed from disk when replaced or deleted;
// - adding a vendor by name returns the existing one when the name matches, ignoring case and spaces.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { prepareDatabase, loadModels } = require("../support/db");
const { createUser } = require("../support/fixtures");
const PermissionService = require("../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");
const { createPaymentMove, createLedger } = require("../../modules/purchasing/ledger/public");
const { one } = require("../purchasing/ledger/support/fixtures");

const UPLOADS = path.join(__dirname, "..", "..", "uploads");
const PDF = Buffer.from("%PDF-1.4\n% characterization test invoice\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

let db;
let sequelize;
let app;
let world;
let clerk;
let ledger;
const written = new Set(); // files this test wrote under uploads/, removed at the end

const as = (who) => ({
  post: (p, body) => app.request("POST", `/invoice-tracker${p}`, { token: who.token, body }),
  put: (p, body) => app.request("PUT", `/invoice-tracker${p}`, { token: who.token, body }),
  del: (p, body) => app.request("DELETE", `/invoice-tracker${p}`, { token: who.token, body }),
  patch: (p, body) => app.request("PATCH", `/invoice-tracker${p}`, { token: who.token, body }),
  get: (p) => app.request("GET", `/invoice-tracker${p}`, { token: who.token }),
});
let admin;

const lines = [
  { sku: "TST-ROSE-100", quantity: 3, unitPrice: 40 },
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 20 },
]; // $160

const create = async (overrides = {}) => {
  const res = await admin.post("", baseInvoice({ vendorName: "Entry Characterization Supply", items: lines, ...overrides }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

const upload = async (who, p, field, files) => {
  const form = new FormData();
  files.forEach(({ content, type, name }) => form.append(field, new Blob([content], { type }), name));
  const res = await fetch(`${app.base}/invoice-tracker${p}`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: form });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = text;
  }
  return { status: res.status, body };
};

const download = async (who, p) => {
  const res = await fetch(`${app.base}/invoice-tracker${p}`, { headers: { authorization: `Bearer ${who.token}` } });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
};

const fileColumns = (id) =>
  one(
    sequelize,
    "SELECT invoiceAttachmentPath, invoiceAttachmentOriginalName, paymentProofImagePath FROM invoiceTrackerInvoices WHERE id = :id",
    { id }
  );

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  admin = as(world.admin);
  ledger = createLedger({ sequelize });

  // A clerk who may view, create and edit in the Invoice Tracker, but not delete (archive).
  const c = await createUser(db, { role: "listing" });
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: c.user.id, keys: ["invoiceTracker.view", "invoiceTracker.create", "invoiceTracker.edit", "menu.invoiceTracker"] } }
  );
  PermissionService.clearUserCache(c.user.id);
  clerk = as(c);

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R4-CHAR", reason: "characterization before Release 4" });
  assert.equal(move.applied, true, JSON.stringify(move));
});

after(async () => {
  written.forEach((f) => fs.rmSync(f, { force: true }));
  await app.close();
  await sequelize.close();
});

test("after receiving has started, an edit's number, shipping and notes are ignored without an error", async () => {
  const inv = await create();
  const marked = await admin.put(`/${inv.id}`, {
    ...baseInvoice({ vendorName: inv.vendorName, invoiceNumber: inv.invoiceNumber, items: lines }),
    shipmentStatus: "received",
    receivedDate: "2026-11-28",
    itemCheckStatus: "verified",
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const review = (await admin.post(`/${inv.id}/inbound-review`, {})).body;
  for (const row of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await admin.post(`/${inv.id}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty })).status, 200);
  }
  assert.equal((await admin.post(`/${inv.id}/inbound-submit`, { rowIds: [review.rows[0].id] })).status, 200);

  const res = await admin.put(`/${inv.id}`, {
    ...baseInvoice({ vendorName: inv.vendorName, invoiceNumber: "TYPO-FIXED", items: lines, shippingAmount: 15, notes: "corrected invoice" }),
    shipmentStatus: "received",
    receivedDate: "2026-11-28",
    itemCheckStatus: "verified",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.inboundStatus, "partial");
  assert.equal(res.body.invoiceNumber, inv.invoiceNumber, "number ignored");
  assert.equal(res.body.shippingAmount, 0, "shipping ignored");
  assert.equal(res.body.notes, null, "notes ignored");
});

test("an invoice with a payment on it can be archived, and drops out of the vendor's balance", async () => {
  const inv = await create({ vendorName: "Archive Money Supply" });
  const paid = await admin.post(`/${inv.id}/partial-payments`, { amount: 60, paymentDate: "2026-11-20" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const before = await ledger.query.vendorBalance(inv.vendorId);
  assert.equal(before.outstandingCents, 10000);

  const archived = await admin.del(`/${inv.id}`, { expectedUpdatedAt: paid.body.updatedAt });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const afterwards = await ledger.query.vendorBalance(inv.vendorId);
  assert.equal(afterwards.outstandingCents, 0, "the $100 still owed is gone from the balance");
  const [{ n }] = (await sequelize.query("SELECT COUNT(*) AS n FROM vendorApplications WHERE invoiceId = :id AND status = 'active'", { replacements: { id: inv.id } }))[0];
  assert.equal(Number(n), 1, "the $60 payment stays applied to the archived invoice");
});

test("archive needs the delete permission; restore needs only edit", async () => {
  const inv = await create({ vendorName: "Permission Check Supply" });
  assert.equal((await clerk.del(`/${inv.id}`, {})).status, 403);
  assert.equal((await admin.del(`/${inv.id}`, {})).status, 200);
  const restored = await clerk.patch(`/${inv.id}/restore`, {});
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
});

test("restore is refused while an active invoice has the same vendor and number", async () => {
  const first = await create({ vendorName: "Restore Duplicate Supply", invoiceNumber: "RD-1" });
  assert.equal((await admin.del(`/${first.id}`, {})).status, 200);
  await create({ vendorName: "Restore Duplicate Supply", invoiceNumber: "rd-1" }); // re-entered while archived
  const res = await admin.patch(`/${first.id}/restore`, {});
  assert.equal(res.status, 409);
  assert.match(res.body.error, /active invoice with this vendor and invoice number already exists/);
});

test("the invoice file: stored under uploads/ with its full server path, served back, removed from disk when replaced or deleted", async () => {
  const inv = await create({ vendorName: "Files Supply" });
  const first = await upload(world.admin, `/${inv.id}/invoice-attachment`, "file", [{ content: PDF, type: "application/pdf", name: "invoice 1.pdf" }]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.invoiceAttachmentAvailable, true);
  assert.equal(first.body.invoiceAttachmentOriginalName, "invoice 1.pdf");
  const cols = await fileColumns(inv.id);
  written.add(cols.invoiceAttachmentPath);
  assert.ok(path.isAbsolute(cols.invoiceAttachmentPath), "the full server path is stored");
  assert.equal(path.dirname(cols.invoiceAttachmentPath), path.join(UPLOADS, "invoice-tracker-attachments"));
  assert.ok(fs.existsSync(cols.invoiceAttachmentPath));
  const got = await download(world.admin, `/${inv.id}/invoice-attachment`);
  assert.equal(got.status, 200);
  assert.ok(got.bytes.equals(PDF));

  const second = await upload(world.admin, `/${inv.id}/invoice-attachment`, "file", [{ content: PNG, type: "image/png", name: "invoice 2.png" }]);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const cols2 = await fileColumns(inv.id);
  written.add(cols2.invoiceAttachmentPath);
  assert.equal(fs.existsSync(cols.invoiceAttachmentPath), false, "the replaced file is deleted from disk");

  const removed = await admin.del(`/${inv.id}/invoice-attachment`);
  assert.equal(removed.status, 200);
  assert.equal(fs.existsSync(cols2.invoiceAttachmentPath), false, "a deleted file is gone from disk");
  assert.equal((await fileColumns(inv.id)).invoiceAttachmentPath, null);
});

test("payment proofs: several per invoice, each served back; deleting one removes its row and its file", async () => {
  const inv = await create({ vendorName: "Proofs Supply" });
  const res = await upload(world.admin, `/${inv.id}/payment-proofs`, "files", [
    { content: PDF, type: "application/pdf", name: "wire.pdf" },
    { content: PNG, type: "image/png", name: "check.png" },
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.paymentProofs.length, 2);
  const rows = (await sequelize.query("SELECT id, filePath FROM invoiceTrackerPaymentProofs WHERE invoiceId = :id ORDER BY id", { replacements: { id: inv.id } }))[0];
  rows.forEach((r) => written.add(r.filePath));
  rows.forEach((r) => assert.equal(path.dirname(r.filePath), path.join(UPLOADS, "invoice-payment-proofs")));
  const got = await download(world.admin, `/${inv.id}/payment-proofs/${rows[0].id}`);
  assert.equal(got.status, 200);
  assert.ok(got.bytes.equals(PDF));

  const removed = await admin.del(`/${inv.id}/payment-proofs/${rows[0].id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.paymentProofs.length, 1);
  assert.equal(fs.existsSync(rows[0].filePath), false);
});

test("adding a vendor by name returns the existing vendor when the name matches, ignoring case and spaces", async () => {
  const made = await admin.post("/vendors", { name: "Name  Match Supply" });
  assert.equal(made.status, 201);
  const again = await admin.post("/vendors", { name: "name match   SUPPLY" });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, made.body.id);
});
