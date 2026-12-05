"use strict";

// Characterization tests: what the Invoice Tracker does TODAY (commit 92fc2b5) when invoices are created,
// edited, paid partly, archived and restored. They pin current behaviour, including behaviour the
// Purchasing design changes later. When a later release changes one on purpose, the test is updated in
// the same change and the reason is written next to it. "PINNED:" marks behaviour we know is a problem.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");

let db;
let app;
let world;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await mountInvoiceTracker();
});

beforeEach(async () => {
  await reset();
  world = await setupWorld(db);
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const post = (path, body) => app.request("POST", `/invoice-tracker${path}`, { token: world.admin.token, body });
const put = (path, body) => app.request("PUT", `/invoice-tracker${path}`, { token: world.admin.token, body });
const del = (path, body) => app.request("DELETE", `/invoice-tracker${path}`, { token: world.admin.token, body });
const patch = (path, body) => app.request("PATCH", `/invoice-tracker${path}`, { token: world.admin.token, body });
const get = (path) => app.request("GET", `/invoice-tracker${path}`, { token: world.admin.token });

const twoLines = [
  { sku: "TST-ROSE-100", quantity: 3, unitPrice: 41.5 },
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 18.25 },
];

test("requires a signed-in user", async () => {
  const res = await app.request("GET", "/invoice-tracker/");
  assert.equal(res.status, 401);
});

test("create: resolves SKUs, creates the vendor by name, computes the total", async () => {
  const res = await post("/", baseInvoice({ items: twoLines, shippingAmount: 12, miscellaneousAmount: 3.5 }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inv = res.body;
  assert.equal(inv.inboundStatus, "pending");
  assert.equal(inv.paymentStatus, "unpaid");
  assert.equal(inv.items.length, 2);
  assert.equal(inv.itemsTotal, 161); // 3 × 41.50 + 2 × 18.25
  assert.equal(inv.totalAmount, 176.5); // + 12 shipping + 3.50 misc
  const vendors = await db.InvoiceTrackerVendor.findAll({ raw: true });
  assert.equal(vendors.length, 1);
  assert.equal(vendors[0].normalizedName, "northwind fragrance supply");
  assert.equal(inv.vendorId, vendors[0].id);
});

test("create: an unknown SKU is refused", async () => {
  const res = await post("/", baseInvoice({ items: [{ sku: "NOT-A-SKU", quantity: 1, unitPrice: 1 }] }));
  assert.equal(res.status, 400);
  assert.match(res.body.error, /SKU not found/);
});

test("duplicates: same vendor and number is refused, ignoring letter case; archived invoices don't count", async () => {
  const first = await post("/", baseInvoice({ invoiceNumber: "INV-1001" }));
  assert.equal(first.status, 201);
  const dupe = await post("/", baseInvoice({ invoiceNumber: "inv-1001" }));
  assert.equal(dupe.status, 409);

  assert.equal((await del(`/${first.body.id}`, {})).status, 200);
  // PINNED: once the first invoice is archived, the same number can be entered again (addendum R1.3).
  const again = await post("/", baseInvoice({ invoiceNumber: "INV-1001" }));
  assert.equal(again.status, 201);
  // ...and the archived one can't be restored while the new one is active.
  const restore = await patch(`/${first.body.id}/restore`, {});
  assert.equal(restore.status, 409);
});

test("edit before receiving: every save deletes and re-creates the item rows, so item ids change", async () => {
  const created = (await post("/", baseInvoice({ items: twoLines }))).body;
  const idsBefore = created.items.map((i) => i.id).sort();
  const edited = await put(`/${created.id}`, {
    ...baseInvoice({ invoiceNumber: created.invoiceNumber, items: twoLines }),
    expectedUpdatedAt: created.updatedAt,
    paymentStatus: "unpaid",
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const idsAfter = edited.body.items.map((i) => i.id).sort();
  // PINNED (addendum §24.2, ADR 017): new tables must never reference invoice item ids.
  assert.equal(idsAfter.length, 2);
  assert.ok(idsAfter.every((id) => !idsBefore.includes(id)));
});

test("edit: a stale expectedUpdatedAt is refused (optimistic lock)", async () => {
  const created = (await post("/", baseInvoice({ items: twoLines }))).body;
  // Changed on purpose in Release 2 (migration 060): updatedAt was a DATETIME with one-second resolution, so a
  // second save within the same second went undetected and this test had to wait 1.1 s. It is DATETIME(3)
  // now, so the stale save is refused even straight after the first one.
  const first = await put(`/${created.id}`, {
    ...baseInvoice({ invoiceNumber: created.invoiceNumber, items: twoLines, notes: "first edit" }),
    expectedUpdatedAt: created.updatedAt,
  });
  assert.equal(first.status, 200);
  const second = await put(`/${created.id}`, {
    ...baseInvoice({ invoiceNumber: created.invoiceNumber, items: twoLines, notes: "second edit" }),
    expectedUpdatedAt: created.updatedAt,
  });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, "STALE_INVOICE");
});

test("edit: a save without paymentStatus sets the invoice to unpaid", async () => {
  const created = (
    await post("/", baseInvoice({ items: twoLines, paymentStatus: "credit", paymentDueBy: "2026-12-30" }))
  ).body;
  assert.equal(created.paymentStatus, "credit");
  const body = baseInvoice({ invoiceNumber: created.invoiceNumber, items: twoLines });
  delete body.paymentStatus;
  const res = await put(`/${created.id}`, body);
  assert.equal(res.status, 200);
  // PINNED: InvoiceTracker.js PUT /:id defaults a missing paymentStatus to "unpaid" and clears the due date.
  // From the payment cutover (S3) the edit route ignores payment fields (addendum §24.4, item 7).
  assert.equal(res.body.paymentStatus, "unpaid");
  assert.equal(res.body.paymentDueBy, null);
});

test("create as partly paid: the first payment row is dated with the DUE date, not a payment date", async () => {
  const res = await post(
    "/",
    baseInvoice({ items: twoLines, paymentStatus: "partial", paymentDueBy: "2027-01-15", partialPaymentAmount: 50 })
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const rows = await db.InvoiceTrackerPartialPayment.findAll({ where: { invoiceId: res.body.id }, raw: true });
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].amount), 50);
  // PINNED (known legacy issue for parallel validation): paymentDate = paymentDueBy.
  assert.equal(rows[0].paymentDate, "2027-01-15");
});

test("partial payments: add, refuse overpayment, soft-delete, and the status rules", async () => {
  const inv = (await post("/", baseInvoice({ items: twoLines }))).body; // total 161.00, unpaid, no due date
  const p1 = await post(`/${inv.id}/partial-payments`, { amount: 60, paymentDate: "2026-11-20" });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));
  // PINNED: without a due date the status stays "unpaid" even though money was paid.
  assert.equal(p1.body.paymentStatus, "unpaid");
  assert.equal(p1.body.totalPaid, 60);
  assert.equal(p1.body.remainingBalance, 101);

  const over = await post(`/${inv.id}/partial-payments`, { amount: 101.01, paymentDate: "2026-11-21" });
  assert.equal(over.status, 400);

  const del1 = await del(`/${inv.id}/partial-payments/${p1.body.partialPayments[0].id}`);
  assert.equal(del1.status, 200);
  assert.equal(del1.body.totalPaid, 0);
  const all = await db.InvoiceTrackerPartialPayment.findAll({ where: { invoiceId: inv.id }, raw: true });
  assert.equal(all.length, 1);
  assert.ok(all[0].deletedAt, "deleted payments are kept with deletedAt");
});

