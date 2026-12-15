"use strict";

// Editing a vendor agreement in place (Dec 14, the owner): the agreement changes as if it always said that, its old
// values stay in the history, and invoices still owing that use the vendor's terms follow the edited terms (the owner
// chose "move open invoices"): paid parts keep their dates, a schedule changed by hand and a hold on one line keep
// theirs (listed with why). Moving the start date moves the end of the agreement before it. A credit limit edited
// runs the credit-limit rule in the same save. The preview does the same work and rolls it back.
// Deleting one (Dec 15, the owner) works the same way: the agreement before it takes over its dates, and invoices still
// owing follow it; with nothing left for their order date, they keep their dates.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("../vendors/helpers");
const { createCreditLimitSwitch } = require("../../../modules/purchasing/ledger/public");
const { planFollow } = require("../../../modules/purchasing/ledger/followTerms");
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, addFacility, createInvoice, rowsOf, one, count, ledgerSnapshot } = require("./support/fixtures");

const D = 100;
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };
const NET45 = { ...NET30, netDays: 45 };
const NET60 = { ...NET30, netDays: 60 };
const quiet = { error: () => {}, log: () => {} };

let db;
let sequelize;
let app;
let ledger;
let api;
const ids = {};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await h.checkSchema(db);
  app = await h.mountApp();
});
after(async () => {
  await app.close();
  await sequelize.close();
});

beforeEach(async () => {
  await reset();
  const admin = await h.makeAdmin(db);
  await h.setFlag(db, admin.user, "vendors", "write");
  api = h.client(app, admin);
  ledger = makeLedger(sequelize, { today: "2026-12-14" });
  ids.v = await createVendor(sequelize, { name: "Terms Edit Supply" });
  ids.terms = await addTermsAgreement(sequelize, ids.v, NET30);
});

const invoice = async (number, orderDate, dollars, { vendorId = ids.v, capture = {}, ...extra } = {}) => {
  const id = await createInvoice(sequelize, { vendorId, number, orderDate, totalCents: dollars * D, ...extra });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id, ...capture }, ADMIN);
  return id;
};

const pay = (invoiceId, dollars, date = "2026-12-10") =>
  ledger.recordPayment({ requestId: rid("pay"), vendorId: ids.v, amountCents: dollars * D, date, allocations: [{ invoiceId, amountCents: dollars * D }] }, ADMIN);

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

const path = (agreementId = ids.terms) => `${h.V}/${ids.v}/agreements/${agreementId}`;
const preview = (body, agreementId) => api.post(`${path(agreementId)}/edit-preview`, body);
const save = (body, agreementId) => api.put(path(agreementId), body);
const previewDelete = (agreementId) => api.post(`${path(agreementId)}/delete-preview`, {});
const del = (agreementId, reason = "Recorded by mistake") => api.del(path(agreementId), { reason });
const parsed = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const agreementRow = (id) => one(sequelize, "SELECT * FROM vendorAgreements WHERE id = :id", { id });

/** The invoices a preview or save reports: [number, [due, dollars] before, [due, dollars] after]. */
const reported = (body) =>
  body.invoices.map((i) => [i.invoiceNumber, i.before.map((l) => [l.dueDate, l.amountCents / D]), i.after.map((l) => [l.dueDate, l.amountCents / D])]);

