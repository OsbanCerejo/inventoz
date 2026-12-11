"use strict";

// The credit limit decides what is due (CREDIT-BUCKET-PLAN.md, Part B) on the database: the switch, the owner's
// example, money oldest first (CB-1, CB-3), "this invoice only" with a reason (CB-7), Mark paid and Invoice Tracker
// payments staying put (rules 3, 4), moved money (rule 8), money taken off an invoice going back oldest first, a new
// invoice, a schedule changed by hand (CB-6), a line hold (rule 9), a limit changed, cancelled or expired (rule 10),
// invoices entered before Dec 1 (CB-8), switching on all or nothing, and the routes.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { createCreditLimitSwitch, createControlRuns } = require("../../../modules/purchasing/ledger/public");
const { createInvoiceTrackerAdapter } = require("../../../modules/purchasing/ledger/invoiceTrackerAdapter");
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, addFacility, createInvoice, rowsOf, one, count } = require("./support/fixtures");

const D = 100;
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "order_date" };
const quiet = { error: () => {}, log: () => {} };
let db;
let sequelize;
let app;
let ledger;
let sw;
const ids = {};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  app = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
});
after(async () => {
  await app.close();
  await sequelize.close();
});

const invoice = async (vendorId, number, orderDate, dollars, extra = {}) => {
  const id = await createInvoice(sequelize, { vendorId, number, orderDate, totalCents: dollars * D, ...extra });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id }, ADMIN);
  return id;
};

/** An invoice's open lines: [due date, dollars, source]. */
const due = async (invoiceId) =>
  (
    await rowsOf(
      sequelize,
      `SELECT DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate, o.amount - COALESCE((SELECT SUM(a.amount) FROM vendorApplications a WHERE a.obligationId = o.id AND a.status = 'active'), 0) AS openAmt,
              o.dueDateSource
         FROM invoiceObligations o WHERE o.invoiceId = :invoiceId AND o.status = 'active' ORDER BY o.dueDate, o.id`,
      { invoiceId }
    )
  )
    .filter((r) => Number(r.openAmt) > 0)
    .map((r) => [r.dueDate, Math.round(Number(r.openAmt)), r.dueDateSource]);

/** Where a transaction's money is now: [invoice number, dollars, pin reason]. */
const appsOf = async (transactionId) =>
  (
    await rowsOf(
      sequelize,
      `SELECT i.invoiceNumber, SUM(a.amount) AS amt, MAX(a.pinReason) AS pinReason FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
        WHERE a.transactionId = :transactionId AND a.status = 'active' GROUP BY i.invoiceNumber ORDER BY i.invoiceNumber`,
      { transactionId }
    )
  ).map((r) => [r.invoiceNumber, Math.round(Number(r.amt)), r.pinReason]);

const parsed = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const switchOn = (reason = "Start using the credit limits") => sw.set({ on: true, reason }, ADMIN);
const pay = (dollars, extra = {}) => ledger.recordPayment({ requestId: rid("pay"), vendorId: ids.abc, amountCents: dollars * D, ...extra }, ADMIN);

beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-09" });
  sw = createCreditLimitSwitch({ sequelize, ledger, today: () => ledger.clock.today, log: quiet });
  // The owner's example: ABC, limit $50,000, Net 30 from the order date.
  ids.abc = await createVendor(sequelize, { name: "ABC Supply" });
  await addTermsAgreement(sequelize, ids.abc, NET30);
  ids.facility = await addFacility(sequelize, ids.abc, { limitCents: 50000 * D });
  ids.i123 = await invoice(ids.abc, "123", "2026-12-04", 29000);
  ids.i2 = await invoice(ids.abc, "2", "2026-12-09", 65000);
});

