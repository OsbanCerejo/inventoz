"use strict";

// Reads: the legacy status projection (addendum §24.5, display only), vendor balances (buckets, exposure
// basis, credit limit utilization, last confirmed credit), aging as of past dates across schedule changes,
// and the PurchasingQuery facade.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { PurchasingQuery } = require("../../../modules/purchasing").ledger;
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, addFacility, addCreditConfirmation, createInvoice, one } = require("./support/fixtures");

let sequelize;
let ledger;
let v;

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-04" });
  v = await createVendor(sequelize, { name: "Reads Vendor" });
});
after(() => sequelize.close());

const scheduled = async (vendorId, totalCents, { orderDate = "2026-11-01", override, paymentDueBy = null, paymentStatus = "unpaid" } = {}) => {
  const id = await createInvoice(sequelize, { vendorId, orderDate, totalCents, paymentDueBy, paymentStatus });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id, ...(override ? { override } : {}) }, ADMIN);
  return id;
};
const pay = (amountCents, allocations, extra = {}) => ledger.recordPayment({ requestId: rid("p"), vendorId: v, amountCents, allocations, ...extra }, ADMIN);
const projection = async (id) => (await ledger.query.invoiceSummary(id)).legacyProjection;

test("legacy projection: paid, partial, credit, unpaid; held amounts stay partial or credit; never written", async () => {
  const net = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };
  const a = await scheduled(v, 10000, { override: net });
  const b = await scheduled(v, 10000, { override: net });
  const c = await scheduled(v, 10000, { override: net, paymentDueBy: "2026-12-01", paymentStatus: "credit" });
  const d = await scheduled(v, 10000, { override: { schemaVersion: 1, type: "net", netDays: 10, basis: "received_date" } });
  await pay(10000, [{ invoiceId: a, amountCents: 6000 }], { date: "2026-11-20" });
  await ledger.allocate({ requestId: rid("al"), transactionId: 1, date: "2026-11-25", allocations: [{ invoiceId: a, amountCents: 4000 }] }, ADMIN);
  await pay(2500, [{ invoiceId: b, amountCents: 2500 }], { date: "2026-11-21" });
  await ledger.placeHold({ requestId: rid("h"), invoiceId: c, reason: "disputed_total" }, ADMIN);

  assert.deepEqual(await projection(a), {
    paymentStatus: "paid",
    paymentDate: "2026-11-25",
    paymentDueBy: null,
    partialPaymentAmountCents: null,
    noBalance: false,
    invoiceTracker: { paymentStatus: "unpaid", paymentDate: null, paymentDueBy: null, partialPaymentAmountCents: null },
    differences: ["paymentStatus", "paymentDate"],
    writtenToInvoiceTracker: false,
  });
  const pb = await projection(b);
  assert.deepEqual([pb.paymentStatus, pb.partialPaymentAmountCents, pb.paymentDueBy], ["partial", 2500, "2026-12-01"]);
  const pc = await projection(c);
  assert.deepEqual([pc.paymentStatus, pc.paymentDueBy, pc.differences], ["credit", "2026-12-01", []]);
  assert.equal((await ledger.query.invoiceSummary(c)).payableNowCents, 0, "a fully held invoice stays credit, with nothing payable");
  assert.equal((await projection(d)).paymentStatus, "unpaid");
  const legacy = await one(sequelize, "SELECT COUNT(*) AS n FROM invoiceTrackerInvoices WHERE paymentStatus = 'paid' OR partialPaymentAmount IS NOT NULL OR paymentDate IS NOT NULL");
  assert.equal(Number(legacy.n), 0);
  const unscheduled = await createInvoice(sequelize, { vendorId: v, totalCents: 100 });
  const s = await ledger.query.invoiceSummary(unscheduled);
  assert.deepEqual([s.scheduled, s.status, s.legacyProjection, s.totalCents], [false, "not_scheduled", null, 100]);
});

