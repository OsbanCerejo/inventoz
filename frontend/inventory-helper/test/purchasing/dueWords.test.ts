// node --test "test/purchasing/*.test.ts"
// The invoice list's words for what is due and when (src/purchasing/ledger/dueWords.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { boxNotes, comingUpCell, dayRange, dueNowCell, notInWeeks, paidWords, payColumns, shippingDueCell, shippingNote, whenDue } from "../../src/purchasing/ledger/dueWords.ts";
import type { DueSummary, InvoiceDue, PayWeeks } from "../../src/purchasing/ledger/types.ts";
import { compactCents } from "../../src/purchasing/ui/money.ts";

const TODAY = "2026-12-16";
const due = (over: Partial<InvoiceDue>): InvoiceDue => ({
  nowCents: 0,
  lateCents: 0,
  since: null,
  overLimitCents: 0,
  next: null,
  moreCount: 0,
  moreCents: 0,
  next7Cents: 0,
  laterCents: 0,
  noDateCents: 0,
  ...over,
});

test("when: late, today, tomorrow, in days", () => {
  assert.deepEqual(
    ["2026-12-10", "2026-12-15", "2026-12-16", "2026-12-17", "2027-01-15"].map((d) => whenDue(TODAY, d)),
    ["6 days late", "1 day late", "today", "tomorrow", "in 30 days"]
  );
});

test("Due now: nothing, late, today over the credit limit, and part late", () => {
  assert.equal(dueNowCell(due({}), TODAY), null);
  assert.equal(dueNowCell(null, TODAY), null);
  assert.equal(dueNowCell(undefined, TODAY), null);
  assert.deepEqual(dueNowCell(due({ nowCents: 400000, lateCents: 400000, since: "2026-12-10" }), TODAY), {
    amount: "$4,000.00",
    lines: ["Dec 10 (6 days late)"],
    late: true,
    title: "Due since Dec 10, 2026.",
  });
  assert.deepEqual(dueNowCell(due({ nowCents: 500000, since: "2026-12-16", overLimitCents: 500000 }), TODAY), {
    amount: "$5,000.00",
    lines: ["Dec 16 (today)", "Over credit limit"],
    late: false,
    title: "Due on Dec 16, 2026. $5,000.00 doesn't fit in the vendor's credit limit, so it is due on the order date.",
  });
  assert.deepEqual(dueNowCell(due({ nowCents: 30000, lateCents: 10000, since: "2026-12-10", overLimitCents: 5000 }), TODAY)?.lines, [
    "$100.00 of it late, since Dec 10",
    "$50.00 over credit limit",
  ]);
});

test("Coming up: the next date, how many more, or what it waits for", () => {
  assert.equal(comingUpCell(due({}), TODAY), null);
  assert.deepEqual(comingUpCell(due({ next: { cents: 1000000, dueDate: "2027-01-15", dueNote: null } }), TODAY), {
    amount: "$10,000.00",
    lines: ["Jan 15 (in 30 days)"],
    late: false,
    title: "Due on Jan 15, 2027.",
  });
  assert.deepEqual(comingUpCell(due({ next: { cents: 100, dueDate: "2026-12-17", dueNote: null }, moreCount: 2, moreCents: 400000 }), TODAY)?.lines, ["Dec 17 (tomorrow)", "+2 more, $4,000.00"]);
  assert.deepEqual(comingUpCell(due({ next: { cents: 200000, dueDate: null, dueNote: "Waiting for received date" } }), TODAY)?.lines, ["Waiting for received date"]);
});

test("what was taken off the total", () => {
  assert.equal(paidWords({ appliedCents: 0, creditedCents: 0 }), "");
  assert.equal(paidWords({ appliedCents: 50000, creditedCents: 0 }), "$500.00 paid");
  assert.equal(paidWords({ appliedCents: 34800, creditedCents: 34800 }), "$348.00 credited");
  assert.equal(paidWords({ appliedCents: 84800, creditedCents: 34800 }), "$500.00 paid, $348.00 credited");
});