test("off: nothing changes; switching on makes invoice 2's $44,000 over the limit due on its order date, with history", async () => {
  assert.deepEqual(await due(ids.i2), [["2027-01-08", 65000, "terms"]]);
  const r = await switchOn();
  assert.deepEqual(r.after, { on: true });
  assert.deepEqual(r.vendors.map((v) => [v.vendorId, v.changed.map((c) => [c.invoiceNumber, c.overCents / D])]), [[ids.abc, [["2", 44000]]]]);
  assert.deepEqual(await due(ids.i123), [["2027-01-03", 29000, "terms"]]);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 44000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  const ev = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'schedule.changed' AND entityId = :id ORDER BY id DESC LIMIT 1", { id: ids.i2 });
  assert.match(ev.reason, /^Credit limit: \$44,000\.00 doesn't fit in the \$50,000\.00 limit/);
  assert.equal(parsed(ev.afterJson).cause, "credit_limit");
  assert.equal(await count(sequelize, "invoiceObligations", "invoiceId = :id AND status = 'superseded'", { id: ids.i2 }), 1);
  const audit = await one(sequelize, "SELECT reason FROM purchasingSettingsAudit WHERE entityType = 'setting' AND entityKey = 'credit_limit_rule' ORDER BY id DESC LIMIT 1");
  assert.equal(audit.reason, "Start using the credit limits");
  // Running again changes nothing.
  const again = await ledger.applyCreditRule({ requestId: rid("again"), vendorId: ids.abc }, ADMIN);
  assert.deepEqual([again.applied.length, again.changed.length], [0, 0]);
});

test("the owner's payment: $44,000 put on invoice 2 goes oldest first; 123 is paid and invoice 2's $50,000 fits, due Jan 8", async () => {
  await switchOn();
  const r = await pay(44000, { allocations: [{ invoiceId: ids.i2, amountCents: 44000 * D }] });
  assert.deepEqual(await appsOf(r.transaction.id), [
    ["123", 29000, null],
    ["2", 15000, null],
  ]);
  assert.equal(r.transaction.unappliedCents, 0);
  assert.deepEqual(await due(ids.i123), []);
  assert.deepEqual(await due(ids.i2), [["2027-01-08", 50000, "terms"]]);
  const ev = await one(sequelize, "SELECT afterJson FROM purchasingEvents WHERE action = 'payment.recorded' AND entityId = :id", { id: r.transaction.id });
  assert.equal(parsed(ev.afterJson).oldestFirst, true);
});

test("this invoice only (vendor asked): the money stays on invoice 2 with its reason; a reason is required", async () => {
  await switchOn();
  await assert.rejects(pay(10000, { allocations: [{ invoiceId: ids.i2, amountCents: 10000 * D }], thisInvoiceOnly: true, pinReason: "" }), (e) => e.status === 400);
  const r = await pay(10000, { allocations: [{ invoiceId: ids.i2, amountCents: 10000 * D }], thisInvoiceOnly: true, pinReason: "ABC needs invoice 2 paid for their supplier" });
  assert.deepEqual(await appsOf(r.transaction.id), [["2", 10000, "ABC needs invoice 2 paid for their supplier"]]);
  assert.deepEqual(await due(ids.i123), [["2027-01-03", 29000, "terms"]]);
  // $55,000 left on invoice 2: $21,000 fits, $34,000 is over.
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 34000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
});

test("Mark paid pays that invoice only; an Invoice Tracker payment stays on its invoice", async () => {
  await switchOn();
  const m = await ledger.markInvoicePaid({ requestId: rid("mp"), invoiceId: ids.i2 }, ADMIN);
  assert.deepEqual(await appsOf(m.transaction.id), [["2", 65000, "Marked paid"]]);
  assert.deepEqual(await due(ids.i123), [["2027-01-03", 29000, "terms"]]);
  ids.i3 = await invoice(ids.abc, "3", "2026-12-09", 5000);
  const it = await pay(5000, { reference: "Invoice Tracker", allocations: [{ invoiceId: ids.i3, amountCents: 5000 * D }], thisInvoiceOnly: true, pinReason: "Entered in the Invoice Tracker" });
  assert.deepEqual(await appsOf(it.transaction.id), [["3", 5000, "Entered in the Invoice Tracker"]]);
});

test("a payment entered in the Invoice Tracker stays on its invoice (rule 4)", async () => {
  await switchOn();
  const it = createInvoiceTrackerAdapter({ sequelize, authority: null, today: () => "2026-12-09" });
  const r = await it.recordPayment({ invoiceId: ids.i2, amountCents: 2000 * D, date: "2026-12-09", requestId: rid("itpay") }, ADMIN, null);
  assert.deepEqual(await appsOf(r.transaction.id), [["2", 2000, "Entered in the Invoice Tracker"]]);
  assert.deepEqual(await due(ids.i123), [["2027-01-03", 29000, "terms"]]);
  const m = await it.markPaid({ invoiceId: ids.i123, date: "2026-12-09", requestId: rid("itmp") }, ADMIN, null);
  assert.deepEqual(await appsOf(m.transaction.id), [["123", 29000, "Marked paid in the Invoice Tracker"]]);
});

test("an advance and a credit go onto the oldest invoices by themselves", async () => {
  await switchOn();
  const adv = await pay(1000);
  assert.deepEqual(await appsOf(adv.transaction.id), [["123", 1000, null]]);
  const credit = await ledger.recordCredit({ requestId: rid("cr"), vendorId: ids.abc, amountCents: 500 * D, categoryCode: "damaged_goods", date: "2026-12-09" }, ADMIN);
  assert.deepEqual(await appsOf(credit.transaction.id), [["123", 500, null]]);
});

test("money taken off an invoice goes back onto the oldest one", async () => {
  await switchOn();
  const r = await pay(10000, { allocations: [{ invoiceId: ids.i2, amountCents: 10000 * D }], thisInvoiceOnly: true, pinReason: "Vendor asked for invoice 2" });
  const [app2] = await rowsOf(sequelize, "SELECT id FROM vendorApplications WHERE transactionId = :id AND status = 'active'", { id: r.transaction.id });
  await ledger.unallocate({ requestId: rid("un"), applicationId: app2.id, mode: "effective_today", reason: "Put on the wrong invoice" }, ADMIN);
  assert.deepEqual(await appsOf(r.transaction.id), [["123", 10000, null]]);
  // 123 has $19,000 left; invoice 2's $65,000: $31,000 fits, $34,000 is over.
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 34000, "credit_limit"],
    ["2027-01-08", 31000, "terms"],
  ]);
});

