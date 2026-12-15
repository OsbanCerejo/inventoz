"use strict";

// Effective-dated agreements (terms, credit facilities), the public queries the ledger uses
// (getEffectiveTerms, getCreditFacility, getLastCreditConfirmation), credit confirmations, and the terms schema.

const crypto = require("crypto");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const vendorsPublic = require("../../../modules/purchasing/vendors/public");
const purchasing = require("../../../modules/purchasing");
const { validateTerms } = require("../../../modules/purchasing/vendors/terms");

let db;
let app;
let admin;
let api;
let vendor;

const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };
const NET60 = { schemaVersion: 1, type: "net", netDays: 60, basis: "received_date" };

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
  vendor = (await api.post(h.V, { name: "Terms Test Vendor" })).body.vendor;
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const A = () => `${h.V}/${vendor.id}/agreements`;
const row = async (id) => (await db.sequelize.query("SELECT * FROM vendorAgreements WHERE id = :id", { replacements: { id } }))[0][0];

test("terms schema: every type validates; irrelevant, unknown or out-of-range keys are refused", () => {
  assert.deepEqual(validateTerms(NET30), NET30);
  assert.deepEqual(validateTerms({ schemaVersion: 1, type: "prepaid", netDays: null }), { schemaVersion: 1, type: "prepaid" });
  assert.deepEqual(validateTerms({ schemaVersion: 1, type: "due_on_receipt" }), { schemaVersion: 1, type: "due_on_receipt" });
  assert.deepEqual(validateTerms({ schemaVersion: 1, type: "fixed_date", fixedDate: "2027-01-15" }), { schemaVersion: 1, type: "fixed_date", fixedDate: "2027-01-15" });
  assert.deepEqual(validateTerms({ schemaVersion: 1, type: "installments", basis: "order_date", installments: { count: 3, intervalDays: 30, firstDueDays: 0 } }), {
    schemaVersion: 1,
    type: "installments",
    basis: "order_date",
    installments: { count: 3, intervalDays: 30, firstDueDays: 0 },
  });
  assert.deepEqual(validateTerms(JSON.stringify({ schemaVersion: 1, type: "deposit_balance", depositPercent: 33.33, netDays: 15, basis: "ship_date" })), {
    schemaVersion: 1,
    type: "deposit_balance",
    netDays: 15,
    basis: "ship_date",
    depositPercent: 33.33,
  });
  const refused = [
    { schemaVersion: 2, type: "net", netDays: 30, basis: "invoice_date" },
    { schemaVersion: 1, type: "net30" },
    { schemaVersion: 1, type: "net", basis: "invoice_date" },
    { schemaVersion: 1, type: "net", netDays: 30 },
    { schemaVersion: 1, type: "net", netDays: 30.5, basis: "invoice_date" },
    { schemaVersion: 1, type: "net", netDays: -1, basis: "invoice_date" },
    { schemaVersion: 1, type: "net", netDays: 30, basis: "payment_date" },
    { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date", fixedDate: "2027-01-01" },
    { schemaVersion: 1, type: "prepaid", discount: 2 },
    { schemaVersion: 1, type: "fixed_date", fixedDate: "2027-02-30" },
    { schemaVersion: 1, type: "installments", basis: "order_date", installments: { count: 1, intervalDays: 30, firstDueDays: 0 } },
    { schemaVersion: 1, type: "installments", basis: "order_date", installments: { count: 3, intervalDays: 30 } },
    { schemaVersion: 1, type: "deposit_balance", depositPercent: 100, netDays: 15, basis: "ship_date" },
    { schemaVersion: 1, type: "deposit_balance", depositPercent: 10.555, netDays: 15, basis: "ship_date" },
    "not json",
    [],
  ];
  refused.forEach((t) => assert.throws(() => validateTerms(t), { status: 400, code: "invalid_terms" }, JSON.stringify(t)));
});

test("a new terms agreement supersedes the previous one: effectiveTo = day before, status superseded, nothing else changes", async () => {
  const first = await api.post(A(), { kind: "terms", effectiveFrom: "2026-01-01", termsJson: NET30 });
  assert.equal(first.status, 201);
  const before = await row(first.body.agreement.id);

  const second = await api.post(A(), { kind: "terms", effectiveFrom: "2026-06-01", termsJson: NET60 });
  assert.equal(second.status, 201);
  assert.equal(second.body.agreement.supersedesId, first.body.agreement.id);
  assert.equal(second.body.agreement.status, "active");

  const old = await row(first.body.agreement.id);
  assert.equal(old.status, "superseded");
  assert.equal(old.effectiveTo, "2026-05-31");
  assert.deepEqual(old.termsJson, before.termsJson, "the old agreement's terms are never edited");
  assert.equal(old.effectiveFrom, before.effectiveFrom);
  assert.equal(old.createdAt.getTime(), before.createdAt.getTime());

  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, "2025-12-31")), null);
  assert.deepEqual((await vendorsPublic.getEffectiveTerms(vendor.id, "2026-01-01")).terms, NET30);
  assert.deepEqual((await vendorsPublic.getEffectiveTerms(vendor.id, "2026-05-31")).terms, NET30);
  const june = await vendorsPublic.getEffectiveTerms(vendor.id, "2026-06-01");
  assert.deepEqual(june.terms, NET60);
  assert.equal(june.agreementId, second.body.agreement.id);
  assert.equal(june.effectiveTo, null);

  const history = await api.get(A());
  assert.deepEqual(history.body.map((a) => a.status), ["active", "superseded"]);
  const events = await h.count(db, "SELECT COUNT(*) AS n FROM purchasingEvents WHERE action IN ('vendor.agreement_created','vendor.agreement_superseded')");
  assert.equal(events, 3);
});