test("Net 30 → Net 45: open invoices move, paid parts stay, history is kept; the preview showed it and changed nothing", async () => {
  const a1 = await invoice("A-1", "2026-12-05", 1200);
  const a2 = await invoice("A-2", "2026-12-01", 1000);
  await pay(a2, 400);
  assert.deepEqual(await due(a1), [["2027-01-04", 1200, "terms"]]);
  assert.deepEqual(await due(a2), [["2026-12-31", 600, "terms"]]);

  const body = { termsJson: NET45, reason: "The vendor always gave us Net 45" };
  const snapshot = await ledgerSnapshot(sequelize);
  const before = await agreementRow(ids.terms);
  const p = await preview(body);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.preview, true);
  assert.deepEqual(
    p.body.changes.map((c) => [c.field, c.from.netDays, c.to.netDays]),
    [["termsJson", 30, 45]]
  );
  const expected = [
    ["A-1", [["2027-01-04", 1200]], [["2027-01-19", 1200]]],
    ["A-2", [["2026-12-31", 600]], [["2027-01-15", 600]]],
  ];
  assert.deepEqual(reported(p.body), expected);
  assert.deepEqual(p.body.leftAlone, []);
  // The preview changed nothing.
  assert.equal(await ledgerSnapshot(sequelize), snapshot);
  assert.deepEqual(await agreementRow(ids.terms), before);
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'vendor.agreement_edited'"), 0);

  const s = await save(body);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.preview, false);
  assert.deepEqual(reported(s.body), expected);
  assert.equal(s.body.agreement.terms.netDays, 45);
  assert.equal(s.body.agreement.editable, true);
  assert.deepEqual(await due(a1), [["2027-01-19", 1200, "terms"]]);
  assert.deepEqual(await due(a2), [["2027-01-15", 600, "terms"]]);
  // The paid part keeps its date: the line was split, the $400 stays on Dec 31.
  const paid = await rowsOf(
    sequelize,
    "SELECT DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate, amount FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' ORDER BY dueDate",
    { id: a2 }
  );
  assert.deepEqual(paid.map((r) => [r.dueDate, Number(r.amount)]), [["2026-12-31", 400], ["2027-01-15", 600]]);
  // The invoice's terms follow; the agreement keeps its id, start date and status.
  const it = await one(sequelize, "SELECT agreementId, termsJson, source FROM invoiceTerms WHERE invoiceId = :id", { id: a1 });
  assert.equal(it.agreementId, ids.terms);
  assert.equal(it.source, "vendor_default");
  assert.equal(parsed(it.termsJson).netDays, 45);
  const row = await agreementRow(ids.terms);
  assert.equal(parsed(row.termsJson).netDays, 45);
  assert.equal(row.effectiveFrom, before.effectiveFrom);
  assert.equal(row.status, "active");
  // History: the old values and the reason on the agreement; the schedule change with its cause on the invoice.
  const ev = await one(sequelize, "SELECT beforeJson, afterJson, reason FROM purchasingEvents WHERE action = 'vendor.agreement_edited' AND entityId = :id", { id: String(ids.terms) });
  assert.equal(parsed(ev.beforeJson).terms.netDays, 30);
  assert.deepEqual(parsed(ev.afterJson).changed, ["termsJson"]);
  assert.equal(ev.reason, "The vendor always gave us Net 45");
  const sc = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'schedule.changed' AND invoiceId = :id ORDER BY id DESC LIMIT 1", { id: a1 });
  assert.equal(parsed(sc.afterJson).cause, "agreement_edited");
  assert.match(sc.reason, /^The vendor's terms were edited \(Net 30 from invoice date → Net 45 from invoice date\): The vendor always gave us Net 45$/);
});