test("moved money stays on the invoice it was moved to, with the move's reason", async () => {
  await switchOn();
  const r = await pay(44000);
  await ledger.moveToInvoice({ requestId: rid("mv"), transactionId: r.transaction.id, fromInvoiceId: ids.i123, toInvoiceId: ids.i2, amountCents: 5000 * D, reason: "Vendor applied it to invoice 2" }, ADMIN);
  assert.deepEqual(await appsOf(r.transaction.id), [
    ["123", 24000, null],
    ["2", 20000, "Vendor applied it to invoice 2"],
  ]);
});

test("a new invoice is placed in the bucket as soon as it is entered", async () => {
  await switchOn();
  ids.i3 = await invoice(ids.abc, "3", "2026-12-10", 7000);
  assert.deepEqual(await due(ids.i3), [["2026-12-10", 7000, "credit_limit"]]);
});

test("a received date that changes moves the part inside the limit; the part over it stays due on the order date (Dec 11)", async () => {
  const v = await createVendor(sequelize, { name: "Received Terms Supply" });
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  await addFacility(sequelize, v, { limitCents: 20000 * D });
  const inv = await invoice(v, "R1", "2026-12-01", 25000, { receivedDate: "2026-12-05" });
  await switchOn();
  assert.deepEqual(await due(inv), [
    ["2026-12-01", 5000, "credit_limit"],
    ["2026-12-20", 20000, "terms"],
  ]);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = '2026-12-08' WHERE id = :inv", { replacements: { inv } });
  await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN);
  assert.deepEqual(await due(inv), [
    ["2026-12-01", 5000, "credit_limit"],
    ["2026-12-23", 20000, "terms"],
  ]);
  const again = await ledger.applyCreditRule({ requestId: rid("again"), vendorId: v }, ADMIN);
  assert.deepEqual([again.applied.length, again.changed.length], [0, 0], "the rule agrees with the moved dates");
});

test("an order date that changes moves both parts: the part over the limit to the new order date, the rest by as many days", async () => {
  await switchOn();
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 44000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET orderDate = '2026-12-10' WHERE id = :id", { replacements: { id: ids.i2 } });
  await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: ids.i2 }, ADMIN);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-10", 44000, "credit_limit"],
    ["2027-01-09", 21000, "terms"],
  ]);
  assert.deepEqual(await due(ids.i123), [["2027-01-03", 29000, "terms"]]);
  const again = await ledger.applyCreditRule({ requestId: rid("again"), vendorId: ids.abc }, ADMIN);
  assert.deepEqual([again.applied.length, again.changed.length], [0, 0]);
  // Ordered before invoice 123 now: invoice 2 is the oldest, so it fills the limit first and 123 goes over.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET orderDate = '2026-12-02' WHERE id = :id", { replacements: { id: ids.i2 } });
  await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: ids.i2 }, ADMIN);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-02", 15000, "credit_limit"],
    ["2027-01-01", 50000, "terms"],
  ]);
  assert.deepEqual(await due(ids.i123), [["2026-12-04", 29000, "credit_limit"]]);
});