test("partial payments: an invoice on terms keeps 'credit'; 'unpaid' can never carry a due date", async () => {
  const inv = (await post("/", baseInvoice({ items: twoLines }))).body;
  await put(`/${inv.id}`, {
    ...baseInvoice({ invoiceNumber: inv.invoiceNumber, items: twoLines }),
    paymentStatus: "credit",
    paymentDueBy: "2027-01-10",
  });
  // "credit" means bought on terms, due later. It stays "credit" when money arrives.
  const p = await post(`/${inv.id}/partial-payments`, { amount: 10, paymentDate: "2026-12-01" });
  assert.equal(p.body.paymentStatus, "credit");
  assert.equal(p.body.partialPaymentAmount, 10);

  // PINNED: the routes store paymentDueBy only for credit and partial, so the service's
  // "unpaid with a due date becomes partial" branch can't be reached through the Invoice Tracker.
  const other = (await post("/", baseInvoice({ items: twoLines, paymentDueBy: "2027-01-10" }))).body;
  assert.equal(other.paymentStatus, "unpaid");
  assert.equal(other.paymentDueBy, null);
});

test("partial payments: a paid invoice refuses them", async () => {
  const inv = (
    await post("/", baseInvoice({ items: twoLines, paymentStatus: "paid", paymentDate: "2026-11-05" }))
  ).body;
  const res = await post(`/${inv.id}/partial-payments`, { amount: 5, paymentDate: "2026-11-06" });
  assert.equal(res.status, 400);
  // PINNED: "paid" has no payment record, so the response still reports the full amount as remaining.
  const detail = await get(`/${inv.id}`);
  assert.equal(detail.body.totalPaid, 0);
  assert.equal(detail.body.remainingBalance, detail.body.totalAmount);
});

test("archive is visibility only: the row stays, flagged, and comes back on restore", async () => {
  const inv = (await post("/", baseInvoice({ items: twoLines }))).body;
  const archived = await del(`/${inv.id}`, { expectedUpdatedAt: inv.updatedAt });
  assert.equal(archived.status, 200);
  const row = await db.InvoiceTrackerInvoice.findByPk(inv.id, { raw: true });
  assert.equal(Boolean(row.isArchived), true);
  assert.equal((await db.InvoiceTrackerInvoiceItem.count({ where: { invoiceId: inv.id } })), 2);
  // Archived invoices disappear from the detail route and the default list; ?archived=only lists them.
  assert.equal((await get(`/${inv.id}`)).status, 404);
  const listed = await get("/?archived=only");
  assert.equal(listed.status, 200);
  const rows = Array.isArray(listed.body) ? listed.body : listed.body.invoices || listed.body.rows || [];
  assert.ok(rows.some((r) => r.id === inv.id), "archived invoice is listed under ?archived=only");
  const restored = await patch(`/${inv.id}/restore`, {});
  assert.equal(restored.status, 200);
  assert.equal(Boolean((await db.InvoiceTrackerInvoice.findByPk(inv.id, { raw: true })).isArchived), false);
});

test("vendors: names are matched case- and space-insensitively", async () => {
  await post("/", baseInvoice({ vendorName: "Cedar  Bay Wholesale", invoiceNumber: "C-1" }));
  await post("/", baseInvoice({ vendorName: "cedar bay wholesale", invoiceNumber: "C-2" }));
  const vendors = await db.InvoiceTrackerVendor.findAll({ raw: true });
  assert.equal(vendors.length, 1);
  assert.equal(vendors[0].name, "Cedar Bay Wholesale");
});