test("preserved invoice terms: a new vendor agreement never changes an invoice's captured terms snapshot", async () => {
  const first = (await api.post(A(), { kind: "terms", effectiveFrom: "2026-01-01", termsJson: NET30 })).body.agreement;
  const invoiceId = await h.legacyInvoice(db, vendor.id, { orderDate: "2026-02-10" });
  const captured = await vendorsPublic.getEffectiveTerms(vendor.id, "2026-02-10");
  await db.sequelize.query(
    "INSERT INTO invoiceTerms (invoiceId, vendorId, agreementId, termsJson, basisDate, source) VALUES (:invoiceId, :vendorId, :agreementId, :terms, '2026-02-10', 'vendor_default')",
    { replacements: { invoiceId, vendorId: vendor.id, agreementId: captured.agreementId, terms: JSON.stringify(captured.terms) } }
  );
  const [[snapBefore]] = await db.sequelize.query("SELECT * FROM invoiceTerms WHERE invoiceId = :invoiceId", { replacements: { invoiceId } });

  await api.post(A(), { kind: "terms", effectiveFrom: "2026-03-01", termsJson: NET60 });

  const [[snapAfter]] = await db.sequelize.query("SELECT * FROM invoiceTerms WHERE invoiceId = :invoiceId", { replacements: { invoiceId } });
  assert.deepEqual(snapAfter, snapBefore);
  assert.deepEqual((await row(first.id)).termsJson, NET30);
  // The ledger's lookup for the invoice's order date still answers with the original agreement.
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, "2026-02-10")).agreementId, first.id);
});

test("a new agreement must start after the newest one; effectiveTo can't be set by hand", async () => {
  await api.post(A(), { kind: "terms", effectiveFrom: "2026-06-01", termsJson: NET30 });
  for (const from of ["2026-06-01", "2026-01-01"]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await api.post(A(), { kind: "terms", effectiveFrom: from, termsJson: NET60 });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, "agreement_date_conflict");
  }
  const manual = await api.post(A(), { kind: "terms", effectiveFrom: "2026-07-01", effectiveTo: "2026-08-01", termsJson: NET60 });
  assert.equal(manual.status, 400);
  const badTerms = await api.post(A(), { kind: "terms", effectiveFrom: "2026-07-01", termsJson: { schemaVersion: 1, type: "net" } });
  assert.equal(badTerms.status, 400);
  assert.equal(badTerms.body.code, "invalid_terms");
  const mixed = await api.post(A(), { kind: "terms", effectiveFrom: "2026-07-01", termsJson: NET60, creditLimitCents: 100 });
  assert.equal(mixed.status, 400);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM vendorAgreements"), 1);
});