test("a schedule changed by hand keeps its dates (CB-6)", async () => {
  await ledger.reschedule({ requestId: rid("rs"), invoiceId: ids.i2, reason: "ABC agreed to February", rows: [{ amountCents: 65000 * D, dueDate: "2027-02-01" }] }, ADMIN);
  await switchOn();
  assert.deepEqual(await due(ids.i2), [["2027-02-01", 65000, "extension"]]);
  // It still takes room in the limit: a new invoice doesn't fit at all.
  ids.i3 = await invoice(ids.abc, "3", "2026-12-10", 7000);
  assert.deepEqual(await due(ids.i3), [["2026-12-10", 7000, "credit_limit"]]);
});

test("a hold on one line freezes the invoice's dates until it is released (rule 9)", async () => {
  await switchOn();
  const [line] = await rowsOf(sequelize, "SELECT id FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' AND dueDateSource = 'credit_limit'", { id: ids.i2 });
  const h = await ledger.placeHold({ requestId: rid("hold"), invoiceId: ids.i2, obligationId: line.id, amountCents: 1000 * D, reason: "other", notes: "Short shipped" }, ADMIN);
  // 123 paid: there would be room for $50,000 of invoice 2, but its dates stay while the hold is on.
  await ledger.markInvoicePaid({ requestId: rid("mp"), invoiceId: ids.i123 }, ADMIN);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 44000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  await ledger.releaseHold({ requestId: rid("rel"), holdId: h.hold.id, reason: "Settled with ABC" }, ADMIN);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 15000, "credit_limit"],
    ["2027-01-08", 50000, "terms"],
  ]);
});

test("a higher limit, a cancelled limit and an expired one: invoices go back to their terms dates", async () => {
  await switchOn();
  // Raised to $100,000 (a new agreement replaces the old one): everything fits.
  await sequelize.query("UPDATE vendorAgreements SET creditLimit = 100000 WHERE id = :id", { replacements: { id: ids.facility } });
  await sw.afterFacilityChange(ids.abc, ADMIN);
  assert.deepEqual(await due(ids.i2), [["2027-01-08", 65000, "terms"]]);

  // Back to $50,000, then it expires: the nightly run puts invoice 2 back on its terms dates.
  await sequelize.query("UPDATE vendorAgreements SET creditLimit = 50000 WHERE id = :id", { replacements: { id: ids.facility } });
  await sw.afterFacilityChange(ids.abc, ADMIN);
  assert.equal((await due(ids.i2))[0][2], "credit_limit");
  await sequelize.query("UPDATE vendorAgreements SET expiresOn = '2026-12-09' WHERE id = :id", { replacements: { id: ids.facility } });
  ledger.clock.today = "2026-12-10";
  const night = await sw.runAll();
  assert.deepEqual(night.vendors.map((v) => [v.vendorId, v.changed]), [[ids.abc, 1]]);
  assert.deepEqual(await due(ids.i2), [["2027-01-08", 65000, "terms"]]);
  // No limit and nothing moved: money goes where it is put again.
  const r = await pay(1000, { allocations: [{ invoiceId: ids.i2, amountCents: 1000 * D }] });
  assert.deepEqual(await appsOf(r.transaction.id), [["2", 1000, null]]);
});

test("invoices entered before Dec 1 aren't counted: money put on them stays there", async () => {
  ids.old = await invoice(ids.abc, "OLD-1", "2026-11-15", 10000);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = '2026-11-20 10:00:00' WHERE id = :id", { replacements: { id: ids.old } });
  await switchOn();
  assert.deepEqual(await due(ids.old), [["2026-12-15", 10000, "terms"]]);
  const r = await pay(3000, { allocations: [{ invoiceId: ids.old, amountCents: 3000 * D }] });
  assert.deepEqual(await appsOf(r.transaction.id), [["OLD-1", 3000, null]]);
});

