"use strict";

// Release 4: invoice entry in Purchasing (docs/purchasing/build/RELEASE-4.md). Through the real routes, in order:
//
// - Before the opening step: Purchasing's add, edit and archive are refused ("still added and edited in the Invoice
//   Tracker"); the opening waits for the payment move and for every old file to have its copy in private storage.
// - The opening step (scripts/purchasing/open-invoice-entry.js): dry run, approval and reason required, five audit
//   rows and one event, a second run changes nothing, verify passes. Nothing in the Invoice Tracker changes.
// - Decision R4-2 A: without the invoices permissions a person is refused; admins pass; a granted permission works.
// - Adding in Purchasing: a vendor must be chosen, a line without a SKU is refused, money is in cents, and the
//   Invoice Tracker shows the same invoice.
// - Editing in Purchasing: only what changed is sent, the save stamp is required and checked; R4-4 after receiving.
// - Archive and restore in Purchasing, with R4-3.
// Every name and amount is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove } = require("../../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../../modules/purchasing/invoices/public");
const openScript = require("../../../scripts/purchasing/open-invoice-entry");
const { one, count, addTermsAgreement, createVendor } = require("../ledger/support/fixtures");

let db;
let sequelize;
let it;
let api;
let world;
let clerk; // payments view only: may look, may not add, edit or archive invoices
let vendorId;

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (who, method, path, body) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const jsonOf = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const owners = async () =>
  (await sequelize.query("SELECT writeType, owner FROM purchasingAuthority WHERE writeType IN (:t) ORDER BY writeType", {
    replacements: { t: ["invoice.header_lines", "invoice.shipment_tracking", "invoice.archive", "vendor.master", "documents.proofs_attachments"] },
  }))[0].map((r) => r.owner);
const grant = async (user, keys) => {
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: user.user.id, keys } }
  );
  PermissionService.clearUserCache(user.user.id);
};

const newInvoice = (overrides = {}) => ({
  vendorId,
  invoiceNumber: `PUR-${Math.floor(Math.random() * 1e9)}`,
  orderDate: "2026-12-01",
  shippingCents: 1250,
  miscellaneousCents: 0,
  lines: [
    { sku: "TST-ROSE-100", quantity: 2, unitPriceCents: 4150 },
    { sku: "TST-CEDAR-50", quantity: 1, unitPriceCents: 1825 },
  ],
  billTotalCents: 11375, // Release 5.2: the bill's total is required on a new invoice; here the items match it
  ...overrides,
}); // $83.00 + $18.25 + $12.50 shipping = $113.75

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  clerk = await createUser(db, { role: "listing" });
  await grant(clerk, ["payments.view"]);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'vendors')");
  const first = await itCall("POST", "", baseInvoice({ vendorName: "Purchasing Entry Supply", items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 10 }] }));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  vendorId = first.body.vendorId;
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("before the opening: Purchasing refuses to add invoices, and the opening waits for the payment move and the old files", async () => {
  const status = await call(world.admin, "GET", "/invoice-entry");
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, { open: false, canCreate: true, canEdit: true, canArchive: true });
  const refused = await call(world.admin, "POST", "/invoices", newInvoice());
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "invoice_entry_not_open");

  const opening = createInvoiceEntryOpening({ sequelize });
  let p = await opening.plan();
  assert.equal(p.opened, false);
  assert.ok(p.blockers.some((b) => /payment move hasn't run/.test(b)), JSON.stringify(p.blockers));
  await assert.rejects(opening.apply({ approvalRef: "TEST-R4", reason: "open invoice entry in tests" }), (e) => e.code === "opening_blocked");

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R4-MOVE", reason: "payment move for the Release 4 tests" });
  assert.equal(move.applied, true, JSON.stringify(move));

  // An old invoice file with no copy in private storage blocks it.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET invoiceAttachmentPath = '/srv/uploads/invoice-tracker-attachments/old-1.pdf' WHERE vendorId = :vendorId", {
    replacements: { vendorId },
  });
  p = await opening.plan();
  assert.equal(p.files.pending, 1);
  assert.ok(p.blockers.some((b) => /1 old file\(s\) are not copied into private storage yet \(1 invoice file\(s\), 0 payment proof\(s\)\)/.test(b)), JSON.stringify(p.blockers));
  await sequelize.query("UPDATE invoiceTrackerInvoices SET invoiceAttachmentPath = NULL WHERE vendorId = :vendorId", { replacements: { vendorId } });
  assert.deepEqual((await opening.plan()).blockers, []);
  assert.deepEqual(await owners(), ["legacy_route", "legacy_route", "legacy_route", "legacy_route", "legacy_route"]);
});

