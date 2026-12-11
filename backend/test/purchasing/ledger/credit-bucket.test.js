"use strict";

// The credit-limit bucket's calculation (ledger/creditBucket.js), with the worked examples of
// docs/purchasing/build/CREDIT-BUCKET-PLAN.md: vendor ABC, limit $50,000, Net 30 from the order date. No database.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { placeInBucket, applyFreeMoney, previewVendor, COUNT_FROM } = require("../../../modules/purchasing/ledger/creditBucket");

const D = 100; // cents per dollar
const LIMIT = 50000 * D;
let nextLine = 1;
const net30 = (invoiceId, invoiceNumber, orderDate, dueDate, dollars, extra = {}) => ({
  invoiceId,
  invoiceNumber,
  orderDate,
  lines: [{ lineId: nextLine++, kind: "single", dueDate, openCents: dollars * D }],
  ...extra,
});
const bare = (lines) => lines.map(({ dueDate, amountCents, over }) => ({ dueDate, amountCents, over }));
const toInvoices = (to) => to.map(({ invoiceId, invoiceNumber, amountCents }) => ({ invoiceId, invoiceNumber, amountCents }));
const shape = (rows) => rows.map((r) => [r.invoiceNumber, r.status, r.after.map((l) => [l.dueDate, l.amountCents / D, l.over])]);

test("E1: invoice 2 goes over the limit; $44,000 is due on its order date, $21,000 keeps Jan 8", () => {
  const rows = placeInBucket(LIMIT, [net30(2, "2", "2026-12-09", "2027-01-08", 65000), net30(1, "123", "2026-12-04", "2027-01-03", 29000)]);
  assert.deepEqual(shape(rows), [
    ["123", "inside", [["2027-01-03", 29000, false]]],
    ["2", "over", [["2026-12-09", 44000, true], ["2027-01-08", 21000, false]]],
  ]);
  assert.deepEqual([rows[1].inBucketCents, rows[1].overCents, rows[1].changes], [21000 * D, 44000 * D, true]);
});

test("E2 and E3: after paying $44,000, nothing is due now whichever invoice the money went to", () => {
  // E2, oldest first: invoice 123 is paid, $50,000 of invoice 2 is left.
  const e2 = placeInBucket(LIMIT, [net30(2, "2", "2026-12-09", "2027-01-08", 50000)]);
  assert.deepEqual(shape(e2), [["2", "inside", [["2027-01-08", 50000, false]]]]);
  // E3, invoice 2 only: $29,000 of invoice 123 and $21,000 of invoice 2 are left.
  const e3 = placeInBucket(LIMIT, [net30(1, "123", "2026-12-04", "2027-01-03", 29000), net30(2, "2", "2026-12-09", "2027-01-08", 21000)]);
  assert.deepEqual(shape(e3), [
    ["123", "inside", [["2027-01-03", 29000, false]]],
    ["2", "inside", [["2027-01-08", 21000, false]]],
  ]);
});

test("E2 through the preview: $44,000 not yet on an invoice goes to invoice 123 first, then invoice 2", () => {
  const p = previewVendor({
    limitCents: LIMIT,
    asOf: "2026-12-09",
    invoices: [net30(1, "123", "2026-12-04", "2027-01-03", 29000), net30(2, "2", "2026-12-09", "2027-01-08", 65000)],
    free: [{ transactionId: 7, number: "PAY-000007", type: "payment", date: "2026-12-09", freeCents: 44000 * D }],
  });
  assert.deepEqual(
    p.moneyToApply.map((a) => a.to.map((t) => [t.invoiceNumber, t.amountCents / D])),
    [[["123", 29000], ["2", 15000]]]
  );
  assert.deepEqual(shape(p.invoices), [
    ["123", "paid_by_money", []],
    ["2", "inside", [["2027-01-08", 50000, false]]],
  ]);
  assert.deepEqual([p.unpaidBeforeCents, p.unpaidAfterCents, p.overCents, p.dueByTodayAfterCents, p.availableCents], [94000 * D, 50000 * D, 0, 0, 0]);
});