test("what keeps its dates: changed by hand, a hold on one line, a typed due date, archived, paid, another vendor's", async () => {
  const hand = await invoice("H-1", "2026-12-02", 500);
  await ledger.reschedule({ requestId: rid("rs"), invoiceId: hand, reason: "The vendor agreed to February", rows: [{ amountCents: 500 * D, dueDate: "2027-02-01" }] }, ADMIN);
  const held = await invoice("L-1", "2026-12-02", 300);
  const line = await one(sequelize, "SELECT id FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id: held });
  await ledger.placeHold({ requestId: rid("h"), invoiceId: held, obligationId: line.id, reason: "price", amountCents: 100 * D }, ADMIN);
  const typed = await invoice("T-1", "2026-12-02", 400, { paymentDueBy: "2027-03-01", capture: { dueDateChoice: "typed" } });
  const archived = await invoice("X-1", "2026-12-02", 200);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1 WHERE id = :id", { replacements: { id: archived } });
  const paidUp = await invoice("P-1", "2026-12-02", 100);
  await pay(paidUp, 100);
  const other = await createVendor(sequelize, { name: "Other Supply" });
  await addTermsAgreement(sequelize, other, NET30);
  const theirs = await invoice("O-1", "2026-12-02", 700, { vendorId: other });
  const before = {
    hand: await due(hand),
    held: await due(held),
    typed: await due(typed),
    archived: await due(archived),
    theirs: await due(theirs),
  };
  const paidLines = await rowsOf(sequelize, "SELECT * FROM invoiceObligations WHERE invoiceId = :id ORDER BY id", { id: paidUp });

  const s = await save({ termsJson: NET45, reason: "The vendor always gave us Net 45" });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.invoices, []);
  assert.deepEqual(
    s.body.leftAlone.map((l) => [l.invoiceNumber, l.why]),
    [
      ["H-1", "hand_changed"],
      ["L-1", "line_hold"],
    ]
  );
  assert.match(s.body.leftAlone[0].whyText, /changed by hand/);
  assert.deepEqual(
    {
      hand: await due(hand),
      held: await due(held),
      typed: await due(typed),
      archived: await due(archived),
      theirs: await due(theirs),
    },
    before
  );
  assert.deepEqual(before.typed, [["2027-03-01", 400, "legacy"]]);
  assert.deepEqual(await rowsOf(sequelize, "SELECT * FROM invoiceObligations WHERE invoiceId = :id ORDER BY id", { id: paidUp }), paidLines);
  // Their terms stay as they were captured.
  const handTerms = await one(sequelize, "SELECT termsJson FROM invoiceTerms WHERE invoiceId = :id", { id: hand });
  assert.equal(parsed(handTerms.termsJson).netDays, 30);
});

test("same due dates under the edited terms: the invoice's terms follow, its schedule doesn't change", async () => {
  const a1 = await invoice("A-1", "2026-12-05", 1200);
  const versions = await count(sequelize, "purchasingEvents", "action = 'schedule.changed' AND invoiceId = :id", { id: a1 });
  const s = await save({ termsJson: { ...NET30, basis: "order_date" }, reason: "It counts from the order date" });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(s.body.invoices, []);
  assert.deepEqual(s.body.termsOnly.map((t) => t.invoiceNumber), ["A-1"]);
  assert.deepEqual(await due(a1), [["2027-01-04", 1200, "terms"]]);
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'schedule.changed' AND invoiceId = :id", { id: a1 }), versions);
  const it = await one(sequelize, "SELECT termsJson FROM invoiceTerms WHERE invoiceId = :id", { id: a1 });
  assert.equal(parsed(it.termsJson).basis, "order_date");
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'invoice.terms_followed' AND invoiceId = :id", { id: a1 }), 1);
});

test("a deposit and balance: money already paid pays the deposit first", async () => {
  const a = await invoice("D-1", "2026-12-01", 1000);
  await pay(a, 200);
  const s = await save({ termsJson: { schemaVersion: 1, type: "deposit_balance", depositPercent: 30, netDays: 30, basis: "invoice_date" }, reason: "30% deposit, balance Net 30" });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual(await due(a), [
    ["2026-12-01", 100, "terms"],
    ["2026-12-31", 700, "terms"],
  ]);
});

