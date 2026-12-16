"use strict";

// What is due and when in the invoice list (modules/purchasing/ledger/dueParts.js, pure) and in listInvoices: the
// Due now and Coming up amounts, the boxes above the list and the views behind them.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { duePartsOf } = require("../../../modules/purchasing/ledger/dueParts");
const { rid, ADMIN, makeLedger, createVendor, createInvoice } = require("./support/fixtures");

const TODAY = "2026-12-16";
const line = (dueDate, openCents, extra = {}) => ({ dueDate, openCents, heldCents: 0, dueDateSource: "terms", dueNote: null, ...extra });

let sequelize;
let ledger;
let v;

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: TODAY });
  v = await createVendor(sequelize, { name: "Due Vendor" });
});
after(() => sequelize.close());

test("over the credit limit: $5,000 due on the order date, $10,000 on the terms date", () => {
  const due = duePartsOf([line("2026-12-16", 500000, { dueDateSource: "credit_limit" }), line("2027-01-15", 1000000)], TODAY);
  assert.deepEqual(due, {
    nowCents: 500000,
    lateCents: 0,
    since: "2026-12-16",
    overLimitCents: 500000,
    next: { cents: 1000000, dueDate: "2027-01-15", dueNote: null },
    moreCount: 0,
    moreCents: 0,
    next7Cents: 0,
    laterCents: 1000000,
    noDateCents: 0,
  });
});

test("late, today and later: one amount due now, then the next date, then how many more; undated lines last", () => {
  const due = duePartsOf(
    [
      line(null, 700, { dueNote: "Waiting for received date" }),
      line("2026-12-30", 400),
      line("2026-12-23", 300),
      line("2026-12-16", 200),
      line("2026-12-10", 100),
      line("2026-12-23", 50),
      line("2026-12-24", 60),
    ],
    TODAY
  );
  assert.deepEqual([due.nowCents, due.lateCents, due.since, due.overLimitCents], [300, 100, "2026-12-10", 0]);
  // Two lines due the same day are one amount. Day 7 is in the next 7 days, day 8 is later.
  assert.deepEqual(due.next, { cents: 350, dueDate: "2026-12-23", dueNote: null });
  assert.deepEqual([due.moreCount, due.moreCents], [3, 1160]);
  assert.deepEqual([due.next7Cents, due.laterCents, due.noDateCents], [350, 1160, 700]);
  const waiting = duePartsOf([line(null, 700, { dueNote: "Waiting for received date" })], TODAY);
  assert.deepEqual([waiting.nowCents, waiting.since, waiting.next], [0, null, { cents: 700, dueDate: null, dueNote: "Waiting for received date" }]);
});

test("amounts on hold are never due; a line all on hold is left out", () => {
  const due = duePartsOf([line("2026-12-10", 1000, { heldCents: 1000 }), line("2026-12-16", 500, { heldCents: 200 })], TODAY);
  assert.deepEqual([due.nowCents, due.lateCents, due.since, due.next], [300, 0, "2026-12-16", null]);
  const none = duePartsOf([line("2026-12-10", 1000, { heldCents: 1000 })], TODAY);
  assert.deepEqual([none.nowCents, none.since, none.next], [0, null, null]);
});

const fixed = (date) => ({ schemaVersion: 1, type: "fixed_date", fixedDate: date });
const make = async (number, totalCents, override, extra = {}) => {
  const id = await createInvoice(sequelize, { vendorId: v, number, orderDate: "2026-12-01", totalCents, ...extra });
  if (override) await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id, override }, ADMIN);
  return id;
};
const numbers = (list) => list.items.map((i) => i.invoiceNumber).sort();