test("the line under each box", () => {
  const s = (over: Partial<DueSummary>): DueSummary => ({ openInvoices: 2, openCents: 0, dueNowCents: 0, lateCents: 0, next7Cents: 0, laterCents: 0, noDateCents: 0, heldCents: 0, ...over });
  assert.deepEqual(boxNotes(s({}), TODAY), { open: "2 open invoices", now: "Nothing is due", next7: "Dec 17 to Dec 23", later: "After Dec 23" });
  assert.equal(boxNotes(s({ openInvoices: 1 }), TODAY).open, "1 open invoice");
  assert.equal(boxNotes(s({ dueNowCents: 900000, lateCents: 400000 }), TODAY).now, "$4,000.00 of it late");
  assert.equal(boxNotes(s({ dueNowCents: 400000, lateCents: 400000 }), TODAY).now, "All of it late");
  assert.equal(boxNotes(s({ dueNowCents: 500000 }), TODAY).now, "None of it late");
  assert.equal(boxNotes(s({ laterCents: 2852400, noDateCents: 200000 }), TODAY).later, "$2,000.00 of it waiting for a date");
});

test("what to pay each week: the columns' names, and what has no week", () => {
  assert.deepEqual([dayRange("2026-12-21", "2026-12-27"), dayRange("2026-12-28", "2027-01-03"), dayRange("2026-12-20", "2026-12-20")], ["Dec 21–27", "Dec 28–Jan 3", "Dec 20"]);
  const none = { cents: 0, vendors: [] };
  const w: PayWeeks = {
    overdue: { cents: 6316760, vendors: [{ vendorId: 7, cents: 6316760 }] },
    weeks: [
      { ...none, from: "2026-12-16", to: "2026-12-20" },
      { cents: 1652400, vendors: [{ vendorId: 22, cents: 1652400 }], from: "2026-12-21", to: "2026-12-27" },
      { ...none, from: "2026-12-28", to: "2027-01-03" },
    ],
    later: none,
    noDateCents: 10567350,
    heldCents: 0,
  };
  assert.deepEqual(
    payColumns(w).map((c) => [c.label, c.sub, c.title, c.cents, c.late]),
    [
      ["Overdue", undefined, "Overdue", 6316760, true],
      ["This week", "Dec 16–20", "This week, Dec 16–20", 0, false],
      ["Next week", "Dec 21–27", "Next week, Dec 21–27", 1652400, false],
      ["Dec 28–Jan 3", undefined, "Dec 28–Jan 3", 0, false],
    ]
  );
  assert.deepEqual(payColumns({ ...w, later: { cents: 5, vendors: [{ vendorId: 1, cents: 5 }] } }).at(-1)?.label, "After Jan 3");
  assert.equal(notInWeeks(w), "Not in the chart: $105,673.50 has no due date yet");
  assert.equal(notInWeeks({ ...w, heldCents: 34800 }), "Not in the chart: $105,673.50 has no due date yet, $348.00 is on hold");
  assert.equal(notInWeeks({ ...w, noDateCents: 0 }), "");
});

test("short amounts for phones", () => {
  assert.deepEqual([0, 95000, 99949, 100000, 6316760, 99994999, 100000000, 123456789, -250000].map(compactCents), ["$0", "$950", "$999", "$1K", "$63.2K", "$999.9K", "$1M", "$1.2M", "−$2.5K"]);
});

test("a shipping invoice: when it is due while something is open, then how it was paid", () => {
  const cell = (over: object) => shippingDueCell({ openCents: 12500, nextDueDate: null, nextDueNote: null, lastPayment: null, ...over }, TODAY, (m) => (m === "zelle" ? "Zelle" : m));
  const paid = { transactionId: 1, number: "PAY-1", method: "zelle", date: "2026-12-15" };
  assert.deepEqual(cell({ nextDueDate: "2026-12-24" }), { text: "Dec 24", open: true, late: false });
  assert.deepEqual(cell({ nextDueDate: TODAY }), { text: "Today", open: true, late: false });
  // Partly paid and late: what is left to pay comes first.
  assert.deepEqual(cell({ nextDueDate: "2026-12-10", lastPayment: paid }), { text: "Dec 10 (6 days late)", open: true, late: true });
  assert.equal(cell({}).text, "No due date yet");
  assert.deepEqual(cell({ openCents: 0, lastPayment: paid }), { text: "Zelle, Dec 15", open: false, late: false });
  assert.equal(cell({ openCents: 0, lastPayment: { ...paid, method: null } }).text, "Paid Dec 15");
  assert.equal(cell({ openCents: 0 }).text, "—");
});

test("the Overview's shipping box", () => {
  assert.equal(shippingNote({ openCents: 0, dueNowCents: 0, openInvoices: 0 }), "Nothing to pay");
  assert.equal(shippingNote({ openCents: 12500, dueNowCents: 0, openInvoices: 1 }), "1 open invoice");
  assert.equal(shippingNote({ openCents: 20000, dueNowCents: 7500, openInvoices: 2 }), "$75.00 due now");
});
