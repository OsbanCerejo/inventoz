"use strict";
// Changes and their effect on history (the owner's list): ending and restarting, deleting and restoring, moving
// payments between months and onto a date that already has one, changing frequency and dates, categories, spread
// amounts and lengths, the records start, backdated corrections, several future-dated versions. Normal edits never
// change an ended month; corrections do and say which; nothing is lost or counted twice.

const test = require("node:test");
const assert = require("node:assert/strict");

const D = require("../../modules/opex/engine/dates");
const O = require("../../modules/opex/engine/occurrences");
const X = require("../../modules/opex/engine/metrics");
const C = require("../../modules/opex/engine/changes");
const B = require("../../modules/opex/engine/budgets");
const S = require("./fixtures/sampleBusiness");

const TODAY = S.TODAY; // 2027-06-15: May 2027 and earlier have ended
const ctx = (over = {}) => ({ today: TODAY, recordsStart: S.RECORDS_START, categories: S.build().categories, ...over });
const get = (id) => S.build().expenses.find((e) => e.id === id);
const occ = (e, over = {}) => O.occurrencesOf(e, { until: "2028-06-30", today: TODAY, recordsStart: S.RECORDS_START, ...over }).occurrences;
const monthTotals = (e, over) => {
  const m = {};
  for (const o of occ(e, over)) if (o.status !== "skipped") m[o.month] = (m[o.month] || 0) + o.amount;
  return m;
};
const endedPart = (totals) => Object.fromEntries(Object.entries(totals).filter(([m]) => m < "2027-06"));
const sigs = (e) => occ(e).map((o) => `${o.scheduledDate}|${o.date}|${o.categoryId}|${o.amount}|${o.status}`);
/** Every scheduled payment appears once at most: nothing counted twice. */
const noDuplicates = (e) => assert.equal(new Set(occ(e).map((o) => o.scheduledDate)).size, occ(e).length);

test("ending in the current month is a normal edit; ending in an ended month is a correction", () => {
  const rent = get(3);
  const ended = C.applyChange(rent, { type: "end", endDate: "2027-06-30" }, ctx());
  assert.deepEqual(ended.versions.map((v) => [v.effectiveFrom, v.active]), [["2025-12-01", true], ["2027-01-01", true], ["2027-07-01", false]], "the planned 2028 raise is dropped");
  const e1 = C.effectOf(rent, ended, ctx());
  assert.deepEqual(e1.endedMonths, []);
  assert.equal(e1.months[0].month, "2027-07");
  assert.equal(C.kindOf(e1, { lateEntryAllowed: false }), "normal");
  assert.deepEqual(endedPart(monthTotals(ended)), endedPart(monthTotals(rent)), "ended months untouched");

  const back = C.applyChange(rent, { type: "end", endDate: "2027-03-31" }, ctx());
  const e2 = C.effectOf(rent, back, ctx());
  assert.deepEqual(e2.endedMonths, ["2027-04", "2027-05"]);
  assert.equal(e2.earliestAffectedDate, "2027-04-01");
  assert.equal(C.kindOf(e2, { lateEntryAllowed: false }), "correction");
  assert.deepEqual(e2.months.find((m) => m.month === "2027-04"), { month: "2027-04", ended: true, before: 472500, after: 0 });
});

test("restarting after an end: payments resume from the restart, the gap and earlier months stay as they were", () => {
  const rent = C.applyChange(get(3), { type: "end", endDate: "2027-06-30" }, ctx());
  const again = C.applyChange(rent, { type: "restart", fromDate: "2027-09-01", amount: 480000 }, ctx());
  const t = monthTotals(again);
  assert.deepEqual([t["2027-06"], t["2027-07"], t["2027-08"], t["2027-09"], t["2028-01"]], [472500, undefined, undefined, 480000, 480000]);
  assert.deepEqual(C.effectOf(rent, again, ctx()).endedMonths, []);
  noDuplicates(again);
  // Removing the end resumes it with nothing missing.
  const unended = C.applyChange(rent, { type: "end", endDate: null }, ctx());
  assert.deepEqual(monthTotals(unended)["2027-08"], 472500);
  // The sample's agency was ended and restarted: restarting again while it runs is refused.
  assert.throws(() => C.applyChange(get(10), { type: "restart", fromDate: "2026-12-01" }, ctx()), { code: "already_running" });
  assert.throws(() => C.applyChange(get(10), { type: "end", endDate: "2026-10-01" }, ctx()), { code: "not_running" });
});

