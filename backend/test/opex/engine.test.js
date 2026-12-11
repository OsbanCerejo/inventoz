"use strict";
// Calculation engine of Operating Expenses: calendar, money, schedules, estimates, spread purchases, statuses and the
// records start. Pure functions, no database.

const test = require("node:test");
const assert = require("node:assert/strict");

const D = require("../../modules/opex/engine/dates");
const M = require("../../modules/opex/engine/money");
const O = require("../../modules/opex/engine/occurrences");

const v = (fields) => ({ id: null, active: true, categoryId: 1, amount: null, date: null, frequency: null, firstDate: null, isVariable: false, estimateMethod: null, allocationMonths: null, allocationStartMonth: null, ...fields });
const recurring = (versions, entries = [], extra = {}) => ({ id: 1, kind: "recurring", name: "X", deletedAt: null, versions, entries, ...extra });
const occ = (e, { until = "2027-12-31", today = "2027-06-15", recordsStart = "2025-01" } = {}) => O.occurrencesOf(e, { until, today, recordsStart }).occurrences;
const entry = (scheduledDate, fields) => ({ scheduledDate, amount: null, movedToDate: null, skipped: false, note: null, ...fields });

test("calendar: month-end clamping keeps the anchor day; leap years; ranges; Eastern today", () => {
  assert.equal(D.shiftMonthsClamped("2027-01-31", 1), "2027-02-28");
  assert.equal(D.shiftMonthsClamped("2028-01-31", 1), "2028-02-29");
  assert.equal(D.shiftMonthsClamped("2027-01-31", 2), "2027-03-31", "a short month never drags later dates back");
  assert.equal(D.shiftMonthsClamped("2028-02-29", 12), "2029-02-28");
  assert.equal(D.shiftMonthsClamped("2028-02-29", 48), "2032-02-29");
  assert.equal(D.shiftMonthsClamped("2027-01-31", -2), "2026-11-30");
  assert.deepEqual(D.monthRange("2026-11", "2027-02"), ["2026-11", "2026-12", "2027-01", "2027-02"]);
  assert.deepEqual(D.monthRange("2027-02", "2027-01"), []);
  assert.equal(D.daysInMonthKey("2028-02"), 29);
  assert.equal(D.daysInMonthKey("2100-02"), 28, "2100 is not a leap year");
  assert.equal(D.isDate("2027-02-29"), false);
  assert.equal(D.isDate("2028-02-29"), true);
  assert.equal(D.isMonth("2027-13"), false);
  // 03:00 UTC on Dec 11 is still Dec 10 in New York; 05:00 UTC is Dec 11.
  assert.equal(D.todayIn(D.BUSINESS_TIME_ZONE, new Date("2026-12-11T03:00:00Z")), "2026-12-10");
  assert.equal(D.todayIn(D.BUSINESS_TIME_ZONE, new Date("2026-12-11T05:00:00Z")), "2026-12-11");
  // Daylight saving: 2027-03-14 02:00 local does not exist; dates are days, so nothing moves.
  assert.equal(D.addDays("2027-03-13", 1), "2027-03-14");
  assert.equal(D.addDays("2027-11-06", 1), "2027-11-07");
});

test("money: text parsing without floating point, rounding half away from zero, exact splits", () => {
  assert.equal(M.toCents("1,234.5"), 123450);
  assert.equal(M.toCents("-0.10"), -10);
  assert.equal(M.toCents(0.1 + 0.2 - 0.3 + 19.99), 1999);
  assert.throws(() => M.toCents("1.005"), /more than 2 decimals|amount like/);
  assert.throws(() => M.toCents("abc"));
  assert.equal(M.roundDiv(5, 2), 3);
  assert.equal(M.roundDiv(-5, 2), -3);
  assert.equal(M.roundDiv(4, 3), 1);
  assert.deepEqual(M.splitCents(100000, [1, 1, 1]), [33334, 33333, 33333]);
  assert.deepEqual(M.splitCents(1200000, new Array(12).fill(1)), new Array(12).fill(100000));
  const sevenths = M.splitCents(100000, new Array(7).fill(1));
  assert.deepEqual(sevenths, [14286, 14286, 14286, 14286, 14286, 14285, 14285]);
  assert.equal(sevenths.reduce((a, b) => a + b, 0), 100000);
  assert.equal(M.toDecimal(-1999), "-19.99");
});

