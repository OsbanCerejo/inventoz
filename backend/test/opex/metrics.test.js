"use strict";
// Figures of Operating Expenses over the 19-month sample business: every total reconciles with the occurrences, and the
// headline figures match sums worked out directly from the raw inputs (not through the engine).

const test = require("node:test");
const assert = require("node:assert/strict");

const D = require("../../modules/opex/engine/dates");
const { roundDiv } = require("../../modules/opex/engine/money");
const O = require("../../modules/opex/engine/occurrences");
const X = require("../../modules/opex/engine/metrics");
const S = require("./fixtures/sampleBusiness");

const book = (over = {}) => {
  const s = S.build();
  return X.buildBook({ expenses: over.expenses || s.expenses, recordsStart: over.recordsStart || s.recordsStart, today: over.today || s.today, horizonMonth: over.horizonMonth || "2028-06" });
};
const ALL_MONTHS = D.monthRange("2025-12", "2028-06");
const sumOf = (list) => list.reduce((s, o) => s + o.amount, 0);
const counted = (list) => list.filter((o) => o.status !== "skipped");

test("every month reconciles: recorded + estimated + upcoming = categories = kinds of cost = the occurrences", () => {
  const b = book();
  let grand = 0;
  for (const m of ALL_MONTHS) {
    const occs = counted(b.occurrences.filter((o) => o.month === m));
    const view = X.monthView(b, m, X.oneOffAverage(b, b.today));
    assert.equal(view.scheduled, sumOf(occs), `${m} total`);
    assert.equal(view.recorded + view.estimated + view.upcoming, view.scheduled, `${m} statuses`);
    assert.equal(view.categories.reduce((s, c) => s + c.scheduled, 0), view.scheduled, `${m} categories`);
    assert.equal(Object.values(view.lines).reduce((s, l) => s + l.amount, 0), view.scheduled, `${m} kinds`);
    assert.equal(Object.values(view.lines).reduce((s, l) => s + l.count, 0), occs.length, `${m} count`);
    if (m < "2027-06") assert.equal(view.upcoming, 0, `${m} ended: nothing upcoming`);
    if (m > "2027-06") assert.equal(view.recorded + view.estimated, 0, `${m} future: everything upcoming`);
    grand += view.scheduled;
  }
  assert.equal(grand, sumOf(counted(b.occurrences)));
  const cmp = X.compare(b, { from: "2025-12", to: "2028-06", month: "2027-06" });
  assert.equal(cmp.total, grand, "the compare range adds up to the same occurrences");
  assert.equal(cmp.fixedVsVariable.fixed + cmp.fixedVsVariable.variable, grand);
  assert.equal(cmp.categories.reduce((s, c) => s + c.amount, 0), grand);
});