test("deleting and restoring: all months change and come back exactly as they were", () => {
  const wages = get(1);
  const del = C.applyChange(wages, { type: "delete" }, ctx());
  assert.equal(occ(del).length, 0);
  const effect = C.effectOf(wages, del, ctx());
  assert.equal(effect.endedMonths.length, 18, "Dec 2025 to May 2027");
  assert.equal(C.kindOf(effect, { lateEntryAllowed: false }), "correction");
  const restored = C.applyChange({ ...del, deletedAt: "2027-06-15 10:00:00" }, { type: "restore" }, ctx());
  assert.deepEqual(sigs(restored), sigs(wages));
  assert.throws(() => C.applyChange(wages, { type: "restore" }, ctx()), { code: "not_deleted" });
  assert.throws(() => C.applyChange({ ...wages, deletedAt: "x" }, { type: "entry", scheduledDate: "2027-06-04", amount: 1 }, ctx()), { code: "deleted" });
});

test("moving a payment between months: both months change, totals over time stay the same", () => {
  const salary = get(2);
  // In the open month: normal.
  const inJune = C.applyChange(salary, { type: "entry", scheduledDate: "2027-06-18", movedToDate: "2027-07-01" }, ctx());
  const e1 = C.effectOf(salary, inJune, ctx());
  assert.deepEqual(e1.months.map((m) => m.month), ["2027-06", "2027-07"]);
  assert.equal(C.kindOf(e1, { lateEntryAllowed: false }), "normal");
  // Across an ended month: correction.
  const old = C.applyChange(salary, { type: "entry", scheduledDate: "2027-01-01", movedToDate: "2026-12-31" }, ctx());
  const e2 = C.effectOf(salary, old, ctx());
  assert.deepEqual(e2.endedMonths, ["2026-12", "2027-01"]);
  assert.equal(C.kindOf(e2, { lateEntryAllowed: true }), "late_entry", "kindOf only answers what it is told");
  assert.equal(C.isFill(salary, { type: "entry", scheduledDate: "2027-01-01", movedToDate: "2026-12-31" }), false, "a move is never a fill");
  const sum = (t) => Object.values(t).reduce((a, b) => a + b, 0);
  assert.equal(sum(monthTotals(old)), sum(monthTotals(salary)));
  noDuplicates(old);
  // Moving it back removes the entry.
  const back = C.applyChange(old, { type: "entry", scheduledDate: "2027-01-01", movedToDate: null }, ctx());
  assert.deepEqual(back.entries, []);
  assert.deepEqual(sigs(back), sigs(salary));
});

test("moving a payment onto a date that already has one: both stay, nothing lost or doubled", () => {
  const wages = get(1);
  const moved = C.applyChange(wages, { type: "entry", scheduledDate: "2027-06-18", movedToDate: "2027-06-25" }, ctx());
  const on25 = occ(moved).filter((o) => o.date === "2027-06-25");
  assert.deepEqual(on25.map((o) => o.scheduledDate), ["2027-06-18", "2027-06-25"]);
  assert.equal(occ(moved).length, occ(wages).length);
  noDuplicates(moved);
  const sumJune = (e) => occ(e).filter((o) => o.month === "2027-06").reduce((s, o) => s + o.amount, 0);
  assert.equal(sumJune(moved), sumJune(wages));
});