test("a future-dated agreement can be deleted and its predecessor governs again; so can one that started", async () => {
  const current = (await api.post(A(), { kind: "terms", effectiveFrom: "2026-01-01", termsJson: NET30 })).body.agreement;
  const future = (await api.post(A(), { kind: "terms", effectiveFrom: "2099-01-01", termsJson: NET60 })).body.agreement;
  assert.equal((await row(current.id)).effectiveTo, "2098-12-31");
  // Before the future agreement starts, the superseded one is still the one in force.
  const today = (await db.sequelize.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d"))[0][0].d;
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, today)).agreementId, current.id);
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, "2099-01-01")).agreementId, future.id);

  const noReason = await api.del(`${A()}/${future.id}`, {});
  assert.equal(noReason.status, 400);
  const deleted = await api.del(`${A()}/${future.id}`, { reason: "vendor withdrew the offer" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.agreement.status, "cancelled");
  assert.equal(deleted.body.replacedBy.id, current.id);
  const restored = await row(current.id);
  assert.equal(restored.status, "active");
  assert.equal(restored.effectiveTo, null);
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, "2099-06-01")).agreementId, current.id);

  const twice = await api.del(`${A()}/${future.id}`, { reason: "delete it again" });
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, "agreement_deleted");
  // After a deletion the next agreement may start again any time after the restored one.
  const next = await api.post(A(), { kind: "terms", effectiveFrom: "2027-01-01", termsJson: NET60 });
  assert.equal(next.status, 201);

  // The one that started: the next one is left as it is, and nothing covers the days before it.
  const started = await api.del(`${A()}/${current.id}`, { reason: "recorded by mistake" });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.replacedBy, null);
  assert.equal(await vendorsPublic.getEffectiveTerms(vendor.id, "2026-06-01"), null);
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, "2027-01-01")).agreementId, next.body.agreement.id);
  assert.equal((await row(next.body.agreement.id)).supersedesId, null);
  assert.deepEqual((await api.get(A())).body.map((a) => a.id), [next.body.agreement.id], "deleted agreements leave the list");
});

test("credit facilities: limit in cents, supersession, expiry, review flag; history kept", async () => {
  const first = await api.post(A(), { kind: "credit_facility", effectiveFrom: "2026-01-01", creditLimitCents: 2500000, reviewOn: "2026-03-01" });
  assert.equal(first.status, 201);
  assert.equal(first.body.agreement.creditLimitCents, 2500000);
  assert.equal(first.body.agreement.exposureBasis, "net");
  assert.equal(first.body.agreement.creditLimitAction, "warn");
  assert.equal((await row(first.body.agreement.id)).creditLimit, "25000.00");

  const feb = await vendorsPublic.getCreditFacility(vendor.id, "2026-02-01");
  assert.equal(feb.creditLimitCents, 2500000);
  assert.equal(feb.reviewDue, false);
  assert.equal((await vendorsPublic.getCreditFacility(vendor.id, "2026-03-15")).reviewDue, true);

  const raised = await api.post(A(), {
    kind: "credit_facility",
    effectiveFrom: "2026-04-01",
    creditLimitCents: 5000001,
    exposureBasis: "gross",
    creditLimitAction: "require_reason",
    expiresOn: "2026-12-31",
  });
  assert.equal(raised.status, 201);
  assert.equal((await vendorsPublic.getCreditFacility(vendor.id, "2026-03-31")).creditLimitCents, 2500000);
  const apr = await vendorsPublic.getCreditFacility(vendor.id, "2026-04-01");
  assert.equal(apr.creditLimitCents, 5000001);
  assert.equal(apr.exposureBasis, "gross");
  assert.equal(apr.creditLimitAction, "require_reason");
  assert.equal(await vendorsPublic.getCreditFacility(vendor.id, "2027-01-01"), null, "expired facility is not in force");
  assert.equal((await row(first.body.agreement.id)).creditLimit, "25000.00", "the old limit row is history, unchanged");

  for (const body of [
    { kind: "credit_facility", effectiveFrom: "2026-05-01" },
    { kind: "credit_facility", effectiveFrom: "2026-05-01", creditLimitCents: 10.5 },
    { kind: "credit_facility", effectiveFrom: "2026-05-01", creditLimitCents: -100 },
    { kind: "credit_facility", effectiveFrom: "2026-05-01", creditLimitCents: 100, expiresOn: "2026-04-30" },
    { kind: "credit_facility", effectiveFrom: "2026-05-01", creditLimitCents: 100, termsJson: NET30 },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await api.post(A(), body)).status, 400, JSON.stringify(body));
  }
});