test("each kind of expense matches its raw inputs month by month", () => {
  const b = book();
  const s = S.build();
  const deleted = new Set(s.expenses.filter((e) => e.deletedAt).map((e) => e.id));
  // One-offs and credits: straight from the list.
  for (const m of ALL_MONTHS) {
    const raw = S.ONE_OFFS.filter(([id, d]) => D.monthOf(d) === m && !deleted.has(id)).reduce((x, r) => x + r[4], 0);
    assert.equal(sumOf(b.occurrences.filter((o) => o.kind === "one_time" && o.month === m)), raw, `one-offs ${m}`);
  }
  assert.equal(b.occurrences.some((o) => o.expenseId === 11), false, "the deleted duplicate counts nowhere");
  // Wages: entered amounts by the date they were paid, the skipped week nowhere, the rest estimated.
  const wages = b.per.get(1).occurrences;
  const fridays = S.fridays("2025-12-05", "2028-06-30");
  assert.equal(wages.length, fridays.length, "one occurrence per Friday, the moved one included");
  for (const m of D.monthRange("2025-12", "2027-05")) {
    const raw = fridays
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d !== S.WAGE_SKIPPED && !S.WAGE_WAITING.includes(d))
      .filter(({ d }) => D.monthOf(d === S.WAGE_MOVED.scheduledDate ? S.WAGE_MOVED.movedToDate : d) === m)
      .reduce((x, { i }) => x + S.wageAmount(i), 0);
    assert.equal(sumOf(wages.filter((o) => o.month === m && o.status === "recorded")), raw, `wages recorded ${m}`);
  }
  assert.equal(wages.find((o) => o.scheduledDate === S.WAGE_MOVED.scheduledDate).date, "2026-07-02");
  assert.equal(wages.find((o) => o.scheduledDate === S.WAGE_SKIPPED).status, "skipped");
  assert.deepEqual(wages.filter((o) => o.status === "estimated").map((o) => o.date), S.WAGE_WAITING);
  // Salary: three paydays in Jan and Jul 2026, at the old and new amount.
  const salary = (m) => b.per.get(2).occurrences.filter((o) => o.month === m);
  assert.deepEqual([salary("2026-01").length, sumOf(salary("2026-01"))], [3, 900000]);
  assert.deepEqual([salary("2026-07").length, sumOf(salary("2026-07"))], [3, 945000]);
  assert.equal(sumOf(salary("2026-06")), 600000);
  // Subscription on the 31st, insurance from Nov 30, licence anchored on Feb 29.
  assert.deepEqual(b.per.get(4).occurrences.filter((o) => o.date.slice(0, 4) === "2026").map((o) => o.date.slice(5)), ["01-31", "02-28", "03-31", "04-30", "05-31", "06-30", "07-31", "08-31", "09-30", "10-31", "11-30", "12-31"]);
  assert.deepEqual(b.per.get(6).occurrences.slice(0, 5).map((o) => o.date), ["2026-02-28", "2026-05-30", "2026-08-30", "2026-11-30", "2027-02-28"]);
  assert.deepEqual(b.per.get(7).occurrences.map((o) => o.date), ["2026-02-28", "2027-02-28", "2028-02-29"]);
  // Rent: three amounts over time (two future-dated raises).
  const rent = (m) => sumOf(b.per.get(3).occurrences.filter((o) => o.month === m));
  assert.deepEqual([rent("2026-12"), rent("2027-01"), rent("2028-01")], [450000, 472500, 495000]);
  // Spread purchases add up to their totals across all their months.
  assert.equal(sumOf(O.allocationParts(S.build().expenses[7])), 1200000);
  assert.equal(sumOf(b.per.get(9).occurrences), 100000);
  // Agency: weekly from May 1 to Aug 31, then Nov 6 to Jan 31 at the new rate.
  const agency = b.per.get(10).occurrences;
  assert.equal(agency.filter((o) => o.date < "2026-09-01").length, O.scheduleDates("2026-05-01", "weekly", "2026-05-01", "2026-08-31").length);
  assert.equal(agency.some((o) => o.date >= "2026-09-01" && o.date < "2026-11-06"), false);
  assert.equal(agency.filter((o) => o.date >= "2026-11-06").every((o) => o.amount === 85000 && o.date <= "2027-01-31"), true);
});

test("usual one-offs: last 12 complete months, zero months included, excluded ones apart, not enough history", () => {
  const b = book();
  const june = X.oneOffAverage(b, "2027-06-15");
  // Jun 2026 - May 2027: 38850 + 64000 + 250000 + 22500 - 5000 + 31500 = 401850; the roof repair (800000) is excluded.
  assert.deepEqual([june.from, june.to, june.months, june.total, june.excluded, june.average], ["2026-06", "2027-05", 12, 401850, 800000, roundDiv(401850, 12)]);
  assert.equal(june.average, 33488);
  // With fewer complete months than 12, only those (months with none count as zero).
  const mar = X.oneOffAverage(b, "2026-03-31");
  assert.deepEqual([mar.from, mar.to, mar.months, mar.total, mar.average], ["2025-12", "2026-03", 4, 18540 + 42075 + 21010 + 42000, 30906]);
  const feb = X.oneOffAverage(b, "2026-02-10");
  assert.deepEqual([feb.months, feb.average], [2, 30308]);
  // In the records start month itself there is no complete month: no average, not zero.
  const none = X.oneOffAverage(b, "2025-12-15");
  assert.deepEqual([none.available, none.months, none.average], [false, 0, null]);
  const t = X.typicalMonth(b, "2025-12-15");
  assert.equal(t.oneOffs.available, false);
  assert.equal(t.totals.oneOffs, 0);
});