test("filling in a waiting amount in an ended month is a late entry; changing an entered one is a correction", () => {
  const wages = get(1);
  const fill = { type: "entry", scheduledDate: "2026-10-09", amount: 251000 };
  assert.equal(C.isFill(wages, fill), true);
  const filled = C.applyChange(wages, fill, ctx());
  const effect = C.effectOf(wages, filled, ctx());
  assert.equal(effect.endedMonths[0], "2026-10");
  assert.equal(C.kindOf(effect, { lateEntryAllowed: C.isFill(wages, fill) }), "late_entry");
  // Later unresolved estimates may follow (accepted); confirmed amounts never do.
  const before = occ(wages);
  const after = occ(filled);
  for (const o of before) {
    const a = after.find((x) => x.scheduledDate === o.scheduledDate);
    if (!o.estimated) assert.equal(a.amount, o.amount, `${o.scheduledDate} confirmed`);
    if (o.estimated && o.date < "2026-10-09") assert.equal(a.amount, o.amount, `${o.scheduledDate} earlier estimate`);
  }
  const change = { type: "entry", scheduledDate: "2026-10-16", amount: 1 };
  assert.equal(C.isFill(wages, change), false, "it already had an amount");
  assert.equal(C.kindOf(C.effectOf(wages, C.applyChange(wages, change, ctx()), ctx()), { lateEntryAllowed: false }), "correction");
  // Overriding a fixed payment is never a fill.
  assert.equal(C.isFill(get(2), { type: "entry", scheduledDate: "2027-06-11", amount: 1 }), false);
  // Clearing an amount brings the estimate back.
  const cleared = C.applyChange(filled, { type: "entry", scheduledDate: "2026-10-09", amount: null }, ctx());
  assert.deepEqual(sigs(cleared), sigs(wages));
});

test("skipping: the payment counts nothing and feeds no estimate; un-skipping restores it", () => {
  const elec = get(5);
  const skipped = C.applyChange(elec, { type: "entry", scheduledDate: "2027-04-20", skipped: true }, ctx());
  const a = occ(skipped);
  assert.equal(a.find((o) => o.scheduledDate === "2027-04-20").status, "skipped");
  const may = a.find((o) => o.scheduledDate === "2027-05-20");
  const elecRaw = S.electricityEntries();
  const n = elecRaw.length;
  assert.equal(may.amount, Math.round((elecRaw[n - 4].amount + elecRaw[n - 3].amount + elecRaw[n - 2].amount) / 3), "Apr is left out of May's average");
  const unskipped = C.applyChange(skipped, { type: "entry", scheduledDate: "2027-04-20", skipped: false }, ctx());
  assert.deepEqual(sigs(unskipped), sigs(elec));
});

test("frequency and payment-date changes: a new rhythm from a date; entered amounts are never orphaned", () => {
  const wages = get(1);
  const bi = C.applyChange(wages, { type: "version", effectiveFrom: "2027-07-02", frequency: "biweekly" }, ctx());
  assert.deepEqual(occ(bi).filter((o) => o.month === "2027-07").map((o) => o.date), ["2027-07-02", "2027-07-16", "2027-07-30"]);
  assert.deepEqual(C.effectOf(wages, bi, ctx()).endedMonths, []);
  assert.deepEqual(endedPart(monthTotals(bi)), endedPart(monthTotals(wages)));
  // Rewriting the rhythm from the start would leave entered amounts without their date: refused.
  assert.throws(() => C.applyChange(wages, { type: "rewrite", versionId: 101, frequency: "biweekly" }, ctx()), (err) => err.code === "entries_would_be_lost" && err.details.dates.length > 10);
  // Monthly payment day 20 -> 28 from July (normal), and rewritten from the start (correction, refused: entries).
  const elec = get(5);
  const day28 = C.applyChange(elec, { type: "version", effectiveFrom: "2027-07-01", firstDate: "2027-07-28" }, ctx());
  assert.deepEqual(occ(day28).filter((o) => o.date >= "2027-06-01" && o.date < "2027-09-01").map((o) => o.date), ["2027-06-20", "2027-07-28", "2027-08-28"]);
  assert.throws(() => C.applyChange(elec, { type: "rewrite", versionId: 501, firstDate: "2025-12-28" }, ctx()), { code: "entries_would_be_lost" });
  // Ending before an entered amount is refused too.
  const withFuture = C.applyChange(elec, { type: "entry", scheduledDate: "2027-08-20", amount: 70000 }, ctx());
  assert.throws(() => C.applyChange(withFuture, { type: "end", endDate: "2027-07-31" }, ctx()), { code: "entries_would_be_lost" });
  // Earlier start date (correction): adds payments in ended months.
  const soft = get(4);
  const earlier = C.applyChange(soft, { type: "rewrite", versionId: 401, effectiveFrom: "2025-12-01", firstDate: "2025-12-01" }, ctx());
  assert.ok(C.effectOf(soft, earlier, ctx()).endedMonths.length > 0);
});

