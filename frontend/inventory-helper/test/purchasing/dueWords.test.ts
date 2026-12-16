// node --test "test/purchasing/*.test.ts"
// The invoice list's words for what is due and when (src/purchasing/ledger/dueWords.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { boxNotes, comingUpCell, dueNowCell, paidWords, whenDue } from "../../src/purchasing/ledger/dueWords.ts";
import type { DueSummary, InvoiceDue } from "../../src/purchasing/ledger/types.ts";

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