test("typical month: fixed and variable at their monthly rate, spread parts, usual one-offs; per day; yearly rate", () => {
  const b = book();
  const t = X.typicalMonth(b, "2027-06-15");
  // Salary 3,150 every 2 weeks = 6,825/month; rent 4,725; software 299; insurance 1,350/quarter = 450; licence 1,200/year = 100.
  assert.equal(t.totals.fixed, 682500 + 472500 + 29900 + 45000 + 10000);
  assert.deepEqual(t.lines.fixed.map((l) => l.expenseId).sort((a, c) => a - c), [2, 3, 4, 6, 7], "the ended agency is not in it");
  // Wages: average of the 3 latest entered weeks before today (Jun 4 and 11 are waiting) × 52 / 12.
  const fr = S.fridays("2025-12-05", "2027-06-15");
  const idx = (d) => fr.indexOf(d);
  const wageEstimate = roundDiv(S.wageAmount(idx("2027-05-14")) + S.wageAmount(idx("2027-05-21")) + S.wageAmount(idx("2027-05-28")), 3);
  const elec = S.electricityEntries();
  const elecEstimate = roundDiv(elec[elec.length - 3].amount + elec[elec.length - 2].amount + elec[elec.length - 1].amount, 3);
  assert.equal(t.totals.variable, roundDiv(wageEstimate * 52, 12) + elecEstimate);
  // Forklift: part 16 of 36 (parts 13 onward are 333.33).
  assert.deepEqual(t.lines.allocated.map((l) => [l.expenseId, l.amount, l.part.index]), [[8, 33333, 16]]);
  assert.equal(t.totals.oneOffs, 33488);
  assert.equal(t.total, t.totals.fixed + t.totals.variable + t.totals.allocated + t.totals.oneOffs);
  assert.equal(t.perDay, roundDiv(t.total * 12, 365));
  assert.equal(t.yearlyRate, t.total * 12);
  assert.equal(t.endingWithin12Months, 0);
  // In Jan 2027 the agency runs until Jan 31 and the computers end in Apr: both end within 12 months.
  const jan = X.typicalMonth(b, "2027-01-10");
  assert.equal(jan.lines.fixed.find((l) => l.expenseId === 10).endsOn, "2027-01-31");
  assert.equal(jan.endingWithin12Months, roundDiv(85000 * 52, 12) + jan.lines.allocated.find((l) => l.expenseId === 9).amount + jan.lines.allocated.find((l) => l.expenseId === 8).amount * 0);
});

test("usual one-offs still expected: prorated by days left, never counting entered one-offs twice", () => {
  const b = book();
  const avg = X.oneOffAverage(b, b.today);
  // June 2027 (15 of 30 days left): half the average is 16,744; the booked 300.00 lunch covers it.
  const jun = X.oneOffsStillExpected(b, "2027-06", avg);
  assert.deepEqual([jun.daysLeft, jun.share, jun.enteredAhead, jun.amount], [15, 16744, 30000, 0]);
  // July: the whole average; the 950.00 shelving already entered covers it.
  const jul = X.oneOffsStillExpected(b, "2027-07", avg);
  assert.deepEqual([jul.share, jul.enteredAhead, jul.amount], [33488, 95000, 0]);
  // August: nothing entered yet, the full average.
  assert.equal(X.oneOffsStillExpected(b, "2027-08", avg).amount, 33488);
  // Ended months: nothing more to come.
  assert.equal(X.oneOffsStillExpected(b, "2027-05", avg).amount, 0);
  for (const m of D.monthRange("2027-06", "2028-06")) {
    const v = X.monthView(b, m, avg);
    const entered = b.occurrences.filter((o) => o.month === m && o.kind === "one_time" && !o.excludeFromTypical && o.status === "upcoming").reduce((x, o) => x + o.amount, 0);
    // One-offs in the expected total = the larger of the usual share and what is entered, never both added.
    assert.equal(v.expected - (v.scheduled - entered), Math.max(v.usualOneOffs.share, entered), m);
  }
});

test("month views: per day so far vs projected per day; ended months per day; last and next month", () => {
  const b = book();
  const avg = X.oneOffAverage(b, b.today);
  const cur = X.monthView(b, "2027-06", avg);
  assert.equal(cur.phase, "current");
  assert.equal(cur.daily.daysElapsed, 15);
  assert.equal(cur.daily.soFar, roundDiv(cur.recorded + cur.estimated, 15));
  assert.equal(cur.daily.projected, roundDiv(cur.expected, 30));
  assert.notEqual(cur.daily.soFar, roundDiv(cur.recorded + cur.estimated, 30), "so far is not divided by the whole month");
  const may = X.monthView(b, "2027-05", avg);
  assert.deepEqual([may.phase, may.daily.month, may.expected], ["past", roundDiv(may.scheduled, 31), may.scheduled]);
  const jul = X.monthView(b, "2027-07", avg);
  assert.equal(jul.phase, "future");
  assert.equal(jul.daily.projected, roundDiv(jul.expected, 31));
  assert.equal(jul.lines.oneTime.amount, 95000, "entered future one-offs are in the scheduled forecast");
  assert.equal(jul.upcomingEstimated, jul.lines.variable.estimated);
});