test("category changes: from a date (ended months keep their category) or as a correction (always)", () => {
  const elec = get(5);
  const from = C.applyChange(elec, { type: "version", effectiveFrom: "2027-06-01", categoryId: 9 }, ctx());
  assert.deepEqual(C.effectOf(elec, from, ctx()).endedMonths, []);
  assert.equal(occ(from).find((o) => o.date === "2027-05-20").categoryId, 4);
  assert.equal(occ(from).find((o) => o.date === "2027-06-20").categoryId, 9);
  const always = C.applyChange(elec, { type: "rewrite", versionId: 501, categoryId: 9 }, ctx());
  const effect = C.effectOf(elec, always, ctx());
  assert.equal(effect.endedMonths.length, 18);
  assert.ok(effect.months.every((m) => m.before === m.after), "totals unchanged; only where they count changes");
  assert.equal(C.kindOf(effect, { lateEntryAllowed: false }), "correction");
  // Archived categories can't be chosen; an expense already in one can still be edited.
  const c2 = ctx({ categories: ctx().categories.map((c) => (c.id === 9 ? { ...c, archivedAt: "2027-01-01" } : c)) });
  assert.throws(() => C.applyChange(elec, { type: "version", effectiveFrom: "2027-07-01", categoryId: 9 }, c2), { code: "archived_category" });
  assert.doesNotThrow(() => C.applyChange(get(6), { type: "version", effectiveFrom: "2027-07-01", amount: 140000 }, c2));
});

test("several future-dated versions: a change carries into later versions that copied it, planned values are kept", () => {
  const rent = get(3); // 4,500 -> 4,725 (2027-01) -> 4,950 (2028-01)
  const cat = C.applyChange(rent, { type: "version", effectiveFrom: "2027-07-01", categoryId: 6 }, ctx());
  assert.deepEqual(cat.versions.map((v) => [v.effectiveFrom, v.amount, v.categoryId]), [
    ["2025-12-01", 450000, 3],
    ["2027-01-01", 472500, 3],
    ["2027-07-01", 472500, 6],
    ["2028-01-01", 495000, 6],
  ]);
  const amt = C.applyChange(rent, { type: "version", effectiveFrom: "2027-07-01", amount: 480000 }, ctx());
  assert.deepEqual(amt.versions.map((v) => v.amount), [450000, 472500, 480000, 495000], "the planned 2028 raise keeps its own amount");
  // Changing exactly on a planned version's date edits it.
  const onPlan = C.applyChange(rent, { type: "version", effectiveFrom: "2028-01-01", amount: 500000 }, ctx());
  assert.equal(onPlan.versions.length, 3);
  assert.equal(onPlan.versions[2].amount, 500000);
  // Removing a planned version.
  const removed = C.applyChange(rent, { type: "remove_version", versionId: 303 }, ctx());
  assert.equal(monthTotals(removed)["2028-01"], 472500);
  assert.deepEqual(C.effectOf(rent, removed, ctx()).endedMonths, []);
  assert.throws(() => C.applyChange(rent, { type: "remove_version", versionId: 301 }, ctx()), { code: "bad_version" });
  assert.throws(() => C.applyChange(rent, { type: "version", effectiveFrom: "2027-07-01" }, ctx()), { code: "nothing_changed" });
});