test("other kinds (rebate, pricing) are history records that don't supersede each other", async () => {
  await api.post(A(), { kind: "rebate", effectiveFrom: "2026-01-01", conditions: "2% back over $50k a quarter" });
  await api.post(A(), { kind: "rebate", effectiveFrom: "2026-01-01", conditions: "Second rebate program" });
  const list = await api.get(`${A()}?kind=rebate`);
  assert.equal(list.body.length, 2);
  assert.ok(list.body.every((a) => a.status === "active"));
});

test("public queries run inside the caller's transaction and through the module index", async () => {
  await api.post(A(), { kind: "terms", effectiveFrom: "2026-01-01", termsJson: NET30 });
  const result = await db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query("SELECT id FROM invoiceTrackerVendors WHERE id = :id FOR UPDATE", { replacements: { id: vendor.id }, transaction });
    return purchasing.vendors.getEffectiveTerms(vendor.id, "2026-08-01", { transaction });
  });
  assert.deepEqual(result.terms, NET30);
  await assert.rejects(vendorsPublic.getEffectiveTerms(vendor.id, "2026-13-01"), { status: 400 });
  assert.equal((await vendorsPublic.getEffectiveTerms(vendor.id, new Date("2026-08-01T12:00:00Z"))).terms.netDays, 30);
  const own = vendorsPublic.createVendorQueries({ sequelize: db.sequelize });
  assert.equal((await own.getEffectiveTerms(vendor.id, "2026-08-01")).terms.type, "net");
});

test("credit confirmations: add and list; the latest is shown with its age; future dates refused", async () => {
  const add = (body) => api.post(`${h.V}/${vendor.id}/credit-confirmations`, body);
  assert.equal((await add({ availableCreditCents: 1200000, confirmedOn: "2026-10-01", source: "AR email" })).status, 201);
  const latest = await add({ availableCreditCents: 875050, confirmedOn: "2026-11-20", source: "phone call with AR" });
  assert.equal(latest.status, 201);
  assert.equal((await add({ availableCreditCents: 1, confirmedOn: "2099-01-01" })).status, 400);
  assert.equal((await add({ availableCreditCents: 12.34, confirmedOn: "2026-11-01" })).status, 400);

  const list = await api.get(`${h.V}/${vendor.id}/credit-confirmations`);
  assert.equal(list.body.items.length, 2);
  assert.equal(list.body.latest.availableCreditCents, 875050);
  assert.ok(Number.isInteger(list.body.latest.ageDays) && list.body.latest.ageDays >= 0);

  const asOf = await vendorsPublic.getLastCreditConfirmation(vendor.id, { asOf: "2026-11-30" });
  assert.equal(asOf.availableCreditCents, 875050);
  assert.equal(asOf.ageDays, 10);
  assert.equal((await vendorsPublic.getLastCreditConfirmation(vendor.id, { asOf: "2026-10-15" })).availableCreditCents, 1200000);
  assert.equal(await vendorsPublic.getLastCreditConfirmation(vendor.id, { asOf: "2026-09-01" }), null);

  const eff = await api.get(`${h.V}/${vendor.id}/effective?onDate=2026-11-30`);
  assert.equal(eff.status, 200);
  assert.equal(eff.body.lastCreditConfirmation.ageDays, 10);
  assert.equal(eff.body.terms, null);
});

test("an agreement's documentId must be a document of the same vendor", async () => {
  const other = (await api.post(h.V, { name: "Another Terms Vendor" })).body.vendor;
  const [docId] = await db.sequelize.query(
    "INSERT INTO purchasingDocuments (ownerType, ownerId, vendorId, kind, sensitivity, storageKey, originalName, sizeBytes, sha256) VALUES ('vendor', :v, :v, 'credit_agreement', 'financial', 'test/x1', 'x.pdf', 1, REPEAT('a', 64))",
    { replacements: { v: other.id } }
  );
  const wrongDoc = await api.post(A(), { kind: "credit_facility", effectiveFrom: "2026-01-01", creditLimitCents: 100, documentId: docId });
  assert.equal(wrongDoc.status, 400);
  assert.equal(wrongDoc.body.code, "invalid_document");
});