test("the list: the boxes add up to Open, stay the same in every view, and each view lists its invoices", async () => {
  const late = await make("D-LATE", 400000, fixed("2026-12-10"));
  await make("D-TODAY", 50000, fixed("2026-12-16"));
  await make("D-WEEK", 30000, fixed("2026-12-20"));
  const held = await make("D-HELD", 1687200, fixed("2026-12-26"));
  await make("D-WAITING", 200000, { schemaVersion: 1, type: "net", netDays: 30, basis: "received_date" });
  const paid = await make("D-PAID", 10000, fixed("2026-12-10"));
  await make("D-NO-SCHEDULE", 700, null);
  await make("D-ARCHIVED", 90000, fixed("2026-12-10"), { isArchived: true });
  await ledger.recordPayment({ requestId: rid("p"), vendorId: v, amountCents: 110000, date: "2026-12-12", allocations: [{ invoiceId: paid, amountCents: 10000 }, { invoiceId: late, amountCents: 100000 }] }, ADMIN);
  await ledger.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 5000, date: "2026-12-12", categoryCode: "damaged_goods", allocations: [{ invoiceId: late, amountCents: 5000 }] }, ADMIN);
  await ledger.placeHold({ requestId: rid("h"), invoiceId: held, amountCents: 34800, reason: "pending_credit" }, ADMIN);

  const all = await ledger.query.listInvoices({});
  assert.deepEqual(all.summary, {
    openInvoices: 5,
    openCents: 295000 + 50000 + 30000 + 1687200 + 200000,
    dueNowCents: 295000 + 50000,
    lateCents: 295000,
    next7Cents: 30000,
    laterCents: 1687200 - 34800 + 200000,
    noDateCents: 200000,
    heldCents: 34800,
  });
  const s = all.summary;
  assert.equal(s.dueNowCents + s.next7Cents + s.laterCents + s.heldCents, s.openCents);
  assert.equal(s.openCents, (await ledger.query.dashboard({ today: TODAY })).outstandingCents, "the same as the Overview");

  const by = new Map(all.items.map((i) => [i.invoiceNumber, i]));
  assert.deepEqual([by.get("D-LATE").appliedCents, by.get("D-LATE").creditedCents], [105000, 5000]);
  assert.deepEqual(by.get("D-HELD").due.next, { cents: 1652400, dueDate: "2026-12-26", dueNote: null });
  assert.equal(by.get("D-WAITING").due.next.dueNote, "Waiting for received date");
  assert.deepEqual([by.get("D-PAID").due.nowCents, by.get("D-PAID").due.next], [0, null]);
  assert.equal(by.get("D-NO-SCHEDULE").due, null);

  const views = {
    open: ["D-HELD", "D-LATE", "D-TODAY", "D-WAITING", "D-WEEK"],
    now: ["D-LATE", "D-TODAY"],
    next7: ["D-WEEK"],
    later: ["D-HELD", "D-WAITING"],
    held: ["D-HELD"],
  };
  for (const [due, expected] of Object.entries(views)) {
    // eslint-disable-next-line no-await-in-loop
    const list = await ledger.query.listInvoices({ due });
    assert.deepEqual(numbers(list), expected, due);
    assert.deepEqual(list.summary, all.summary, `${due}: the boxes stay`);
  }
  assert.deepEqual((await ledger.query.listInvoices({ status: "paid" })).summary, all.summary);
  assert.deepEqual((await ledger.query.listInvoices({ totals: "to_check" })).summary, all.summary);
  // The boxes follow the search and the other filters.
  assert.equal((await ledger.query.listInvoices({ q: "D-WEEK" })).summary.openCents, 30000);
  assert.equal((await ledger.query.listInvoices({ vendorId: v + 1 })).summary.openCents, 0);
  for (const due of ["soon", "toString", ["now", "held"]]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(ledger.query.listInvoices({ due }), (e) => e.status === 400 && e.code === "bad_filter");
  }
});

test("archived invoices are listed but nothing on them is due", async () => {
  await make("A-OPEN", 90000, fixed("2026-12-10"), { isArchived: true });
  await make("A-LIVE", 1000, fixed("2026-12-10"));
  const list = await ledger.query.listInvoices({ archived: "include" });
  assert.deepEqual(numbers(list), ["A-LIVE", "A-OPEN"]);
  assert.equal(list.items.find((i) => i.invoiceNumber === "A-OPEN").due, null);
  assert.deepEqual([list.summary.openInvoices, list.summary.openCents, list.summary.dueNowCents], [1, 1000, 1000]);
  assert.deepEqual(numbers(await ledger.query.listInvoices({ archived: "include", due: "now" })), ["A-LIVE"]);
  assert.deepEqual(numbers(await ledger.query.listInvoices({ archived: "only", due: "open" })), []);
});