test("backdated corrections: an amount rewritten from the start changes ended months, with before and after", () => {
  const ins = get(6);
  const fixed = C.applyChange(ins, { type: "rewrite", versionId: 601, amount: 140000 }, ctx());
  const effect = C.effectOf(ins, fixed, ctx());
  assert.deepEqual(effect.endedMonths, ["2026-02", "2026-05", "2026-08", "2026-11", "2027-02", "2027-05"]);
  assert.deepEqual(effect.months[0], { month: "2026-02", ended: true, before: 135000, after: 140000 });
  assert.equal(effect.earliestAffectedDate, "2026-02-28");
  // A version from a past date is the same correction, offered by the same check.
  const fromPast = C.applyChange(ins, { type: "version", effectiveFrom: "2027-01-01", amount: 140000 }, ctx());
  assert.deepEqual(C.effectOf(ins, fromPast, ctx()).endedMonths, ["2027-02", "2027-05"]);
});

test("spread purchases: re-spread from next month (normal) or from the start (correction)", () => {
  const forklift = get(8);
  const longer = C.applyChange(forklift, { type: "respread", fromMonth: "2027-07", allocationMonths: 48 }, ctx());
  assert.deepEqual(C.effectOf(forklift, longer, ctx()).endedMonths, []);
  const parts = O.allocationParts(longer);
  assert.equal(parts.length, 48);
  assert.equal(parts.reduce((s, p) => s + p.amount, 0), 1200000);
  assert.deepEqual(parts.slice(0, 16).map((p) => p.amount), O.allocationParts(forklift).slice(0, 16).map((p) => p.amount));
  const cheaper = C.applyChange(forklift, { type: "respread", fromMonth: "2027-07", amount: 1100000 }, ctx());
  assert.equal(O.allocationParts(cheaper).reduce((s, p) => s + p.amount, 0), 1100000);
  assert.throws(() => C.applyChange(forklift, { type: "respread", fromMonth: "2027-07", amount: 100000 }, ctx()), { code: "below_spread" });
  assert.throws(() => C.applyChange(forklift, { type: "respread", fromMonth: "2027-07", allocationMonths: 12 }, ctx()), { code: "too_short" });
  assert.throws(() => C.applyChange(forklift, { type: "respread", fromMonth: "2026-03", amount: 1 }, ctx()), { code: "use_correction" });
  const all = C.applyChange(forklift, { type: "respread_all", allocationMonths: 24 }, ctx());
  const effect = C.effectOf(forklift, all, ctx());
  assert.equal(effect.endedMonths[0], "2026-03");
  assert.equal(C.kindOf(effect, { lateEntryAllowed: false }), "correction");
  assert.equal(O.allocationParts(all).reduce((s, p) => s + p.amount, 0), 1200000);
  // A purchase entered late (created now with a date in an ended month) is a late entry.
  const created = C.createExpense({ kind: "allocated", name: "Racking", categoryId: 7, date: "2027-02-10", amount: 360000, allocationMonths: 12 }, ctx());
  assert.equal(C.kindOf(C.effectOf(null, created, ctx()), { lateEntryAllowed: true }), "late_entry");
});

test("changing the records start: months before it disappear, later months stay, earlier history appears", () => {
  const s = S.build();
  const at = (rs) => X.buildBook({ expenses: s.expenses, recordsStart: rs, today: TODAY, horizonMonth: "2027-12" });
  const dec = at("2025-12");
  const mar = at("2026-03");
  const total = (b, m) => (b.byMonth.get(m) || []).filter((o) => o.status !== "skipped").reduce((x, o) => x + o.amount, 0);
  for (const m of ["2025-12", "2026-01", "2026-02"]) assert.equal(total(mar, m), 0);
  // Everything from Mar 2026 is the same (every estimate here is based on amounts after Mar 2026).
  for (const m of D.monthRange("2026-03", "2027-12")) assert.equal(total(mar, m), total(dec, m), m);
  assert.equal(X.oneOffAverage(mar, "2026-03-31").months, 1);
  // An earlier start shows history entered for it; nothing before it nags for amounts.
  const nov = at("2025-11");
  assert.equal(total(nov, "2025-11"), 135000, "the Nov 30 insurance payment");
  const gas = { id: 99, kind: "recurring", name: "Gas", deletedAt: null, entries: [], versions: [{ id: 9901, effectiveFrom: "2025-01-01", active: true, categoryId: 4, amount: 9000, frequency: "monthly", firstDate: "2025-01-10", isVariable: true, estimateMethod: "average3" }] };
  const waiting = (rs) => O.occurrencesOf(gas, { until: TODAY, today: TODAY, recordsStart: rs }).occurrences.filter((o) => o.status === "estimated").length;
  assert.deepEqual([waiting("2025-12"), waiting("2025-11")], [19, 20], "an earlier start asks for one more month of amounts, nothing before it");
  assert.throws(() => C.createExpense({ kind: "one_time", name: "Old", categoryId: 6, date: "2025-11-30", amount: 100 }, ctx()), { code: "before_records_start" });
});