test("moving the start date: the agreement before it ends the day before, and invoices ordered in between follow", async () => {
  const later = await api.post(`${h.V}/${ids.v}/agreements`, { kind: "terms", effectiveFrom: "2026-12-01", termsJson: NET60 });
  assert.equal(later.status, 201, JSON.stringify(later.body));
  const b = later.body.agreement.id;
  const nov = await invoice("N-1", "2026-11-10", 300);
  const dec = await invoice("D-5", "2026-12-05", 500);
  assert.deepEqual(await due(nov), [["2026-12-10", 300, "terms"]]);
  assert.deepEqual(await due(dec), [["2027-02-03", 500, "terms"]]);

  const earlier = await save({ effectiveFrom: "2026-11-01", reason: "Net 60 started in November" }, b);
  assert.equal(earlier.status, 200, JSON.stringify(earlier.body));
  assert.deepEqual(earlier.body.previousMoved, { agreementId: ids.terms, effectiveToFrom: "2026-11-30", effectiveTo: "2026-10-31" });
  assert.equal((await agreementRow(ids.terms)).effectiveTo, "2026-10-31");
  assert.equal((await agreementRow(ids.terms)).status, "superseded");
  assert.deepEqual(reported(earlier.body), [["N-1", [["2026-12-10", 300]], [["2027-01-09", 300]]]]);
  assert.deepEqual(await due(dec), [["2027-02-03", 500, "terms"]]);
  const moved = await one(sequelize, "SELECT reason FROM purchasingEvents WHERE action = 'vendor.agreement_end_moved' AND entityId = :id", { id: String(ids.terms) });
  assert.equal(moved.reason, "Net 60 started in November");

  // Later than both order dates: both go back to the agreement before it (Net 30).
  const back = await save({ effectiveFrom: "2026-12-10", reason: "It really started on Dec 10" }, b);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await agreementRow(ids.terms)).effectiveTo, "2026-12-09");
  assert.deepEqual(await due(nov), [["2026-12-10", 300, "terms"]]);
  assert.deepEqual(await due(dec), [["2027-01-04", 500, "terms"]]);
  const it = await one(sequelize, "SELECT agreementId FROM invoiceTerms WHERE invoiceId = :id", { id: dec });
  assert.equal(it.agreementId, ids.terms);

  // Limits: not on or before the start of the agreement before it; the ended one can't be edited.
  const clash = await save({ effectiveFrom: "2020-01-01", reason: "Wrong start date" }, b);
  assert.equal(clash.status, 409);
  assert.equal(clash.body.code, "agreement_date_conflict");
  await sequelize.query("UPDATE vendorAgreements SET effectiveTo = '2021-01-01' WHERE id = :id", { replacements: { id: ids.terms } });
  const ended = await save({ termsJson: NET45, reason: "Fix an old agreement" });
  assert.equal(ended.status, 409);
  assert.equal(ended.body.code, "agreement_ended");
});

test("refused: nothing changed, another kind, no reason, effectiveTo, a deleted agreement; the list says what can be edited", async () => {
  const same = await save({ termsJson: NET30, reason: "Nothing really changes" });
  assert.equal(same.status, 400);
  assert.equal(same.body.code, "nothing_changed");
  const kind = await save({ kind: "credit_facility", reason: "Make it a credit limit" });
  assert.equal(kind.status, 400);
  assert.equal(kind.body.code, "kind_fixed");
  const noReason = await save({ termsJson: NET45 });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");
  const endField = await save({ effectiveTo: "2027-01-01", reason: "End it in January" });
  assert.equal(endField.status, 400);
  assert.equal(endField.body.code, "unknown_field");
  const bad = await save({ termsJson: { schemaVersion: 1, type: "net" }, reason: "Broken terms" });
  assert.equal(bad.status, 400);

  const future = await api.post(`${h.V}/${ids.v}/agreements`, { kind: "terms", effectiveFrom: "2099-01-01", termsJson: NET60 });
  const f = future.body.agreement.id;
  let list = (await api.get(`${h.V}/${ids.v}/agreements`)).body;
  assert.deepEqual(
    list.map((a) => [a.id, a.editable]).sort((x, y) => x[0] - y[0]),
    [
      [ids.terms, true],
      [f, true],
    ]
  );
  assert.equal((await del(f, "Not happening after all")).status, 200);
  const deleted = await save({ termsJson: NET45, reason: "Too late for this one" }, f);
  assert.equal(deleted.status, 409);
  assert.equal(deleted.body.code, "agreement_deleted");
  list = (await api.get(`${h.V}/${ids.v}/agreements`)).body;
  assert.deepEqual(list.map((a) => a.id), [ids.terms]);

  // Someone who can only see vendors can't edit.
  const viewer = h.client(app, await h.makeUser(db, ["vendors.view"]));
  const denied = await viewer.put(path(), { termsJson: NET45, reason: "Not allowed to" });
  assert.equal(denied.status, 403);
  assert.equal(parsed((await agreementRow(ids.terms)).termsJson).netDays, 30);
});