test("budgets: one-month rows win, otherwise the latest from-month row; overall vs categories", () => {
  const s = S.build();
  const b = book();
  assert.equal(X.budgetFor(s.budgets, null, "2027-06").amount, 3000000);
  assert.equal(X.budgetFor(s.budgets, 1, "2026-12").amount, 1800000);
  assert.equal(X.budgetFor(s.budgets, 1, "2027-06").amount, 1900000);
  assert.equal(X.budgetFor(s.budgets, 4, "2027-01").amount, 95000);
  assert.equal(X.budgetFor(s.budgets, 4, "2027-02").amount, 80000);
  assert.equal(X.budgetFor(s.budgets, 3, "2027-02").amount, null);
  const view = X.monthView(b, "2027-06", X.oneOffAverage(b, b.today));
  const bv = X.budgetView(view, s.budgets, s.categories);
  assert.equal(bv.overall.budget, 3000000);
  assert.equal(bv.overall.spent, view.recorded + view.estimated);
  assert.equal(bv.overall.remaining, 3000000 - bv.overall.spent);
  assert.equal(bv.overall.projected, view.expected);
  assert.equal(bv.overall.overUnder, 3000000 - view.expected);
  const wages = bv.categories.find((c) => c.categoryId === 1);
  const wageView = view.categories.find((c) => c.categoryId === 1);
  assert.deepEqual([wages.budget, wages.spent, wages.upcoming, wages.projected], [1900000, wageView.toDate, wageView.upcoming, wageView.scheduled]);
  assert.equal(bv.categories.find((c) => c.categoryId === 3).budget, null);
});

test("compare: year to date, average month, fixed vs variable, categories with credits, top 5, against earlier months", () => {
  const b = book();
  const c = X.compare(b, { from: "2026-06", to: "2027-05", month: "2027-06" });
  const months = D.monthRange("2026-06", "2027-05");
  const total = months.reduce((x, m) => x + sumOf(counted(b.occurrences.filter((o) => o.month === m))), 0);
  assert.equal(c.total, total);
  assert.equal(c.averageMonth, roundDiv(total, 12));
  const snacks = counted(b.occurrences.filter((o) => months.includes(o.month) && o.categoryId === 6));
  assert.equal(c.categories.find((x) => x.categoryId === 6).amount, sumOf(snacks), "the supplier credit reduces its category");
  assert.ok(snacks.some((o) => o.amount < 0));
  const fixedKinds = counted(b.occurrences.filter((o) => months.includes(o.month) && (o.kind === "allocated" || (o.kind === "recurring" && !o.isVariable))));
  assert.equal(c.fixedVsVariable.fixed, sumOf(fixedKinds));
  assert.equal(c.top.length, 5);
  assert.equal(c.top[0].name, "Warehouse wages");
  assert.ok(c.top.every((t, i) => i === 0 || c.top[i - 1].amount >= t.amount));
  const monthTotal = (m) => sumOf(counted(b.occurrences.filter((o) => o.month === m)));
  assert.equal(c.versus.lastMonth, monthTotal("2027-05"));
  assert.equal(c.versus.average3, roundDiv(monthTotal("2027-03") + monthTotal("2027-04") + monthTotal("2027-05"), 3));
  assert.equal(c.versus.sameMonthLastYear, monthTotal("2026-06"));
  const toDate = counted(b.occurrences.filter((o) => o.month === "2027-06" && o.status !== "upcoming"));
  assert.equal(c.yearToDate.total, D.monthRange("2027-01", "2027-05").reduce((x, m) => x + monthTotal(m), 0) + sumOf(toDate));
  // Before the records start there is nothing to compare against.
  const early = X.compare(b, { from: "2025-12", to: "2025-12", month: "2025-12" });
  assert.deepEqual([early.versus.lastMonth, early.versus.average3, early.versus.sameMonthLastYear], [null, null, null]);
});

test("next 12 months and chart: scheduled with estimates shown, one-offs not added", () => {
  const b = book();
  const n = X.next12Months(b);
  assert.deepEqual([n[0].month, n[11].month], ["2027-07", "2028-06"]);
  for (const r of n) assert.equal(r.scheduled, sumOf(counted(b.occurrences.filter((o) => o.month === r.month))));
  const ch = X.chart(b);
  assert.deepEqual([ch[0].month, ch[ch.length - 1].month, ch.length], ["2026-07", "2027-09", 15]);
  for (const r of ch) assert.equal(r.recorded + r.estimated + r.upcoming, r.total);
});