test("create: validation, end dates, running-since dates, credits; duplicate copies the definition only", () => {
  assert.throws(() => C.createExpense({ kind: "one_time", name: " ", categoryId: 6, date: "2027-06-01", amount: 100 }, ctx()), { code: "required" });
  assert.throws(() => C.createExpense({ kind: "one_time", name: "A", categoryId: 99, date: "2027-06-01", amount: 100 }, ctx()), { code: "bad_category" });
  assert.throws(() => C.createExpense({ kind: "one_time", name: "A", categoryId: 6, date: "2027-06-31", amount: 100 }, ctx()), { code: "bad_date" });
  assert.throws(() => C.createExpense({ kind: "one_time", name: "A", categoryId: 6, date: "2027-06-01", amount: 0 }, ctx()), { code: "bad_amount" });
  assert.throws(() => C.createExpense({ kind: "recurring", name: "A", categoryId: 6, frequency: "daily", firstDate: "2027-06-01", amount: 100 }, ctx()), { code: "bad_frequency" });
  assert.throws(() => C.createExpense({ kind: "recurring", name: "A", categoryId: 6, frequency: "weekly", firstDate: "2027-06-01", amount: -5 }, ctx()), { code: "bad_amount" });
  assert.throws(() => C.createExpense({ kind: "allocated", name: "A", categoryId: 7, date: "2027-06-01", amount: 100, allocationMonths: 0 }, ctx()), { code: "bad_months" });
  assert.throws(() => C.createExpense({ kind: "allocated", name: "A", categoryId: 7, date: "2027-06-01", amount: 100, allocationMonths: 3, allocationStartMonth: "2027-05" }, ctx()), { code: "start_before_purchase" });
  const credit = C.createExpense({ kind: "one_time", name: "Refund", categoryId: 8, date: "2027-06-02", amount: -2500 }, ctx());
  assert.equal(occ(credit)[0].amount, -2500);
  const temp = C.createExpense({ kind: "recurring", name: "Seasonal help", categoryId: 1, frequency: "weekly", firstDate: "2027-11-05", endDate: "2027-12-24", amount: 60000 }, ctx());
  assert.deepEqual([occ(temp).length, occ(temp)[occ(temp).length - 1].date], [8, "2027-12-24"]);
  // A yearly renewal entered with its next date but running since last year counts in the typical month now.
  const licence = C.createExpense({ kind: "recurring", name: "Design tool", categoryId: 5, frequency: "yearly", firstDate: "2027-09-01", startDate: "2026-09-01", amount: 60000 }, ctx());
  const b = X.buildBook({ expenses: [licence], recordsStart: S.RECORDS_START, today: TODAY, horizonMonth: "2027-12" });
  assert.equal(X.typicalMonth(b, TODAY).totals.fixed, 5000);
  assert.deepEqual(occ(licence).map((o) => o.date), ["2026-09-01", "2027-09-01"]);
  // Duplicate: the definition, with today's dates and no payments, entries or history.
  const t = C.templateOf(get(1), TODAY);
  assert.deepEqual(t, { kind: "recurring", name: "Warehouse wages", vendor: null, notes: null, categoryId: 1, amount: 240000, frequency: "weekly", isVariable: true, estimateMethod: "average3", firstDate: TODAY, startDate: null, endDate: null });
  const copy = C.createExpense(t, ctx());
  assert.deepEqual(copy.entries, []);
  assert.equal(copy.versions.length, 1);
  assert.deepEqual(C.templateOf(get(26), TODAY).excludeFromTypical, true);
});