test("E4: paying only $29,000 leaves $15,000 over the limit, late since Dec 9", () => {
  const p = previewVendor({ limitCents: LIMIT, asOf: "2026-12-20", invoices: [net30(2, "2", "2026-12-09", "2027-01-08", 65000)] });
  assert.deepEqual(shape(p.invoices), [["2", "over", [["2026-12-09", 15000, true], ["2027-01-08", 50000, false]]]]);
  assert.deepEqual([p.overCents, p.dueByTodayBeforeCents, p.dueByTodayAfterCents, p.lateFromDayOneCents], [15000 * D, 0, 15000 * D, 15000 * D]);
});

test("E5: an older invoice entered late takes its place in line by order date", () => {
  const rows = placeInBucket(LIMIT, [
    net30(1, "123", "2026-12-04", "2027-01-03", 29000),
    net30(2, "2", "2026-12-09", "2027-01-08", 65000),
    net30(4, "4", "2026-12-02", "2027-01-01", 10000),
  ]);
  assert.deepEqual(shape(rows), [
    ["4", "inside", [["2027-01-01", 10000, false]]],
    ["123", "inside", [["2027-01-03", 29000, false]]],
    ["2", "over", [["2026-12-09", 54000, true], ["2027-01-08", 11000, false]]],
  ]);
});

test("E6: an advance goes onto the oldest invoice as soon as there is one", () => {
  const { applications, invoices } = applyFreeMoney([net30(1, "123", "2026-12-04", "2027-01-03", 29000)], [
    { transactionId: 3, number: "PAY-000003", type: "payment", date: "2026-12-01", freeCents: 10000 * D },
  ]);
  assert.deepEqual(toInvoices(applications[0].to), [{ invoiceId: 1, invoiceNumber: "123", amountCents: 10000 * D }]);
  assert.equal(applications[0].leftCents, 0);
  assert.equal(invoices[0].lines[0].openCents, 19000 * D);
});

test("E7: a schedule changed by hand keeps its dates but still takes space", () => {
  const handMade = {
    invoiceId: 2,
    invoiceNumber: "2",
    orderDate: "2026-12-09",
    handMade: true,
    lines: [
      { lineId: 21, dueDate: "2026-12-20", openCents: 22000 * D },
      { lineId: 22, dueDate: "2026-12-31", openCents: 22000 * D },
      { lineId: 23, dueDate: "2027-01-08", openCents: 21000 * D },
    ],
  };
  const later = net30(5, "5", "2026-12-10", "2027-01-09", 3000);
  const rows = placeInBucket(LIMIT, [net30(1, "123", "2026-12-04", "2027-01-03", 29000), handMade, later]);
  assert.deepEqual(rows.map((r) => [r.invoiceNumber, r.status, r.changes, r.wouldBeOverCents ?? null]), [
    ["123", "inside", false, null],
    ["2", "hand_made", false, 44000 * D],
    ["5", "over", true, null],
  ]);
  // The bucket is already full, so all of invoice 5 is due on its order date.
  assert.deepEqual(bare(rows[2].after), [{ dueDate: "2026-12-10", amountCents: 3000 * D, over: true }]);
});

test("a hold on one line leaves the invoice's dates alone; held amounts never receive money", () => {
  const held = net30(2, "2", "2026-12-09", "2027-01-08", 65000, { lineHold: true });
  held.lines[0].heldCents = 65000 * D;
  const p = previewVendor({
    limitCents: LIMIT,
    asOf: "2026-12-09",
    invoices: [net30(1, "123", "2026-12-04", "2027-01-03", 29000), held],
    free: [{ transactionId: 1, number: "CRD-000001", type: "credit_memo", date: "2026-12-05", freeCents: 40000 * D }],
  });
  assert.deepEqual(toInvoices(p.moneyToApply[0].to), [{ invoiceId: 1, invoiceNumber: "123", amountCents: 29000 * D }]);
  assert.equal(p.moneyLeftCents, 11000 * D);
  assert.deepEqual(shape(p.invoices), [
    ["123", "paid_by_money", []],
    ["2", "line_hold", [["2027-01-08", 65000, false]]],
  ]);
  assert.equal(p.invoices[1].wouldBeOverCents, 15000 * D);
});