test("the opening step: dry run, approval and reason required, five audit rows, a second run changes nothing", async () => {
  const lines = [];
  const dry = await openScript.run({ argv: ["--dry-run"], sequelize, print: (l) => lines.push(l) });
  assert.equal(dry.exitCode, 0, lines.join("\n"));
  const text = lines.join("\n");
  assert.match(text, /invoice\.header_lines: legacy_route \(S0\)/);
  assert.match(text, /Payment move done: yes/);
  assert.match(text, /Old files without a copy in private storage: none/);
  assert.match(text, /Control checks: all \d+ pass/);
  assert.match(text, /Nothing blocks the opening\./);

  assert.equal((await openScript.run({ argv: ["--apply"], sequelize, print: () => {} })).exitCode, 2);
  await assert.rejects(createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "", reason: "no approval given" }), (e) => e.code === "approval_required");
  await assert.rejects(createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R4", reason: "no" }), (e) => e.code === "reason_required");
  assert.ok((await owners()).every((o) => o === "legacy_route"));

  const out = [];
  const applied = await openScript.run({ argv: ["--apply", "--approval", "TEST-R4-OPEN", "--reason", "Release 4 tests open invoice entry"], sequelize, print: (l) => out.push(l) });
  assert.equal(applied.exitCode, 0, out.join("\n"));
  assert.match(out.join("\n"), /Invoice entry is now open in Purchasing/);
  assert.ok((await owners()).every((o) => o === "service"));
  const stages = (await sequelize.query("SELECT DISTINCT stage, approvalRef FROM purchasingAuthority WHERE writeType IN ('invoice.header_lines', 'vendor.master')"))[0];
  assert.deepEqual(stages, [{ stage: "S5", approvalRef: "TEST-R4-OPEN" }]);
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'authority' AND reason = 'Release 4 tests open invoice entry'"), 5);
  const ev = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'invoice_entry.opened'");
  assert.equal(jsonOf(ev.afterJson).approvalRef, "TEST-R4-OPEN");

  const again = [];
  assert.equal((await openScript.run({ argv: ["--apply", "--approval", "TEST-R4-AGAIN", "--reason", "second run changes nothing"], sequelize, print: (l) => again.push(l) })).exitCode, 0);
  assert.match(again.join("\n"), /already open\. Nothing was changed\./);
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'authority' AND reason = 'second run changes nothing'"), 0);
  const verify = [];
  assert.equal((await openScript.run({ argv: ["--verify"], sequelize, print: (l) => verify.push(l) })).exitCode, 0, verify.join("\n"));
  assert.equal((await call(world.admin, "GET", "/invoice-entry")).body.open, true);
});

test("R4-2: without the invoices permissions a person can't add, edit or archive in Purchasing; a granted permission works", async () => {
  assert.deepEqual((await call(clerk, "GET", "/invoice-entry")).body, { open: true, canCreate: false, canEdit: false, canArchive: false });
  const add = await call(clerk, "POST", "/invoices", newInvoice());
  assert.equal(add.status, 403);
  assert.equal(add.body.permission, "invoices.create");
  await grant(clerk, ["invoices.create"]);
  const ok = await call(clerk, "POST", "/invoices", newInvoice());
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal((await call(clerk, "PUT", `/invoices/${ok.body.invoice.id}`, { notes: "x", expectedUpdatedAt: ok.body.invoice.updatedAt })).status, 403);
  assert.equal((await call(clerk, "POST", `/invoices/${ok.body.invoice.id}/archive`, {})).status, 403);
});