test("budgets: this month only, from this month on (replacing later ones), back to the carried amount; ended months", () => {
  const rows = S.build().budgets;
  const bctx = ctx();
  const once = B.setBudget(rows, { categoryId: 1, month: "2027-07", amount: 2000000, scope: "month" }, bctx);
  assert.deepEqual([X.budgetFor(once, 1, "2027-07").amount, X.budgetFor(once, 1, "2027-08").amount], [2000000, 1900000]);
  assert.deepEqual(B.budgetEffect(rows, once, 1, bctx, "2028-06").months.map((m) => m.month), ["2027-07"]);
  const onward = B.setBudget(once, { categoryId: 1, month: "2027-06", amount: 2100000, scope: "onward" }, bctx);
  assert.deepEqual([X.budgetFor(onward, 1, "2027-06").amount, X.budgetFor(onward, 1, "2027-07").amount, X.budgetFor(onward, 1, "2027-05").amount], [2100000, 2100000, 1900000]);
  assert.deepEqual(B.budgetEffect(once, onward, 1, bctx, "2028-06").endedMonths, []);
  const inherit = B.setBudget(rows, { categoryId: 4, month: "2027-01", amount: null, scope: "inherit" }, bctx);
  assert.equal(X.budgetFor(inherit, 4, "2027-01").amount, 80000);
  assert.deepEqual(B.budgetEffect(rows, inherit, 4, bctx, "2028-06").endedMonths, ["2027-01"]);
  const none = B.setBudget(rows, { categoryId: null, month: "2027-08", amount: null, scope: "onward" }, bctx);
  assert.equal(X.budgetFor(none, null, "2027-09").amount, null);
  assert.throws(() => B.setBudget(rows, { categoryId: 1, month: "2025-11", amount: 1, scope: "month" }, bctx), { code: "before_records_start" });
  assert.throws(() => B.setBudget(rows, { categoryId: 1, month: "2027-07", amount: -1, scope: "month" }, bctx), { code: "bad_amount" });
});

test("no expense is lost or counted twice across a long series of changes", () => {
  // Apply a mixed series to every repeating expense of the sample, checking after each step that every scheduled
  // payment appears at most once, that months add up to the occurrences, and that normal edits leave ended months alone.
  const steps = [
    { type: "entry", scheduledDate: null, movedToDate: "+3" },
    { type: "version", effectiveFrom: "2027-07-01", amount: "+10%" },
    { type: "end", endDate: "2027-10-31" },
    { type: "restart", fromDate: "2027-12-01" },
    { type: "entry", scheduledDate: null, skipped: true },
  ];
  for (const original of S.build().expenses.filter((e) => e.kind === "recurring" && !e.deletedAt)) {
    let e = original;
    for (const step of steps) {
      const upcoming = occ(e).filter((o) => o.status === "upcoming" && !o.moved && o.date < "2027-10-01");
      let change = { ...step };
      if (step.type === "entry") {
        if (!upcoming.length) continue;
        change.scheduledDate = upcoming[0].scheduledDate;
        if (step.movedToDate) change.movedToDate = D.addDays(upcoming[0].scheduledDate, 3);
      }
      if (step.amount) {
        const v = O.versionAt(e, "2027-07-01");
        if (!v || !v.active) continue;
        change.amount = Math.round(v.amount * 1.1);
      }
      if (step.type === "end" && !(O.versionAt(e, "2027-10-31") || {}).active) continue;
      if (step.type === "restart" && (O.versionAt(e, "2027-12-01") || {}).active) continue;
      const next = C.applyChange(e, change, ctx());
      const effect = C.effectOf(e, next, ctx());
      assert.deepEqual(effect.endedMonths, [], `${original.name}: ${step.type} is a normal edit`);
      noDuplicates(next);
      const list = occ(next);
      const byMonth = monthTotals(next);
      assert.equal(Object.values(byMonth).reduce((a, b) => a + b, 0), list.filter((o) => o.status !== "skipped").reduce((s, o) => s + o.amount, 0));
      e = next;
    }
    assert.deepEqual(endedPart(monthTotals(e)), endedPart(monthTotals(original)), `${original.name}: ended months unchanged`);
  }
});