test("deposit and balance: the deposit is already due on the order date and counts toward the overflow", () => {
  const inv = {
    invoiceId: 2,
    invoiceNumber: "2",
    orderDate: "2026-12-09",
    lines: [
      { lineId: 1, kind: "deposit", dueDate: "2026-12-09", openCents: 13000 * D },
      { lineId: 2, kind: "balance", dueDate: "2027-01-08", openCents: 52000 * D },
    ],
  };
  const rows = placeInBucket(LIMIT, [net30(1, "123", "2026-12-04", "2027-01-03", 29000), inv]);
  assert.deepEqual(shape(rows)[1], ["2", "over", [["2026-12-09", 44000, true], ["2027-01-08", 21000, false]]]);
});

test("installments: the overflow comes off the earliest installments", () => {
  const inv = {
    invoiceId: 3,
    invoiceNumber: "3",
    orderDate: "2026-12-10",
    lines: [
      { lineId: 1, kind: "installment", dueDate: "2027-01-09", openCents: 20000 * D },
      { lineId: 2, kind: "installment", dueDate: "2027-02-08", openCents: 20000 * D },
      { lineId: 3, kind: "installment", dueDate: "2027-03-10", openCents: 20000 * D },
    ],
  };
  const rows = placeInBucket(LIMIT, [net30(1, "1", "2026-12-01", "2026-12-31", 20000), inv]);
  assert.deepEqual(shape(rows)[1], ["3", "over", [["2026-12-10", 30000, true], ["2027-02-08", 10000, false], ["2027-03-10", 20000, false]]]);
});

test("prepaid over the limit: no date changes, so nothing to show as changed", () => {
  const rows = placeInBucket(LIMIT, [net30(1, "P1", "2026-12-04", "2026-12-04", 70000)]);
  assert.deepEqual([rows[0].status, rows[0].overCents, rows[0].changes], ["over", 20000 * D, false]);
});

test("a line still waiting for its received date stays inside the bucket; the dated part goes over first", () => {
  const inv = {
    invoiceId: 1,
    invoiceNumber: "R1",
    orderDate: "2026-12-04",
    lines: [
      { lineId: 1, dueDate: null, openCents: 40000 * D },
      { lineId: 2, dueDate: "2026-12-04", openCents: 20000 * D },
    ],
  };
  const rows = placeInBucket(LIMIT, [inv]);
  assert.deepEqual(bare(rows[0].after), [
    { dueDate: "2026-12-04", amountCents: 10000 * D, over: true },
    { dueDate: "2026-12-04", amountCents: 10000 * D, over: false },
    { dueDate: null, amountCents: 40000 * D, over: false },
  ]);
});

test("ties on the order date: the invoice entered first is older; money left over stays free", () => {
  const p = previewVendor({
    limitCents: 1000 * D,
    asOf: "2026-12-10",
    invoices: [net30(9, "B", "2026-12-04", "2027-01-03", 800), net30(8, "A", "2026-12-04", "2027-01-03", 800)],
    free: [{ transactionId: 1, number: "PAY-1", type: "payment", date: "2026-12-01", freeCents: 2000 * D }],
    notCounted: { invoices: 2, openCents: 500 * D },
    vendorSaid: { availableCreditCents: 900 * D, confirmedOn: "2026-12-08", ageDays: 2, source: "portal" },
  });
  assert.deepEqual(p.moneyToApply[0].to.map((t) => t.invoiceNumber), ["A", "B"]);
  assert.equal(p.moneyLeftCents, 400 * D);
  assert.deepEqual([p.unpaidAfterCents, p.availableCents, p.vendorSaid.differsByCents, p.notCounted.invoices], [0, 1000 * D, -100 * D, 2]);
  assert.equal(COUNT_FROM, "2026-12-01");
});