test("vendor balance: due-date buckets, held, credits and advances, exposure basis, limit utilization, last confirmed credit", async () => {
  await addFacility(sequelize, v, { limitCents: 50000, basis: "net", action: "require_reason" });
  await addCreditConfirmation(sequelize, v, { amountCents: 30000, on: "2026-11-01", source: "rep email" });
  await addCreditConfirmation(sequelize, v, { amountCents: 25000, on: "2026-11-24", source: "portal" });
  await addCreditConfirmation(sequelize, v, { amountCents: 99999, on: "2026-12-10", source: "future" });
  const due = (date, total) => scheduled(v, total, { override: { schemaVersion: 1, type: "fixed_date", fixedDate: date } });
  await due("2026-12-03", 1000); // overdue
  await due("2026-12-04", 2000); // today
  await due("2026-12-11", 3000); // 1–7 days
  await due("2026-12-12", 4000); // 8–30 days
  await due("2027-01-03", 5000); // 8–30 days (30)
  await due("2027-01-04", 6000); // later
  const waiting = await scheduled(v, 7000, { override: { schemaVersion: 1, type: "net", netDays: 5, basis: "ship_date" } });
  await ledger.placeHold({ requestId: rid("h"), invoiceId: waiting, amountCents: 700, reason: "missing" }, ADMIN);
  await pay(9000, []);
  await ledger.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 1000, categoryCode: "rebate" }, ADMIN);

  const b = await ledger.query.vendorBalance(v, { asOf: "2026-12-04" });
  assert.deepEqual(b.buckets, { overdue: 1000, today: 2000, d7: 3000, d30: 9000, later: 6000, nodate: 7000 });
  assert.equal(b.outstandingCents, 28000);
  assert.equal(b.overdueCents, 1000);
  assert.equal(b.heldCents, 700);
  assert.equal(b.payableNowCents, 27300);
  assert.equal(b.advancesCents, 9000);
  assert.equal(b.creditsCents, 1000);
  assert.equal(b.netCents, 18000);
  assert.equal(b.exposureBasis, "net");
  assert.equal(b.exposureCents, 18000);
  assert.equal(b.creditLimitCents, 50000);
  assert.equal(b.utilizationPct, 36);
  assert.equal(b.availableCents, 32000);
  assert.deepEqual([b.warn, b.over, b.creditLimitAction], [false, false, "require_reason"]);
  assert.deepEqual(b.lastConfirmedCredit, { availableCreditCents: 25000, confirmedOn: "2026-11-24", ageDays: 10, source: "portal" });
  assert.equal(b.nextDue.dueDate, "2026-12-04");
  assert.equal(b.oldestOverdue.dueDate, "2026-12-03");
  assert.equal(b.openInvoices, 7);

  // Gross basis ignores credits and advances; net exposure never goes below zero.
  const g = await createVendor(sequelize);
  await addFacility(sequelize, g, { limitCents: 10000, basis: "gross" });
  const gi = await createInvoice(sequelize, { vendorId: g, totalCents: 9000 });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: gi, override: { schemaVersion: 1, type: "fixed_date", fixedDate: "2026-12-30" } }, ADMIN);
  await ledger.recordPayment({ requestId: rid("p"), vendorId: g, amountCents: 20000 }, ADMIN);
  const gb = await ledger.query.vendorBalance(g);
  assert.deepEqual([gb.exposureCents, gb.netCents, gb.utilizationPct, gb.warn, gb.over], [9000, -11000, 90, true, false]);
  const n = await createVendor(sequelize);
  await addFacility(sequelize, n, { limitCents: 10000, basis: "net" });
  await ledger.recordPayment({ requestId: rid("p"), vendorId: n, amountCents: 500 }, ADMIN);
  const nb = await ledger.query.vendorBalance(n);
  assert.deepEqual([nb.exposureCents, nb.netCents, nb.utilizationPct], [0, -500, 0]);
  const none = await ledger.query.vendorBalance(await createVendor(sequelize));
  assert.deepEqual([none.creditLimitCents, none.utilizationPct, none.availableCents, none.lastConfirmedCredit], [null, null, null, null]);
  await assert.rejects(ledger.query.vendorBalance(999999), { status: 404 });
  await assert.rejects(ledger.query.vendorBalance(v, { asOf: "yesterday" }), { status: 400 });
});

test("aging as of past dates replays the schedule history: before a reschedule the old due dates, after it the new ones", async () => {
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  const inv = await scheduled(v, 30000, { orderDate: "2026-08-01" });
  ledger.clock.today = "2026-09-15";
  await pay(10000, [{ invoiceId: inv, amountCents: 10000 }], { date: "2026-09-15" });
  ledger.clock.today = "2026-10-10";
  await ledger.reschedule(
    { requestId: rid("rs"), invoiceId: inv, reason: "extension", date: "2026-10-10", rows: [{ amountCents: 20000, dueDate: "2026-12-15" }] },
    ADMIN
  );
  const at = (asOf) => ledger.query.aging({ asOf });
  assert.equal((await at("2026-07-31")).totalCents, 0, "before the invoice existed");
  assert.deepEqual((await at("2026-08-15")).totals, { current: 30000, a30: 0, a60: 0, a90: 0, a90p: 0, nodate: 0 });
  assert.deepEqual((await at("2026-09-20")).totals, { current: 0, a30: 20000, a60: 0, a90: 0, a90p: 0, nodate: 0 });
  assert.deepEqual((await at("2026-10-09")).totals, { current: 0, a30: 0, a60: 20000, a90: 0, a90p: 0, nodate: 0 });
  assert.deepEqual((await at("2026-10-10")).totals, { current: 20000, a30: 0, a60: 0, a90: 0, a90p: 0, nodate: 0 });
  assert.deepEqual((await at("2026-12-20")).totals, { current: 0, a30: 20000, a60: 0, a90: 0, a90p: 0, nodate: 0 });
  const byVendor = (await at("2026-12-20")).vendors;
  assert.equal(byVendor.length, 1);
  assert.equal(byVendor[0].vendorId, v);
});