test("alerts: waiting amounts, budgets, due soon, renewals, amount up, category up, spread ending; dismissal keys", () => {
  const s = S.build();
  const b = book();
  const view = X.monthView(b, "2027-06", X.oneOffAverage(b, b.today));
  const list = X.alerts(b, { settings: null, view, budgets: s.budgets, categories: s.categories });
  const waiting = list.find((a) => a.type === "waiting");
  assert.equal(waiting.count, 4, "3 wage weeks and May electricity");
  assert.equal(list.filter((a) => a.type === "dueSoon").length, 1);
  // Switched off: gone.
  const off = X.alerts(b, { settings: { waiting: { on: false }, dueSoon: { on: false } }, view, budgets: s.budgets, categories: s.categories });
  assert.equal(off.some((a) => a.type === "waiting" || a.type === "dueSoon"), false);

  // Renewals and spread ending (Apr 10, 2027): the computers' last month, the May 30 insurance within 30 days... not yet (50 days).
  const apr = book({ today: "2027-04-10" });
  const aprView = X.monthView(apr, "2027-04", X.oneOffAverage(apr, apr.today));
  const aprAlerts = X.alerts(apr, { settings: null, view: aprView, budgets: s.budgets, categories: s.categories });
  assert.ok(aprAlerts.some((a) => a.type === "allocationEnding" && a.expenseId === 9));
  assert.equal(aprAlerts.some((a) => a.type === "renewal"), false);
  const may = book({ today: "2027-05-05" });
  const mayAlerts = X.alerts(may, { settings: null, view: X.monthView(may, "2027-05", X.oneOffAverage(may, may.today)), budgets: s.budgets, categories: s.categories });
  assert.deepEqual(mayAlerts.filter((a) => a.type === "renewal").map((a) => [a.expenseId, a.date]), [[6, "2027-05-30"]]);

  // Budget near/over: a tiny overall budget is over; amount up 10%+: rent's January raise is 5%, not flagged; a 20% jump is.
  const tight = [{ categoryId: null, fromMonth: "2025-12", thisMonthOnly: false, amount: 100000 }];
  assert.ok(X.alerts(b, { settings: null, view, budgets: tight, categories: s.categories }).some((a) => a.type === "budgetOver" && a.categoryId === null));
  const jan = book({ today: "2027-01-05" });
  assert.equal(X.alerts(jan, { settings: null, view: null, budgets: [], categories: s.categories }).some((a) => a.type === "amountUp" && a.expenseId === 3), false);
  const raised = S.build().expenses;
  raised[2].versions[1].amount = 540000;
  const jan2 = X.buildBook({ expenses: raised, recordsStart: "2025-12", today: "2027-01-05", horizonMonth: "2027-12" });
  const up = X.alerts(jan2, { settings: null, view: null, budgets: [], categories: s.categories }).find((a) => a.type === "amountUp" && a.expenseId === 3);
  assert.deepEqual([up.from, up.to, up.date], [450000, 540000, "2027-01-01"]);
  // Category up 25%+ against its 3-month average: December 2026 has the holiday bonuses in Bonuses (none before).
  const dec = book({ today: "2026-12-20" });
  const decView = X.monthView(dec, "2026-12", X.oneOffAverage(dec, dec.today));
  const decAlerts = X.alerts(dec, { settings: null, view: decView, budgets: [], categories: s.categories });
  assert.equal(decAlerts.some((a) => a.type === "categoryUp" && a.categoryId === 2), false, "no average to compare with");
  const nov = book({ today: "2026-11-26" });
  const novAlerts = X.alerts(nov, { settings: null, view: X.monthView(nov, "2026-11", X.oneOffAverage(nov, nov.today)), budgets: [], categories: s.categories });
  const snacks = novAlerts.find((a) => a.type === "categoryUp" && a.categoryId === 6);
  assert.deepEqual([snacks.average, snacks.months], [roundDiv(38850, 3), 3], "Thanksgiving lunch: snacks above their Aug-Oct average");
  // Keys and fingerprints are stable for the same numbers.
  const again = X.alerts(b, { settings: null, view, budgets: s.budgets, categories: s.categories });
  assert.deepEqual(again.map((a) => [a.key, a.fingerprint]), list.map((a) => [a.key, a.fingerprint]));
});
