"use strict";

// Vendor merge: dry run, the move itself (invoices, contacts, addresses, notes, documents, aliases, bank
// accounts), history kept on the source, refusals (ledger rows, invoice-number conflicts, bad targets),
// lock order under concurrency, idempotency, and an event for every step.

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
let checker;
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
  checker = await h.makeAdmin(db);
  await h.setFlag(db, admin.user, "vendors", "write");
  await h.setFlag(db, admin.user, "vendor_banking", "write");
  api = h.client(app, admin);
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const q = async (sql, replacements) => (await db.sequelize.query(sql, { replacements }))[0];

/** A duplicate vendor (created the Invoice Tracker way) with something of every kind attached, and the vendor that stays. */
const world = async () => {
  const sourceId = await h.legacyVendor(db, "Northwind Supply Co");
  const target = (await api.post(h.V, { name: "Northwind Fragrance Supply", confirmNotDuplicate: true })).body.vendor;
  const inv1 = await h.legacyInvoice(db, sourceId, { invoiceNumber: "NW-100" });
  const inv2 = await h.legacyInvoice(db, sourceId, { invoiceNumber: "NW-101", isArchived: true });
  const targetInv = await h.legacyInvoice(db, target.id, { invoiceNumber: "NW-100", isArchived: true });
  const S = `${h.V}/${sourceId}`;
  const T = `${h.V}/${target.id}`;
  const sContact = (await api.post(`${S}/contacts`, { name: "Source Primary", email: "src@northwind.example", isPrimary: true })).body.contact;
  const tContact = (await api.post(`${T}/contacts`, { name: "Target Primary", isPrimary: true })).body.contact;
  await api.put(`${S}/contacts/${sContact.id}/subscriptions`, { topic: "payment.reminder", channel: "email" });
  const sAddr = (await api.post(`${S}/addresses`, { addressType: "billing", line1: "1 Source St", isDefault: true })).body.address;
  const sAddr2 = (await api.post(`${S}/addresses`, { addressType: "returns", line1: "2 Source St", isDefault: true })).body.address;
  await api.post(`${T}/addresses`, { addressType: "billing", line1: "9 Target Ave", isDefault: true });
  const note = (await api.post(`${S}/notes`, { body: "Prefers wire transfers" })).body.note;
  await api.post(`${S}/aliases`, { alias: "NW Supply" });
  const [docId] = await db.sequelize.query(
    "INSERT INTO purchasingDocuments (ownerType, ownerId, vendorId, kind, sensitivity, storageKey, originalName, sizeBytes, sha256) VALUES ('vendor', :v, :v, 'contract', 'normal', 'test/merge-doc', 'c.pdf', 1, REPEAT('b', 64))",
    { replacements: { v: sourceId } }
  );
  const terms = (await api.post(`${S}/agreements`, { kind: "terms", effectiveFrom: "2026-01-01", termsJson: { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" } })).body.agreement;
  const bank1 = (await api.post(`${S}/bank-accounts`, { bankName: "First Test Bank", beneficiaryName: "Northwind Supply Co", accountNumber: h.FAKE.accountNumber, routingNumber: h.FAKE.routingNumber, isDefault: true })).body.bankAccount;
  await h.client(app, checker).post(`${S}/bank-accounts/${bank1.id}/approve`, {});
  await h.client(app, checker).post(`${S}/bank-accounts/${bank1.id}/verify`, { method: "Call-back to known number" });
  const bank2 = (await api.post(`${S}/bank-accounts`, { bankName: "Second Test Bank", beneficiaryName: "Northwind Supply Co", iban: h.FAKE.iban })).body.bankAccount;
  return { sourceId, target, inv1, inv2, targetInv, sContact, tContact, sAddr, sAddr2, note, docId, terms, bank1, bank2 };
};

test("preview lists what would move and changes nothing", async () => {
  const w = await world();
  const before = await q("SELECT COUNT(*) AS n FROM purchasingEvents");
  const res = await api.get(`${h.V}/${w.sourceId}/merge-preview?targetVendorId=${w.target.id}`);
  assert.equal(res.status, 200);
  const p = res.body;
  assert.equal(p.canMerge, true);
  assert.deepEqual(p.willMove.invoices.map((i) => i.id), [w.inv1, w.inv2]);
  assert.deepEqual(p.willMove.contacts.map((c) => [c.id, c.losesPrimary]), [[w.sContact.id, true]]);
  assert.deepEqual(p.willMove.addresses.map((a) => [a.id, a.losesDefault]), [[w.sAddr.id, true], [w.sAddr2.id, false]]);
  assert.equal(p.willMove.notes, 1);
  assert.deepEqual(p.willMove.documents.map((d) => d.id), [w.docId]);
  assert.deepEqual(p.willMove.aliases, ["NW Supply"]);
  assert.equal(p.willMove.newAlias, "Northwind Supply Co");
  assert.deepEqual(p.willMove.bankAccounts.map((b) => b.becomes.status), ["inactive", "inactive"]);
  assert.deepEqual(p.staysAsHistory, { agreements: 1, creditConfirmations: 0 });
  assert.deepEqual(await q("SELECT COUNT(*) AS n FROM purchasingEvents"), before);
  assert.equal((await q("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: w.inv1 }))[0].vendorId, w.sourceId);
});

test("merge moves everything, keeps the source as history, and writes an event for every step", async () => {
  const w = await world();
  const noReason = await api.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");

  const res = await api.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id, reason: "Same company typed two ways" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.moved.invoiceIds, [w.inv1, w.inv2]);

  const invoices = await q("SELECT id, vendorId, vendorName FROM invoiceTrackerInvoices WHERE id IN (:ids) ORDER BY id", { ids: [w.inv1, w.inv2] });
  assert.ok(invoices.every((i) => i.vendorId === w.target.id && i.vendorName === "Northwind Fragrance Supply"));

  const contacts = await q("SELECT id, vendorId, isPrimary FROM vendorContacts ORDER BY id");
  assert.deepEqual(contacts.map((c) => [c.id, c.vendorId, c.isPrimary]), [[w.sContact.id, w.target.id, 0], [w.tContact.id, w.target.id, 1]]);
  assert.equal((await vendorsPublic.getRecipients(w.target.id, "payment.reminder", "email")).length, 1, "subscriptions follow the contact");

  const addresses = await q("SELECT id, vendorId, addressType, isDefault FROM vendorAddresses WHERE id IN (:ids) ORDER BY id", { ids: [w.sAddr.id, w.sAddr2.id] });
  assert.deepEqual(addresses.map((a) => [a.vendorId, a.isDefault]), [[w.target.id, 0], [w.target.id, 1]]);
  assert.equal((await q("SELECT vendorId FROM vendorNotes WHERE id = :id", { id: w.note.id }))[0].vendorId, w.target.id);
  assert.deepEqual(await q("SELECT ownerId, vendorId FROM purchasingDocuments WHERE id = :id", { id: w.docId }), [{ ownerId: w.target.id, vendorId: w.target.id }]);

  const target = (await api.get(`${h.V}/${w.target.id}`)).body;
  assert.deepEqual(target.aliases.map((a) => a.alias).sort(), ["Northwind Supply Co", "NW Supply"].sort());
  assert.deepEqual(target.mergedFrom.map((m) => m.id), [w.sourceId]);

  const banks = await q("SELECT id, vendorId, status, verificationStatus, isDefault FROM vendorBankAccounts ORDER BY id");
  assert.deepEqual(banks.map((b) => [b.vendorId, b.status, b.verificationStatus, b.isDefault]), [
    [w.target.id, "inactive", "unverified", 0],
    [w.target.id, "inactive", "unverified", 0],
  ]);
  assert.equal((await q("SELECT COUNT(*) AS n FROM vendorBankingAudit WHERE action = 'merge_move'"))[0].n, 2);

  const source = (await api.get(`${h.V}/${w.sourceId}`)).body;
  assert.equal(source.status, "merged");
  assert.equal(source.mergedIntoVendorId, w.target.id);
  assert.equal(source.name, "Northwind Supply Co", "the source row stays as history, same id and name");
  assert.equal((await q("SELECT vendorId, status FROM vendorAgreements WHERE id = :id", { id: w.terms.id }))[0].vendorId, w.sourceId, "agreements stay as history");

  const actions = (await q("SELECT action FROM purchasingEvents WHERE requestId IS NULL AND action LIKE 'vendor.merge%' OR action IN ('vendor.merged','invoice.vendor_changed_by_merge','vendor.alias_added_by_merge') ORDER BY id")).map((e) => e.action);
  for (const step of ["invoices_moved", "contacts_moved", "addresses_moved", "notes_moved", "documents_moved", "bank_accounts_moved", "aliases_moved"]) {
    assert.ok(actions.includes(`vendor.merge.${step}`), step);
  }
  assert.ok(actions.includes("vendor.merged") && actions.includes("vendor.merge_received") && actions.includes("vendor.alias_added_by_merge"));
  assert.equal(actions.filter((a) => a === "invoice.vendor_changed_by_merge").length, 2);

  await assert.rejects(vendorsPublic.assertVendorUsable(w.sourceId), { status: 409, code: "vendor_merged" });
  // Nothing new attaches to the merged vendor through Purchasing.
  const late = await api.post(`${h.V}/${w.sourceId}/notes`, { body: "late note" });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, "vendor_merged");
  // Creating a vendor with the old name finds the target through the alias.
  const again = await api.post(h.V, { name: "northwind supply co" });
  assert.equal(again.status, 409);
});

test("invoices opened in the Invoice Tracker keep working after deactivation and merge", async () => {
  const w = await world();
  const it = (path) => app.request("GET", `/invoice-tracker${path}`, { token: admin.token });
  assert.equal((await api.post(`${h.V}/${w.sourceId}/deactivate`, { reason: "duplicate of Northwind Fragrance" })).status, 200);
  assert.equal((await it(`/${w.inv1}`)).status, 200);
  await api.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id, reason: "Same company typed two ways" });
  const opened = await it(`/${w.inv1}`);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.vendorId, w.target.id);
  assert.equal(opened.body.vendorName, "Northwind Fragrance Supply");
  const list = await it("/");
  assert.equal(list.status, 200);
  assert.ok(list.body.some((i) => i.id === w.inv1));
  const vendors = await it("/vendors");
  assert.ok(vendors.body.some((v) => v.id === w.sourceId), "the merged vendor row still exists for the Invoice Tracker");
});

test("refusals: ledger rows on the source, open invoice-number conflicts, self, inactive or merged targets", async () => {
  const w = await world();
  const merge = (sourceId, targetVendorId) => api.post(`${h.V}/${sourceId}/merge`, { targetVendorId, reason: "testing refusals here" });

  assert.equal((await merge(w.sourceId, w.sourceId)).body.code, "same_vendor");

  await db.sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 0 WHERE id = :id", { replacements: { id: w.targetInv } });
  const clash = await merge(w.sourceId, w.target.id);
  assert.equal(clash.status, 409);
  assert.equal(clash.body.code, "invoice_number_conflict");
  assert.deepEqual(clash.body.blockers[0].conflicts.map((c) => c.invoiceNumber), ["NW-100"]);
  await db.sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1 WHERE id = :id", { replacements: { id: w.targetInv } });

  await db.sequelize.query("INSERT INTO vendorTransactions (vendorId, type, amount, transactionDate) VALUES (:v, 'payment', '10.00', '2026-11-01')", { replacements: { v: w.sourceId } });
  const ledger = await merge(w.sourceId, w.target.id);
  assert.equal(ledger.status, 409);
  assert.equal(ledger.body.code, "source_has_ledger_rows");
  assert.equal(ledger.body.blockers[0].ledger.vendorTransactions, 1);
  const preview = await api.get(`${h.V}/${w.sourceId}/merge-preview?targetVendorId=${w.target.id}`);
  assert.equal(preview.body.canMerge, false);

  const third = (await api.post(h.V, { name: "Inactive Target Vendor" })).body.vendor;
  await api.post(`${h.V}/${third.id}/deactivate`, { reason: "closed for testing" });
  assert.equal((await merge(w.target.id, third.id)).body.code, "target_inactive");
  assert.equal((await merge(w.target.id, 999999)).status, 404);
  // Nothing moved by any refused attempt.
  assert.equal((await q("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: w.inv1 }))[0].vendorId, w.sourceId);
  assert.equal((await q("SELECT status FROM invoiceTrackerVendors WHERE id = :id", { id: w.sourceId }))[0].status, "active");
});

test("permission vendors.merge is required for merge and preview", async () => {
  const w = await world();
  const editor = h.client(app, await h.makeUser(db, ["vendors.view", "vendors.edit"]));
  assert.equal((await editor.get(`${h.V}/${w.sourceId}/merge-preview?targetVendorId=${w.target.id}`)).status, 403);
  assert.equal((await editor.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id, reason: "editor tries a merge" })).status, 403);
  const merger = h.client(app, await h.makeUser(db, ["vendors.view", "vendors.merge"]));
  assert.equal((await merger.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id, reason: "allowed merger merges" })).status, 200);
});

test("two opposite merges at the same moment: vendors are locked in id order, one wins, no deadlock leaks out", async () => {
  const a = (await api.post(h.V, { name: "Parallel Vendor One" })).body.vendor;
  const b = (await api.post(h.V, { name: "Parallel Vendor Two" })).body.vendor;
  await h.legacyInvoice(db, a.id, { invoiceNumber: "PA-1" });
  await h.legacyInvoice(db, b.id, { invoiceNumber: "PB-1" });
  const [r1, r2] = await Promise.all([
    api.post(`${h.V}/${a.id}/merge`, { targetVendorId: b.id, reason: "parallel merge one" }),
    api.post(`${h.V}/${b.id}/merge`, { targetVendorId: a.id, reason: "parallel merge two" }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  const statuses = (await q("SELECT status FROM invoiceTrackerVendors WHERE id IN (:ids) ORDER BY id", { ids: [a.id, b.id] })).map((r) => r.status).sort();
  assert.deepEqual(statuses, ["active", "merged"]);
  const owners = await q("SELECT DISTINCT vendorId FROM invoiceTrackerInvoices");
  assert.equal(owners.length, 1, "all invoices end on the surviving vendor");
});

test("merge is idempotent with a request id; a later merge sweeps invoices the Invoice Tracker attached to the old name", async () => {
  const w = await world();
  const body = { targetVendorId: w.target.id, reason: "Same company typed two ways", requestId: "merge-request-0001" };
  const first = await api.post(`${h.V}/${w.sourceId}/merge`, body);
  const replay = await api.post(`${h.V}/${w.sourceId}/merge`, body);
  assert.equal(first.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.deepEqual(replay.body.moved, first.body.moved);

  // The Invoice Tracker (unchanged) still resolves the old name to the merged row by normalizedName.
  const typed = await app.request("POST", "/invoice-tracker", {
    token: admin.token,
    body: { vendorName: "NORTHWIND supply co", invoiceNumber: "NW-200", orderDate: "2026-11-20", items: [], miscellaneousAmount: 0, shippingAmount: 0 },
  });
  assert.equal(typed.status, 201);
  assert.equal(typed.body.vendorId, w.sourceId);
  const sweep = await api.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: w.target.id, reason: "sweep late invoices" });
  assert.equal(sweep.status, 200);
  assert.equal(sweep.body.sweep, true);
  assert.deepEqual(sweep.body.moved.invoiceIds, [typed.body.id]);
  assert.equal((await q("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: typed.body.id }))[0].vendorId, w.target.id);
  // A merged vendor can't be merged somewhere else.
  const other = (await api.post(h.V, { name: "Some Other Vendor" })).body.vendor;
  assert.equal((await api.post(`${h.V}/${w.sourceId}/merge`, { targetVendorId: other.id, reason: "wrong second merge" })).body.code, "source_merged");
});