test("a credit limit edited: the credit-limit rule runs in the same save (off: nothing moves)", async () => {
  const facility = await addFacility(sequelize, ids.v, { limitCents: 100000 * D });
  await invoice("123", "2026-12-04", 29000);
  const i2 = await invoice("2", "2026-12-09", 65000);
  const off = await save({ creditLimitCents: 95000 * D, reason: "Limit lowered to $95,000" }, facility);
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.creditLimit.ruleOn, false);
  assert.deepEqual(off.body.invoices, []);

  const sw = createCreditLimitSwitch({ sequelize, ledger, today: () => ledger.clock.today, log: quiet });
  await sw.set({ on: true, reason: "Start using the credit limits" }, ADMIN);
  assert.deepEqual(await due(i2), [["2027-01-08", 65000, "terms"]]);

  const body = { creditLimitCents: 50000 * D, reason: "Limit lowered to $50,000" };
  const snapshot = await ledgerSnapshot(sequelize);
  const p = await preview(body, facility);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(reported(p.body), [["2", [["2027-01-08", 65000]], [["2026-12-09", 44000], ["2027-01-08", 21000]]]]);
  assert.equal(p.body.invoices[0].after[0].overLimit, true);
  assert.equal(await ledgerSnapshot(sequelize), snapshot);

  const s = await save(body, facility);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.creditLimit.ruleOn, true);
  assert.deepEqual(s.body.creditLimit.changed.map((c) => [c.invoiceNumber, c.overCents / D]), [["2", 44000]]);
  assert.deepEqual(await due(i2), [
    ["2026-12-09", 44000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  assert.equal(Number((await agreementRow(facility)).creditLimit), 50000);
});

const agreement = async (body) => {
  const res = await api.post(`${h.V}/${ids.v}/agreements`, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.agreement.id;
};

test("delete the agreement in force: the one before it is in force again and open invoices follow it; the preview changed nothing", async () => {
  const b = await agreement({ kind: "terms", effectiveFrom: "2026-12-01", termsJson: NET60 });
  const d1 = await invoice("D-1", "2026-12-05", 500);
  const d2 = await invoice("D-2", "2026-12-02", 1000);
  await pay(d2, 400);
  const old = await invoice("O-1", "2026-11-10", 300);
  assert.deepEqual(await due(d1), [["2027-02-03", 500, "terms"]]);

  const snapshot = await ledgerSnapshot(sequelize);
  const rows = await rowsOf(sequelize, "SELECT * FROM vendorAgreements ORDER BY id");
  const events = await count(sequelize, "purchasingEvents", "1 = 1");
  const expected = [
    ["D-1", [["2027-02-03", 500]], [["2027-01-04", 500]]],
    ["D-2", [["2027-01-31", 600]], [["2027-01-01", 600]]],
  ];
  const p = await previewDelete(b);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.preview, true);
  assert.deepEqual(reported(p.body), expected);
  assert.equal(p.body.replacedBy.id, ids.terms);
  assert.equal(p.body.replacedBy.effectiveTo, null);
  assert.equal(await ledgerSnapshot(sequelize), snapshot);
  assert.deepEqual(await rowsOf(sequelize, "SELECT * FROM vendorAgreements ORDER BY id"), rows);
  assert.equal(await count(sequelize, "purchasingEvents", "1 = 1"), events);

  const s = await del(b, "Net 60 was never agreed");
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.preview, false);
  assert.deepEqual(reported(s.body), expected);
  assert.deepEqual(await due(d1), [["2027-01-04", 500, "terms"]]);
  assert.deepEqual(await due(d2), [["2027-01-01", 600, "terms"]]);
  assert.deepEqual(await due(old), [["2026-12-10", 300, "terms"]]);
  const first = await agreementRow(ids.terms);
  assert.deepEqual([first.status, first.effectiveTo], ["active", null]);
  assert.equal((await agreementRow(b)).status, "cancelled");
  assert.equal((await one(sequelize, "SELECT agreementId FROM invoiceTerms WHERE invoiceId = :id", { id: d1 })).agreementId, ids.terms);
  // History: what it said and why it went; the invoice's schedule says why it moved.
  const ev = await one(sequelize, "SELECT beforeJson, reason FROM purchasingEvents WHERE action = 'vendor.agreement_deleted' AND entityId = :id", { id: String(b) });
  assert.equal(parsed(ev.beforeJson).terms.netDays, 60);
  assert.equal(ev.reason, "Net 60 was never agreed");
  const sc = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'schedule.changed' AND invoiceId = :id ORDER BY id DESC LIMIT 1", { id: d1 });
  assert.equal(parsed(sc.afterJson).cause, "agreement_deleted");
  assert.equal(sc.reason, "The vendor's agreement was deleted (Net 60 from invoice date → Net 30 from invoice date): Net 60 was never agreed");
});