test("switched off: money goes where it is put; dates already changed stay", async () => {
  await switchOn();
  await sw.set({ on: false, reason: "Back to the old way for now" }, ADMIN);
  const r = await pay(5000, { allocations: [{ invoiceId: ids.i2, amountCents: 5000 * D }] });
  assert.deepEqual(await appsOf(r.transaction.id), [["2", 5000, null]]);
  assert.deepEqual(await due(ids.i2), [
    ["2026-12-09", 39000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  assert.equal((await sw.runAll()).off, true);
});

test("the nightly checks pass after the rule moved dates and money", async () => {
  await switchOn();
  await pay(44000, { allocations: [{ invoiceId: ids.i2, amountCents: 44000 * D }] });
  ids.i3 = await invoice(ids.abc, "3", "2026-12-10", 7000);
  await pay(1000, { allocations: [{ invoiceId: ids.i3, amountCents: 1000 * D }], thisInvoiceOnly: true, pinReason: "Vendor asked for invoice 3" });
  const r = await createControlRuns({ sequelize, today: () => "2026-12-10", log: quiet }).runNightly();
  assert.equal(r.result, "passed", JSON.stringify(r.checks ? r.checks.filter((c) => !c.ok) : r));
});

test("switching on is all or nothing", async () => {
  ids.xyz = await createVendor(sequelize, { name: "XYZ Trading" });
  await addFacility(sequelize, ids.xyz, { limitCents: 1000 * D });
  const failing = {
    within: (t) => {
      const l = ledger.within(t);
      return {
        applyCreditRule: async (input, actor) => {
          if (input.vendorId === ids.xyz) throw Object.assign(new Error("XYZ could not be worked out"), { status: 409 });
          return l.applyCreditRule(input, actor);
        },
      };
    },
  };
  const broken = createCreditLimitSwitch({ sequelize, ledger: failing, today: () => "2026-12-09", log: quiet });
  await assert.rejects(broken.set({ on: true, reason: "Start using the credit limits" }, ADMIN), /XYZ could not be worked out/);
  assert.deepEqual(await broken.describe().then((d) => d.on), false);
  assert.deepEqual(await due(ids.i2), [["2027-01-08", 65000, "terms"]]);
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityKey = 'credit_limit_rule'"), 0);
});

test("the routes: the switch and where money goes", async () => {
  const admin = await createUser(db, { role: "admin" });
  const clerk = await createUser(db, { role: "listing" });
  PermissionService.clearUserCache(admin.user.id);
  PermissionService.clearUserCache(clerk.user.id);
  const off = await app.request("GET", "/api/purchasing/settings/credit-limit-rule", { token: admin.token });
  assert.deepEqual([off.status, off.body.installed, off.body.on], [200, true, false]);
  assert.equal((await app.request("PUT", "/api/purchasing/settings/credit-limit-rule", { token: clerk.token, body: { on: true, reason: "Clerk tries" } })).status, 403);
  const short = await app.request("PUT", "/api/purchasing/settings/credit-limit-rule", { token: admin.token, body: { on: true, reason: "no" } });
  assert.deepEqual([short.status, short.body.code], [400, "reason_required"]);
  const on = await app.request("PUT", "/api/purchasing/settings/credit-limit-rule", { token: admin.token, body: { on: true, reason: "Start using the credit limits" } });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body.vendors.map((v) => v.changed.length), [1]);

  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments')");
  // A clerk without "view payments" can't ask.
  assert.notEqual((await app.request("GET", `/api/purchasing/credit-limit/vendors/${ids.abc}/where?amountCents=100`, { token: clerk.token })).status, 200);
  const where = await app.request("GET", `/api/purchasing/credit-limit/vendors/${ids.abc}/where?amountCents=${44000 * D}`, { token: admin.token });
  assert.equal(where.status, 200);
  assert.deepEqual(
    [where.body.active, where.body.limitCents, where.body.to.map((t) => [t.invoiceNumber, t.amountCents / D, t.paidInFull]), where.body.leftCents],
    [true, 50000 * D, [["123", 29000, true], ["2", 15000, false]], 0]
  );
  assert.deepEqual(where.body.countedInvoiceIds, [ids.i123, ids.i2]);
});