test("PurchasingQuery: the read facade on the application's database", async () => {
  const inv = await scheduled(v, 1234, { override: { schemaVersion: 1, type: "prepaid" } });
  const s = await PurchasingQuery.invoiceSummary(inv, { asOf: "2026-12-04" });
  assert.equal(s.openCents, 1234);
  assert.equal(s.overdueCents, 1234);
  const c = await PurchasingQuery.controls({ today: "2026-12-04" });
  assert.equal(c.ok, true);
  assert.equal((await PurchasingQuery.dashboard({ today: "2026-12-04" })).outstandingCents, 1234);
});

test("credit facilities and confirmations: the dashboard's one-query reads give exactly Package V's per-vendor answers", async () => {
  const { createVendorServices } = require("../../../modules/purchasing/vendors/services");
  const vq = require("../../../modules/purchasing/vendors/public").createVendorQueries({ sequelize });
  const vendors = createVendorServices({ sequelize });
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    ids.push(await createVendor(sequelize));
  }
  const [a, b, c] = ids;
  await vendors.agreements.create(a, { kind: "credit_facility", effectiveFrom: "2026-01-01", creditLimitCents: 100000, exposureBasis: "gross" }, ADMIN);
  await vendors.agreements.create(a, { kind: "credit_facility", effectiveFrom: "2026-12-01", creditLimitCents: 250000, reviewOn: "2026-12-02" }, ADMIN);
  await vendors.agreements.create(b, { kind: "credit_facility", effectiveFrom: "2026-01-01", creditLimitCents: 5000, expiresOn: "2026-11-30" }, ADMIN);
  await vendors.agreements.create(c, { kind: "credit_facility", effectiveFrom: "2027-01-01", creditLimitCents: 7000 }, ADMIN);
  await addCreditConfirmation(sequelize, a, { amountCents: 1000, on: "2026-11-01" });
  await addCreditConfirmation(sequelize, a, { amountCents: 2000, on: "2026-11-03" });
  await addCreditConfirmation(sequelize, c, { amountCents: 3000, on: "2026-12-20" });
  const { getCreditFacilities, latestConfirmations } = require("../../../modules/purchasing/ledger/vendorTerms");
  for (const day of ["2026-06-01", "2026-11-30", "2026-12-04", "2027-01-02"]) {
    // eslint-disable-next-line no-await-in-loop
    const bulk = await getCreditFacilities(sequelize, day);
    // eslint-disable-next-line no-await-in-loop
    const conf = await latestConfirmations(sequelize, ids, day);
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      const f = await vq.getCreditFacility(id, day);
      const mine = bulk.get(id) || null;
      assert.deepEqual(
        mine && { agreementId: mine.agreementId, limit: mine.creditLimitCents, basis: mine.exposureBasis, reviewDue: mine.reviewDue },
        f && { agreementId: f.agreementId, limit: f.creditLimitCents, basis: f.exposureBasis, reviewDue: f.reviewDue },
        `facility of ${id} on ${day}`
      );
      // eslint-disable-next-line no-await-in-loop
      const vc = await vq.getLastCreditConfirmation(id, { asOf: day });
      const mc = conf.get(id) || null;
      assert.deepEqual(mc && [mc.availableCreditCents, mc.confirmedOn, mc.ageDays], vc && [vc.availableCreditCents, vc.confirmedOn, vc.ageDays], `confirmation of ${id} on ${day}`);
    }
  }
  const dash = await ledger.query.dashboard({ today: "2026-12-04" });
  assert.equal(dash.vendors.length, 0, "vendors without ledger activity are not listed");
  const bal = await ledger.query.vendorBalance(a, { asOf: "2026-12-04" });
  assert.deepEqual([bal.creditLimitCents, bal.exposureBasis, bal.creditReviewDue, bal.lastConfirmedCredit.availableCreditCents], [250000, "net", true, 2000]);
});

test("a migrated invoice's balance shows as unconfirmed until it is confirmed", async () => {
  const inv = await scheduled(v, 5000, { override: { schemaVersion: 1, type: "prepaid" } });
  assert.equal((await ledger.query.invoiceSummary(inv)).balanceUnconfirmed, false);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET isMigrated = 1 WHERE id = :inv", { replacements: { inv } });
  const s = await ledger.query.invoiceSummary(inv);
  assert.deepEqual([s.migrated, s.balanceUnconfirmed], [true, true]);
  assert.equal((await ledger.query.listInvoices({})).items[0].balanceUnconfirmed, true);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET balanceConfirmedAt = CURRENT_TIMESTAMP, balanceConfirmedBy = 1 WHERE id = :inv", { replacements: { inv } });
  assert.equal((await ledger.query.invoiceSummary(inv)).balanceUnconfirmed, false);
});