test("delete an old agreement, or the only one: invoices with no terms left for their order date keep their dates", async () => {
  const b = await agreement({ kind: "terms", effectiveFrom: "2026-12-01", termsJson: NET60 });
  const nov = await invoice("N-1", "2026-11-10", 300);
  const dec = await invoice("D-1", "2026-12-05", 500);
  const s = await del(ids.terms, "The old one was wrong");
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.replacedBy, null);
  assert.deepEqual(s.body.invoices, []);
  assert.deepEqual(s.body.leftAlone.map((l) => [l.invoiceNumber, l.why]), [["N-1", "no_terms"]]);
  assert.deepEqual(await due(nov), [["2026-12-10", 300, "terms"]]);
  assert.deepEqual(await due(dec), [["2027-02-03", 500, "terms"]]);
  // The one left can now start earlier, and the invoice follows it.
  const earlier = await save({ effectiveFrom: "2020-01-01", reason: "Net 60 from the start" }, b);
  assert.equal(earlier.status, 200, JSON.stringify(earlier.body));
  assert.deepEqual(reported(earlier.body), [["N-1", [["2026-12-10", 300]], [["2027-01-09", 300]]]]);

  const last = await del(b, "No terms with this vendor");
  assert.equal(last.status, 200, JSON.stringify(last.body));
  assert.deepEqual(last.body.leftAlone.map((l) => l.invoiceNumber), ["N-1", "D-1"]);
  assert.deepEqual(await due(nov), [["2027-01-09", 300, "terms"]]);
  assert.deepEqual((await api.get(`${h.V}/${ids.v}/agreements`)).body, []);
  // With none left, a new one can start on any date.
  await agreement({ kind: "terms", effectiveFrom: "2019-01-01", termsJson: NET45 });
});

test("delete one in the middle: the one before it runs up to the next one", async () => {
  const b = await agreement({ kind: "terms", effectiveFrom: "2026-11-01", termsJson: NET60 });
  const c = await agreement({ kind: "terms", effectiveFrom: "2026-12-01", termsJson: NET45 });
  const nov = await invoice("N-1", "2026-11-10", 300);
  assert.deepEqual(await due(nov), [["2027-01-09", 300, "terms"]]);
  const s = await del(b);
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const a = await agreementRow(ids.terms);
  assert.deepEqual([a.status, a.effectiveTo], ["superseded", "2026-11-30"]);
  assert.equal((await agreementRow(c)).supersedesId, ids.terms);
  assert.deepEqual(await due(nov), [["2026-12-10", 300, "terms"]]);
  // Then deleting the newest puts the first one back in force for good.
  assert.equal((await del(c)).body.replacedBy.id, ids.terms);
  assert.equal((await agreementRow(ids.terms)).effectiveTo, null);
});