test("schedules: weekly, biweekly with three-payday months, monthly on the 31st, quarterly, yearly from Feb 29", () => {
  const biweekly = O.scheduleDates("2026-01-02", "biweekly", "2026-01-01", "2026-12-31");
  assert.equal(biweekly.length, 26);
  const perMonth = {};
  biweekly.forEach((d) => (perMonth[D.monthOf(d)] = (perMonth[D.monthOf(d)] || 0) + 1));
  assert.deepEqual(Object.keys(perMonth).filter((m) => perMonth[m] === 3), ["2026-01", "2026-07"]);
  assert.equal(O.scheduleDates("2026-01-02", "weekly", "2026-01-01", "2026-12-31").length, 52);
  assert.deepEqual(O.scheduleDates("2027-01-31", "monthly", "2027-01-01", "2027-05-31"), ["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
  assert.deepEqual(O.scheduleDates("2027-12-31", "monthly", "2028-02-01", "2028-02-29"), ["2028-02-29"]);
  assert.deepEqual(O.scheduleDates("2025-11-30", "quarterly", "2025-12-01", "2026-12-31"), ["2026-02-28", "2026-05-30", "2026-08-30", "2026-11-30"]);
  assert.deepEqual(O.scheduleDates("2028-02-29", "yearly", "2028-01-01", "2032-12-31"), ["2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
  // The anchor is any payment date: the rhythm runs backwards from it too.
  assert.deepEqual(O.scheduleDates("2027-03-15", "yearly", "2026-01-01", "2027-12-31"), ["2026-03-15", "2027-03-15"]);
  assert.deepEqual(O.scheduleDates("2026-01-16", "weekly", "2026-01-01", "2026-01-20"), ["2026-01-02", "2026-01-09", "2026-01-16"]);
});

test("statuses: upcoming after today; recorded or estimated on and before today; skipped counts nothing", () => {
  const e = recurring([v({ effectiveFrom: "2027-06-01", amount: 10000, frequency: "weekly", firstDate: "2027-06-01", isVariable: true, estimateMethod: "average3" })], [
    entry("2027-06-01", { amount: 11000 }),
    entry("2027-06-08", { skipped: true }),
  ]);
  const list = occ(e, { until: "2027-06-30", today: "2027-06-15" });
  assert.deepEqual(
    list.map((o) => [o.date, o.status, o.amount]),
    [
      ["2027-06-01", "recorded", 11000],
      ["2027-06-08", "skipped", 11000],
      ["2027-06-15", "estimated", 11000],
      ["2027-06-22", "upcoming", 11000],
      ["2027-06-29", "upcoming", 11000],
    ]
  );
  assert.equal(list[2].estimated, true);
  assert.equal(list[3].estimated, true, "an upcoming variable payment is an estimate too");
  const fixed = occ(recurring([v({ effectiveFrom: "2027-06-01", amount: 5000, frequency: "monthly", firstDate: "2027-06-15" })]), { until: "2027-07-31", today: "2027-06-15" });
  assert.deepEqual(fixed.map((o) => o.status), ["recorded", "upcoming"]);
});

test("estimates: average of last 3, most recent, manual, starting amount; only earlier amounts count", () => {
  const base = { effectiveFrom: "2026-01-01", amount: 50000, frequency: "monthly", firstDate: "2026-01-10", isVariable: true };
  const entries = [entry("2026-01-10", { amount: 40000 }), entry("2026-02-10", { amount: 50000 }), entry("2026-03-10", { amount: 60001 }), entry("2026-04-10", { amount: 90000 })];
  const at = (method, date) => occ(recurring([v({ ...base, estimateMethod: method })], entries), { until: "2026-12-31", today: "2026-12-31" }).find((o) => o.date === date);
  assert.equal(at("average3", "2026-05-10").amount, Math.round((50000 + 60001 + 90000) / 3), "average of the 3 latest before May 10");
  assert.equal(at("average3", "2026-05-10").estimate.basis.join(","), "2026-02-10,2026-03-10,2026-04-10");
  assert.equal(at("latest", "2026-05-10").amount, 90000);
  assert.equal(at("manual", "2026-05-10").amount, 50000);
  // An estimate later in the year uses only amounts before its date, never a later one.
  const withFuture = [...entries, entry("2026-09-10", { amount: 999900 })];
  const list = occ(recurring([v({ ...base, estimateMethod: "average3" })], withFuture), { until: "2026-12-31", today: "2026-12-31" });
  assert.equal(list.find((o) => o.date === "2026-06-10").amount, list.find((o) => o.date === "2026-05-10").amount);
  assert.equal(list.find((o) => o.date === "2026-08-10").amount, list.find((o) => o.date === "2026-05-10").amount, "the Sep amount doesn't reach Aug");
  // Estimates are never inputs to other estimates: Oct averages the confirmed Mar, Apr and Sep amounts.
  assert.equal(list.find((o) => o.date === "2026-10-10").amount, M.roundDiv(60001 + 90000 + 999900, 3));
  // With no earlier amount, the starting estimate.
  const first = occ(recurring([v({ ...base, estimateMethod: "average3" })], []), { until: "2026-01-31", today: "2026-12-31" })[0];
  assert.deepEqual([first.amount, first.estimate.method], [50000, "starting"]);
});

test("estimates: skipped payments never feed an estimate; a late older entry updates later unresolved estimates only", () => {
  const base = v({ effectiveFrom: "2026-01-01", amount: 50000, frequency: "monthly", firstDate: "2026-01-10", isVariable: true, estimateMethod: "latest" });
  const skippedWithAmount = recurring([base], [entry("2026-01-10", { amount: 40000 }), entry("2026-02-10", { amount: 77700, skipped: true })]);
  const list = occ(skippedWithAmount, { until: "2026-03-31", today: "2026-03-31" });
  assert.equal(list.find((o) => o.date === "2026-03-10").amount, 40000, "the skipped Feb amount is ignored");
  assert.equal(list.find((o) => o.date === "2026-02-10").status, "skipped");

  // Jan and Feb were waiting; Mar was entered. Entering Jan late changes Feb's estimate (still unresolved) and nothing confirmed.
  const before = recurring([base], [entry("2026-03-10", { amount: 61000 })]);
  const after = recurring([base], [entry("2026-01-10", { amount: 45000 }), entry("2026-03-10", { amount: 61000 })]);
  const b = occ(before, { until: "2026-04-30", today: "2026-04-30" });
  const a = occ(after, { until: "2026-04-30", today: "2026-04-30" });
  const pick = (list, d) => list.find((o) => o.date === d);
  assert.equal(pick(b, "2026-02-10").amount, 50000);
  assert.equal(pick(a, "2026-02-10").amount, 45000);
  assert.equal(pick(a, "2026-02-10").status, "estimated");
  assert.equal(pick(a, "2026-03-10").amount, 61000, "a confirmed amount never changes");
  assert.equal(pick(a, "2026-04-10").amount, 61000);
});

test("records start: nothing before it exists; moving it changes only what is shown", () => {
  const e = recurring([v({ effectiveFrom: "2020-01-01", amount: 1000, frequency: "monthly", firstDate: "2020-01-05", isVariable: true, estimateMethod: "average3" })]);
  const fromDec = occ(e, { recordsStart: "2026-12", until: "2027-01-31", today: "2027-01-31" });
  assert.deepEqual(fromDec.map((o) => o.date), ["2026-12-05", "2027-01-05"]);
  const fromJan = occ(e, { recordsStart: "2027-01", until: "2027-01-31", today: "2027-01-31" });
  assert.deepEqual(fromJan.map((o) => o.date), ["2027-01-05"]);
  assert.equal(fromJan[0].estimate.method, "starting", "amounts before the records start feed nothing");
  // A one-time expense before the records start does not exist.
  const one = { id: 2, kind: "one_time", name: "Old", deletedAt: null, versions: [v({ effectiveFrom: "2026-11-30", amount: 500, date: "2026-11-30" })] };
  assert.equal(O.occurrencesOf(one, { until: "2027-12-31", today: "2027-01-31", recordsStart: "2026-12" }).occurrences.length, 0);
  assert.equal(O.occurrencesOf(one, { until: "2027-12-31", today: "2027-01-31", recordsStart: "2026-11" }).occurrences.length, 1);
  // A payment from before the start moved into it is shown; one moved out of it is not.
  const moved = recurring(e.versions, [entry("2026-11-05", { movedToDate: "2026-12-01", amount: 900 }), entry("2027-01-05", { movedToDate: "2026-11-28", amount: 800 })]);
  assert.deepEqual(occ(moved, { recordsStart: "2026-12", until: "2027-01-31", today: "2027-01-31" }).map((o) => [o.scheduledDate, o.date]), [
    ["2026-11-05", "2026-12-01"],
    ["2026-12-05", "2026-12-05"],
  ]);
});

test("versions: amount from a date; a stop ends it; a restart starts a new rhythm; deleted expenses have no occurrences", () => {
  const e = recurring([
    v({ effectiveFrom: "2026-01-01", amount: 1000, frequency: "monthly", firstDate: "2026-01-15" }),
    v({ effectiveFrom: "2026-03-01", amount: 1200, frequency: "monthly", firstDate: "2026-01-15" }),
    v({ effectiveFrom: "2026-05-01", active: false }),
    v({ effectiveFrom: "2026-08-10", amount: 1300, frequency: "biweekly", firstDate: "2026-08-14" }),
  ]);
  assert.deepEqual(
    occ(e, { until: "2026-09-30" }).map((o) => [o.date, o.amount]),
    [
      ["2026-01-15", 1000],
      ["2026-02-15", 1000],
      ["2026-03-15", 1200],
      ["2026-04-15", 1200],
      ["2026-08-14", 1300],
      ["2026-08-28", 1300],
      ["2026-09-11", 1300],
      ["2026-09-25", 1300],
    ]
  );
  assert.equal(O.nextEnd(e, "2026-04-01"), "2026-04-30");
  assert.equal(O.endedOn(e, "2026-06-01"), "2026-04-30");
  assert.equal(O.endedOn(e, "2026-09-01"), null);
  assert.equal(occ({ ...e, deletedAt: "2026-10-01" }).length, 0);
});

test("payments moved between months, and onto a date that already has a payment: nothing lost or counted twice", () => {
  const versions = [v({ effectiveFrom: "2026-01-01", amount: 1000, frequency: "weekly", firstDate: "2026-01-02" })];
  const plain = occ(recurring(versions), { until: "2026-02-28", today: "2026-02-28" });
  const moved = occ(
    recurring(versions, [
      entry("2026-01-30", { movedToDate: "2026-02-02" }), // into the next month
      entry("2026-02-13", { movedToDate: "2026-02-20" }), // onto the date of another payment
    ]),
    { until: "2026-02-28", today: "2026-02-28" }
  );
  assert.equal(moved.length, plain.length);
  const sum = (list, m) => list.filter((o) => o.month === m && o.status !== "skipped").reduce((s, o) => s + o.amount, 0);
  assert.equal(sum(plain, "2026-01"), 5000);
  assert.equal(sum(moved, "2026-01"), 4000);
  assert.equal(sum(plain, "2026-02"), 4000);
  assert.equal(sum(moved, "2026-02"), 5000);
  assert.deepEqual(moved.filter((o) => o.date === "2026-02-20").map((o) => o.scheduledDate), ["2026-02-13", "2026-02-20"]);
  // A payment due after the horizon but moved into it is counted.
  const early = occ(recurring(versions, [entry("2026-03-06", { movedToDate: "2026-02-27" })]), { until: "2026-02-28", today: "2026-02-28" });
  assert.equal(early.filter((o) => o.date === "2026-02-27").length, 2);
});

test("spread purchases: exact parts, first part on the purchase date, later start month, re-spread keeps earlier parts", () => {
  const forklift = { id: 8, kind: "allocated", name: "Forklift", deletedAt: null, versions: [v({ effectiveFrom: "2026-03-10", amount: 1200000, date: "2026-03-10", allocationMonths: 36, allocationStartMonth: "2026-03" })] };
  const parts = O.allocationParts(forklift);
  assert.equal(parts.length, 36);
  assert.equal(parts.reduce((s, p) => s + p.amount, 0), 1200000);
  assert.equal(parts[0].date, "2026-03-10");
  assert.equal(parts[1].date, "2026-04-01");
  assert.deepEqual([parts[0].amount, parts[11].amount, parts[12].amount], [33334, 33334, 33333]);
  assert.equal(parts[35].month, "2029-02");

  const computers = { id: 9, kind: "allocated", name: "PCs", deletedAt: null, versions: [v({ effectiveFrom: "2026-09-15", amount: 100000, date: "2026-09-15", allocationMonths: 7, allocationStartMonth: "2026-10" })] };
  const cp = O.allocationParts(computers);
  assert.deepEqual(cp.map((p) => [p.month, p.date, p.amount]), [
    ["2026-10", "2026-10-01", 14286],
    ["2026-11", "2026-11-01", 14286],
    ["2026-12", "2026-12-01", 14286],
    ["2027-01", "2027-01-01", 14286],
    ["2027-02", "2027-02-01", 14286],
    ["2027-03", "2027-03-01", 14285],
    ["2027-04", "2027-04-01", 14285],
  ]);
  const s = O.allocationSummary(computers, "2026-12-15");
  assert.deepEqual([s.monthsDone, s.monthsLeft, s.allocated, s.remaining, s.monthly, s.startMonth, s.endMonth], [3, 4, 42858, 57142, 14286, "2026-10", "2027-04"]);

  // From 2027-01: 10 months instead of 7 and a new category. Oct-Dec stay as they were.
  const respread = { ...computers, versions: [...computers.versions, v({ ...computers.versions[0], effectiveFrom: "2027-01-01", allocationMonths: 10, categoryId: 2 })] };
  const rp = O.allocationParts(respread);
  assert.deepEqual(rp.slice(0, 3).map((p) => p.amount), [14286, 14286, 14286]);
  assert.equal(rp.length, 10);
  assert.equal(rp.reduce((x, p) => x + p.amount, 0), 100000);
  assert.deepEqual([rp[2].v.categoryId, rp[3].v.categoryId], [1, 2]);
  assert.deepEqual(rp.slice(3).map((p) => p.amount), M.splitCents(100000 - 42858, new Array(7).fill(1)));
});