test("an invoice's page carries its vendor's code (stored, else derived), scheduled or not, for Pay this invoice", async () => {
  // Before Dec 7 the page passed an empty code to the payment form, which showed "Reads Vendor ()".
  const derived = `V${String(v).padStart(5, "0")}`;
  const inv = await scheduled(v, 5000, { override: { schemaVersion: 1, type: "prepaid" } });
  assert.equal((await ledger.query.invoiceSummary(inv)).vendorCode, derived);
  const unscheduled = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 700 });
  const u = await ledger.query.invoiceSummary(unscheduled);
  assert.deepEqual([u.scheduled, u.vendorCode], [false, derived]);
  await sequelize.query("UPDATE invoiceTrackerVendors SET vendorCode = 'RV-7' WHERE id = :v", { replacements: { v } });
  assert.equal((await ledger.query.invoiceSummary(inv)).vendorCode, "RV-7");
});

test("the invoice list by where the goods are: every invoice is in exactly one of the three", async () => {
  const make = async (number, receivedDate, inboundStatus, extra = {}) => {
    const id = await createInvoice(sequelize, { vendorId: v, number, receivedDate, totalCents: 1000, ...extra });
    await sequelize.query("UPDATE invoiceTrackerInvoices SET inboundStatus = :inboundStatus WHERE id = :id", { replacements: { id, inboundStatus } });
  };
  await make("G-ORDERED", null, "pending");
  await make("G-ARRIVED", "2026-12-02", "pending");
  await make("G-PART", "2026-12-02", "partial");
  await make("G-DONE", "2026-12-02", "done");
  await make("G-DONE-NO-DATE", null, "done");
  await make("G-PART-NO-DATE", null, "partial");
  await make("G-ARCHIVED", "2026-12-02", "pending", { isArchived: true });
  const numbers = async (filters) => (await ledger.query.listInvoices({ sort: "invoiceNumber", direction: "asc", ...filters })).items.map((i) => i.invoiceNumber);
  assert.deepEqual(await numbers({ goods: "not_received" }), ["G-ORDERED"]);
  assert.deepEqual(await numbers({ goods: "to_inbound" }), ["G-ARRIVED", "G-PART", "G-PART-NO-DATE"]);
  assert.deepEqual(await numbers({ goods: "inbound" }), ["G-DONE", "G-DONE-NO-DATE"]);
  assert.equal((await numbers({ goods: "" })).length, 6, "no filter: all that aren't archived");
  // Together with the other filters, and in the totals above the list.
  assert.deepEqual(await numbers({ goods: "to_inbound", archived: "only" }), ["G-ARCHIVED"]);
  assert.deepEqual(await numbers({ goods: "to_inbound", q: "PART" }), ["G-PART", "G-PART-NO-DATE"]);
  const page = await ledger.query.listInvoices({ goods: "to_inbound", pageSize: 2, page: 2 });
  assert.deepEqual([page.total, page.items.length], [3, 1]);
  for (const goods of ["nope", "toString", ["inbound", "to_inbound"]]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(ledger.query.listInvoices({ goods }), (e) => e.status === 400 && e.code === "bad_filter");
  }
});

test("the invoice list says why an open amount has no due date, and nothing once it has one or is paid", async () => {
  const received = { schemaVersion: 1, type: "net", netDays: 30, basis: "received_date" };
  const waiting = await scheduled(v, 10000, { override: received });
  const dated = await scheduled(v, 10000, { override: { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" } });
  const none = await scheduled(v, 10000);
  const bare = await createInvoice(sequelize, { vendorId: v, totalCents: 700 });
  const paid = await scheduled(v, 5000, { override: received });
  await pay(5000, [{ invoiceId: paid, amountCents: 5000 }], { date: "2026-11-20" });
  const by = new Map((await ledger.query.listInvoices({})).items.map((i) => [i.invoiceId, [i.status, i.nextDueDate, i.nextDueNote]]));
  assert.deepEqual(by.get(waiting), ["unpaid", null, "Waiting for received date"]);
  assert.deepEqual(by.get(dated), ["unpaid", "2026-12-01", null]);
  assert.deepEqual(by.get(none), ["unpaid", null, "No terms on file"]);
  assert.deepEqual(by.get(bare), ["not_scheduled", null, null]);
  assert.deepEqual(by.get(paid), ["paid", null, null]);
});