test("adding in Purchasing: a vendor is required, a line without a SKU is refused, money in cents, the same invoice in the Invoice Tracker", async () => {
  const noVendor = await call(world.admin, "POST", "/invoices", newInvoice({ vendorId: undefined }));
  assert.equal(noVendor.status, 400);
  assert.equal(noVendor.body.code, "vendor_required");
  const blankSku = await call(world.admin, "POST", "/invoices", newInvoice({ lines: [{ sku: " ", quantity: 1, unitPriceCents: 100 }] }));
  assert.equal(blankSku.status, 400);
  assert.equal(blankSku.body.code, "line_sku_required");
  const fraction = await call(world.admin, "POST", "/invoices", newInvoice({ shippingCents: 12.5 }));
  assert.equal(fraction.status, 400);
  assert.equal(fraction.body.field, "shippingCents");

  const res = await call(world.admin, "POST", "/invoices", newInvoice({ invoiceNumber: "PUR-1001", dueDate: "2027-01-15", dueDateChoice: "typed" }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const inv = res.body.invoice;
  assert.equal(inv.totalCents, 11375);
  assert.equal(inv.shippingCents, 1250);
  assert.deepEqual(inv.lines.map((l) => [l.sku, l.quantity, l.unitPriceCents]), [["TST-ROSE-100", 2, 4150], ["TST-CEDAR-50", 1, 1825]]);
  assert.equal(inv.typedDueDate, "2027-01-15");
  assert.match(inv.lines[0].itemName, /Rose Oud Eau de Parfum/, "the name comes from the product, as in the Invoice Tracker");

  const seen = await itCall("GET", `/${inv.id}`);
  assert.equal(seen.status, 200);
  assert.equal(seen.body.invoiceNumber, "PUR-1001");
  assert.equal(seen.body.totalAmount, 113.75);
  assert.equal(seen.body.paymentStatus, "credit");
  const ev = await one(sequelize, "SELECT afterJson FROM purchasingEvents WHERE action = 'invoice.created' AND invoiceId = :id", { id: inv.id });
  assert.equal(jsonOf(ev.afterJson).source, "purchasing");

  const dupe = await call(world.admin, "POST", "/invoices", newInvoice({ invoiceNumber: "pur-1001" }));
  assert.equal(dupe.status, 409);
  assert.equal(dupe.body.code, "duplicate_invoice");
});

test("editing in Purchasing: send only what changed; the save stamp is required and checked; R4-4 after receiving", async () => {
  const inv = (await call(world.admin, "POST", "/invoices", newInvoice())).body.invoice;
  const noStamp = await call(world.admin, "PUT", `/invoices/${inv.id}`, { notes: "no stamp" });
  assert.equal(noStamp.status, 400);
  assert.equal(noStamp.body.code, "expected_updated_at_required");

  const noted = await call(world.admin, "PUT", `/invoices/${inv.id}`, { notes: "box 2 of 3", expectedUpdatedAt: inv.updatedAt });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  assert.equal(noted.body.invoice.notes, "box 2 of 3");
  assert.equal(noted.body.invoice.totalCents, 11375, "everything not sent stays as it was");
  assert.equal(noted.body.invoice.lines.length, 2);

  const stale = await call(world.admin, "PUT", `/invoices/${inv.id}`, { notes: "overwrites?", expectedUpdatedAt: inv.updatedAt });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "STALE_INVOICE");

  // Received and one row received in the Invoice Tracker.
  const it1 = await itCall("PUT", `/${inv.id}`, {
    ...baseInvoice({ vendorId, vendorName: inv.vendorName, invoiceNumber: inv.invoiceNumber, notes: "box 2 of 3", shippingAmount: 12.5, items: [{ sku: "TST-ROSE-100", quantity: 2, unitPrice: 41.5 }, { sku: "TST-CEDAR-50", quantity: 1, unitPrice: 18.25 }] }),
    orderDate: "2026-12-01",
    shipmentStatus: "received",
    receivedDate: "2026-12-05",
    itemCheckStatus: "verified",
  });
  assert.equal(it1.status, 200, JSON.stringify(it1.body));
  const review = (await itCall("POST", `/${inv.id}/inbound-review`, {})).body;
  for (const row of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    await itCall("POST", `/${inv.id}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty });
  }
  assert.equal((await itCall("POST", `/${inv.id}/inbound-submit`, { rowIds: [review.rows[0].id] })).status, 200);

  const now = (await call(world.admin, "GET", `/invoices/${inv.id}/entry`)).body;
  assert.equal(now.receivingStarted, true);
  assert.deepEqual(now.lockedFields, ["vendor", "items", "shipmentStatus", "itemCheckStatus"]);
  const lines = await call(world.admin, "PUT", `/invoices/${inv.id}`, { lines: [{ sku: "TST-ROSE-100", quantity: 3, unitPriceCents: 4150 }], expectedUpdatedAt: now.updatedAt });
  assert.equal(lines.status, 409);
  assert.equal(lines.body.code, "locked_after_receiving");
  assert.deepEqual(lines.body.fields, ["items"]);
  const fixed = await call(world.admin, "PUT", `/invoices/${inv.id}`, { invoiceNumber: "PUR-FIXED-7", shippingCents: 1500, expectedUpdatedAt: now.updatedAt });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.invoice.invoiceNumber, "PUR-FIXED-7");
  assert.equal(fixed.body.invoice.totalCents, 11625);
});

test("archive and restore in Purchasing: refused with money on it (R4-3); without, archived, listed, restored", async () => {
  const paidInv = (await call(world.admin, "POST", "/invoices", newInvoice())).body.invoice;
  const paid = await itCall("POST", `/${paidInv.id}/partial-payments`, { amount: 20, paymentDate: "2026-12-02" });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const stamp = (await call(world.admin, "GET", `/invoices/${paidInv.id}/entry`)).body.updatedAt;
  assert.equal((await call(world.admin, "POST", `/invoices/${paidInv.id}/archive`, {})).body.code, "expected_updated_at_required");
  const refused = await call(world.admin, "POST", `/invoices/${paidInv.id}/archive`, { expectedUpdatedAt: stamp });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "invoice_has_money");
  assert.equal(refused.body.error, "This invoice has a $20.00 payment. Move or undo it first.");

  const inv = (await call(world.admin, "POST", "/invoices", newInvoice({ invoiceNumber: "PUR-ARCH-1" }))).body.invoice;
  const archived = await call(world.admin, "POST", `/invoices/${inv.id}/archive`, { expectedUpdatedAt: inv.updatedAt, reason: "entered twice" });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.invoice.isArchived, true);
  const listed = await call(world.admin, "GET", "/invoices/archived?search=PUR-ARCH");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.map((i) => i.invoiceNumber), ["PUR-ARCH-1"]);
  // The form still reads an archived invoice (read only), so Restore can send its save stamp; editing it is refused.
  const archivedView = await call(world.admin, "GET", `/invoices/${inv.id}/entry`);
  assert.equal(archivedView.status, 200);
  assert.equal(archivedView.body.isArchived, true);
  assert.equal(archivedView.body.updatedAt, archived.body.invoice.updatedAt);
  assert.equal((await call(world.admin, "PUT", `/invoices/${inv.id}`, { notes: "late change", expectedUpdatedAt: archivedView.body.updatedAt })).status, 404);
  const ev = await one(sequelize, "SELECT reason FROM purchasingEvents WHERE action = 'invoice.archived' AND invoiceId = :id", { id: inv.id });
  assert.equal(ev.reason, "entered twice");

  assert.equal(listed.body.items[0].id, inv.id);
  const restored = await call(world.admin, "POST", `/invoices/${inv.id}/restore`, { expectedUpdatedAt: archived.body.invoice.updatedAt });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.invoice.isArchived, false);
  assert.equal((await call(world.admin, "POST", `/invoices/${inv.id}/restore`, { expectedUpdatedAt: restored.body.invoice.updatedAt })).status, 404);
});

test("Dec 12: the vendor gave no invoice number: one is made from the order date, the next free one for that vendor", async () => {
  const add = (overrides) => call(world.admin, "POST", "/invoices", newInvoice({ invoiceNumber: undefined, noInvoiceNumber: true, orderDate: "2026-12-05", ...overrides }));
  const first = await add({ invoiceNumber: "typed but not used" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.invoice.invoiceNumber, "NONUM-2026-12-05");
  const ev = await one(sequelize, "SELECT afterJson FROM purchasingEvents WHERE action = 'invoice.created' AND invoiceId = :id", { id: first.body.invoice.id });
  assert.equal(jsonOf(ev.afterJson).noVendorInvoiceNumber, true);
  assert.equal(jsonOf(ev.afterJson).invoiceNumber, "NONUM-2026-12-05");

  // The vendor's next one with that order date gets -2; an archived invoice's number still counts as taken.
  const second = (await add()).body.invoice;
  assert.equal(second.invoiceNumber, "NONUM-2026-12-05-2");
  const archived = await call(world.admin, "POST", `/invoices/${second.id}/archive`, { expectedUpdatedAt: second.updatedAt, reason: "entered twice" });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal((await add()).body.invoice.invoiceNumber, "NONUM-2026-12-05-3");
  // A number typed by hand that looks the same counts as well.
  assert.equal((await call(world.admin, "POST", "/invoices", newInvoice({ invoiceNumber: "nonum-2026-12-05-4", orderDate: "2026-12-05" }))).status, 201);
  assert.equal((await add()).body.invoice.invoiceNumber, "NONUM-2026-12-05-5");

  // Another vendor, or another order date, starts again.
  const other = await createVendor(sequelize, { name: "Harbor Glass Trading" });
  assert.equal((await add({ vendorId: other })).body.invoice.invoiceNumber, "NONUM-2026-12-05");
  assert.equal((await add({ orderDate: "2026-12-04" })).body.invoice.invoiceNumber, "NONUM-2026-12-04");

  // Two people saving at the same moment get different numbers.
  const both = await Promise.all([add({ orderDate: "2026-12-06" }), add({ orderDate: "2026-12-06" })]);
  assert.deepEqual(both.map((r) => r.status), [201, 201], JSON.stringify(both.map((r) => r.body)));
  assert.deepEqual(both.map((r) => r.body.invoice.invoiceNumber).sort(), ["NONUM-2026-12-06", "NONUM-2026-12-06-2"]);

  // Without an order date there is nothing to make it from: the usual "required" answer.
  const noDate = await add({ orderDate: "" });
  assert.equal(noDate.status, 400);
  assert.match(noDate.body.error, /Invoice Number, and Order Date are required/);
  // Editing never makes a number: the flag is ignored and the number stays as it is.
  const firstNow = (await call(world.admin, "GET", `/invoices/${first.body.invoice.id}/entry`)).body;
  const edited = await call(world.admin, "PUT", `/invoices/${firstNow.id}`, { expectedUpdatedAt: firstNow.updatedAt, noInvoiceNumber: true, notes: "vendor sends no numbers" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.invoice.invoiceNumber, "NONUM-2026-12-05");
});

test("Dec 11: changing the received date moves the due date of 'Net 15 from received date'; saving catches up an invoice changed before", async () => {
  const made = await itCall("POST", "", baseInvoice({ vendorName: "Received Date Terms Supply", items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 10 }] }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const v = made.body.vendorId;
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  const created = await call(world.admin, "POST", "/invoices", newInvoice({ vendorId: v, shipmentStatus: "received", receivedDate: "2026-12-05" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const inv = created.body.invoice;
  const due = async () =>
    (await sequelize.query("SELECT DATE_FORMAT(dueDate, '%Y-%m-%d') AS d FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' ORDER BY id", { replacements: { id: inv.id }, type: "SELECT" })).map((r) => r.d);
  assert.deepEqual(await due(), ["2026-12-20"]);

  const moved = await call(world.admin, "PUT", `/invoices/${inv.id}`, { receivedDate: "2026-12-08", expectedUpdatedAt: inv.updatedAt });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(await due(), ["2026-12-23"]);

  // An invoice whose received date changed before this fix (its due date stayed): saving it, even only its notes, moves it.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = '2026-12-10' WHERE id = :id", { replacements: { id: inv.id } });
  const now = (await call(world.admin, "GET", `/invoices/${inv.id}/entry`)).body;
  const saved = await call(world.admin, "PUT", `/invoices/${inv.id}`, { notes: "received date checked", expectedUpdatedAt: now.updatedAt });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(await due(), ["2026-12-25"]);

  // The order date doesn't move a date counted from the received date.
  const ordered = await call(world.admin, "PUT", `/invoices/${inv.id}`, { orderDate: "2026-12-02", expectedUpdatedAt: saved.body.invoice.updatedAt });
  assert.equal(ordered.status, 200, JSON.stringify(ordered.body));
  assert.deepEqual(await due(), ["2026-12-25"]);

  // Net 30 from the invoice date: changing the order date (the invoice date in the Invoice Tracker) moves it.
  const other = await itCall("POST", "", baseInvoice({ vendorName: "Invoice Date Terms Supply", items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 10 }] }));
  await addTermsAgreement(sequelize, other.body.vendorId, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  const net30 = (await call(world.admin, "POST", "/invoices", newInvoice({ vendorId: other.body.vendorId }))).body.invoice;
  const dueOf = async (id) =>
    (await sequelize.query("SELECT DATE_FORMAT(dueDate, '%Y-%m-%d') AS d FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' ORDER BY id", { replacements: { id }, type: "SELECT" })).map((r) => r.d);
  assert.deepEqual(await dueOf(net30.id), ["2026-12-31"]);
  const redated = await call(world.admin, "PUT", `/invoices/${net30.id}`, { orderDate: "2026-12-03", expectedUpdatedAt: net30.updatedAt });
  assert.equal(redated.status, 200, JSON.stringify(redated.body));
  assert.deepEqual(await dueOf(net30.id), ["2027-01-02"]);
});