test("delete a credit limit: what was over it goes back to its terms dates", async () => {
  const facility = await addFacility(sequelize, ids.v, { limitCents: 50000 * D });
  await invoice("1", "2026-12-04", 29000);
  const i2 = await invoice("2", "2026-12-09", 65000);
  const sw = createCreditLimitSwitch({ sequelize, ledger, today: () => ledger.clock.today, log: quiet });
  await sw.set({ on: true, reason: "Start using the credit limits" }, ADMIN);
  const over = [["2026-12-09", 44000, "credit_limit"], ["2027-01-08", 21000, "terms"]];
  assert.deepEqual(await due(i2), over);

  const p = await previewDelete(facility);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.invoices.map((i) => i.invoiceNumber), ["2"]);
  assert.deepEqual(await due(i2), over);
  const s = await del(facility, "They don't give us credit");
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.creditLimit.ruleOn, true);
  assert.equal((await due(i2)).reduce((n, [, dollars]) => n + dollars, 0), 65000);
  assert.ok((await due(i2)).every(([on, , source]) => on === "2027-01-08" && source === "terms"), JSON.stringify(await due(i2)));

  // Nothing over a limit: nothing moves, and the rule still reads as on.
  const other = await addFacility(sequelize, ids.v, { limitCents: 900000 * D });
  const quietly = await del(other);
  assert.deepEqual(quietly.body.invoices, []);
  assert.equal(quietly.body.creditLimit.ruleOn, true);
});

test("delete, refused: no reason, deleted already, another vendor's, someone who can only see vendors; other kinds move nothing", async () => {
  const noReason = await api.del(path(), {});
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");
  const other = await createVendor(sequelize, { name: "Other Supply" });
  assert.equal((await api.del(`${h.V}/${other}/agreements/${ids.terms}`, { reason: "Not theirs to delete" })).status, 404);
  const viewer = h.client(app, await h.makeUser(db, ["vendors.view"]));
  assert.equal((await viewer.post(`${path()}/delete-preview`, {})).status, 403);
  assert.equal((await viewer.del(path(), { reason: "Not allowed to" })).status, 403);
  assert.equal((await agreementRow(ids.terms)).status, "active");

  const rebate = await agreement({ kind: "rebate", effectiveFrom: "2026-01-01", conditions: "2% back in January" });
  const r = await del(rebate);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.replacedBy, r.body.invoices, r.body.creditLimit], [null, [], null]);
  const twice = await del(rebate);
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, "agreement_deleted");
});

test("planFollow: installments partly paid, and terms waiting for the received date", () => {
  const lines = [
    { id: 1, kind: "single", amountCents: 90000, appliedCents: 40000, openCents: 50000, dueDate: "2026-12-31", dueDateSource: "terms" },
  ];
  const captured = { terms: NET30, agreementId: 7 };
  const plan = planFollow({
    invoice: { orderDate: "2026-12-01", receivedDate: null },
    captured,
    lines,
    newTerms: { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 3, intervalDays: 30, firstDueDays: 0 } },
    newAgreementId: 7,
  });
  assert.equal(plan.status, "moves");
  assert.deepEqual(
    plan.rows.map((r) => [r.kind, r.dueDate, r.amountCents]),
    [
      ["installment", "2026-12-31", 20000],
      ["installment", "2027-01-30", 30000],
    ]
  );
  const waiting = planFollow({ invoice: { orderDate: "2026-12-01", receivedDate: null }, captured, lines, newTerms: { ...NET30, basis: "received_date" }, newAgreementId: 7 });
  assert.deepEqual(waiting.rows.map((r) => [r.dueDate, r.amountCents]), [[null, 50000]]);
  assert.equal(planFollow({ invoice: {}, captured, lines, newTerms: { ...NET30 }, newAgreementId: 7 }).status, "same");
  assert.equal(planFollow({ invoice: {}, captured, lines, newTerms: null }).why, "no_terms");
  assert.equal(planFollow({ invoice: {}, captured, lines: [{ ...lines[0], appliedCents: 90000, openCents: 0 }], newTerms: NET45, newAgreementId: 7 }).status, "paid");
});
