"use strict";
// Turns one expense (its dated versions and its per-date entries) into dated occurrences. Nothing is stored:
// occurrences are worked out on every request from the same inputs, so they can't drift from the expense.
//
// An expense:
//   { id, kind: "one_time" | "recurring" | "allocated", name, excludeFromTypical, deletedAt,
//     versions: [{ id, effectiveFrom, active, categoryId, amount (cents), date, frequency, firstDate,
//                  isVariable, estimateMethod, allocationMonths, allocationStartMonth }],  // sorted, effectiveFrom unique
//     entries:  [{ scheduledDate, amount (cents|null), movedToDate (date|null), skipped (bool), note }] }
//
// Rules (docs/opex/RULES.md):
// - A repeating expense's version applies from its effectiveFrom until the next version starts. A version with
//   active = false is a stop: no payments while it applies (ended, or a gap before a restart).
// - An entry belongs to one scheduled date: an entered amount, a moved date, a skip, a note.
// - A moved payment keeps the amount, category and estimate rules of its scheduled date; it counts on its new date.
// - Status, by the occurrence's own date against today: upcoming (after today), estimated (date reached, the amount
//   varies and none was entered), recorded (everything else). Skipped occurrences count nothing.
// - An estimate for date D uses only confirmed amounts dated before D, so a later entry never changes an earlier
//   estimate, and skipped payments never feed one.
// - Nothing before the records start month exists for any purpose.

const D = require("./dates");
const { splitCents, roundDiv } = require("./money");

const FREQUENCIES = {
  weekly: { days: 7, perYear: 52 },
  biweekly: { days: 14, perYear: 26 },
  monthly: { months: 1, perYear: 12 },
  quarterly: { months: 3, perYear: 4 },
  yearly: { months: 12, perYear: 1 },
};
const ESTIMATE_METHODS = ["average3", "latest", "manual"];
const KINDS = ["one_time", "recurring", "allocated"];

/**
 * Scheduled dates of one rhythm inside [from, to]. The anchor is any payment date of the rhythm: dates run both ways
 * from it, so a yearly renewal entered with its next date (Mar 15, 2027) and "running since" 2025 is in effect now.
 * Monthly rhythms keep the anchor's day where the month has it (Jan 31 -> Feb 28 -> Mar 31).
 */
const scheduleDates = (anchor, frequency, from, to) => {
  const f = FREQUENCIES[frequency];
  if (!f) throw new Error(`unknown frequency ${frequency}`);
  const out = [];
  if (from > to) return out;
  if (f.days) {
    for (let k = Math.ceil(D.daysBetween(anchor, from) / f.days); ; k += 1) {
      const d = D.addDays(anchor, k * f.days);
      if (d > to) break;
      out.push(d);
    }
    return out;
  }
  for (let k = Math.floor(D.monthsBetween(D.monthOf(anchor), D.monthOf(from)) / f.months) - 1; ; k += 1) {
    const d = D.shiftMonthsClamped(anchor, k * f.months);
    if (d > to) break;
    if (d >= from) out.push(d);
  }
  return out;
};

/** The version in effect on a date (the latest one starting on or before it), or null before the first. */
const versionAt = (expense, date) => {
  let found = null;
  for (const v of expense.versions) {
    if (v.effectiveFrom <= date) found = v;
    else break;
  }
  return found;
};

/** Whether a repeating expense has a payment scheduled on this exact date. */
const isScheduled = (expense, date) => {
  const v = versionAt(expense, date);
  return !!v && !!v.active && scheduleDates(v.firstDate, v.frequency, date, date).length === 1;
};

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byDate = (a, b) => cmp(a.date, b.date) || cmp(a.scheduledDate, b.scheduledDate) || (a.expenseId || 0) - (b.expenseId || 0);

/** The estimate for a payment on `date`, from the confirmed amounts dated before it (`known`, oldest first). */
const estimateAt = (version, known, date) => {
  const before = [];
  for (const k of known) {
    if (k.date < date) before.push(k);
    else break;
  }
  const method = version.estimateMethod || "average3";
  if (!before.length) return { amount: version.amount, method: "starting", basis: [] };
  if (method === "manual") return { amount: version.amount, method, basis: [] };
  if (method === "latest") {
    const last = before[before.length - 1];
    return { amount: last.amount, method, basis: [last.date] };
  }
  const last3 = before.slice(-3);
  return { amount: roundDiv(last3.reduce((s, k) => s + k.amount, 0), last3.length), method, basis: last3.map((k) => k.date) };
};

const statusFor = (date, today, estimated) => (date > today ? "upcoming" : estimated ? "estimated" : "recorded");

const recurringOccurrences = (expense, { until, today, recordsStartDate }) => {
  const entries = new Map((expense.entries || []).map((e) => [e.scheduledDate, e]));
  // Dates are worked out from the records start to `until`, and beyond either end only for payments an entry moves
  // into that range.
  let low = recordsStartDate;
  let high = until;
  for (const e of entries.values()) {
    if (!e.movedToDate || e.movedToDate < recordsStartDate || e.movedToDate > until) continue;
    if (e.scheduledDate < low) low = e.scheduledDate;
    if (e.scheduledDate > high) high = e.scheduledDate;
  }

  const scheduled = [];
  expense.versions.forEach((v, i) => {
    if (!v.active) return;
    const next = expense.versions[i + 1];
    const from = D.maxDate(v.effectiveFrom, low);
    const to = next ? D.minDate(D.addDays(next.effectiveFrom, -1), high) : high;
    scheduleDates(v.firstDate, v.frequency, from, to).forEach((s) => scheduled.push({ scheduledDate: s, v }));
  });

  const occ = scheduled
    .map(({ scheduledDate, v }) => {
      const entry = entries.get(scheduledDate) || null;
      const date = (entry && entry.movedToDate) || scheduledDate;
      const entered = !!entry && entry.amount !== null && entry.amount !== undefined;
      return {
        expenseId: expense.id,
        kind: "recurring",
        name: expense.name,
        scheduledDate,
        date,
        month: D.monthOf(date),
        categoryId: v.categoryId,
        versionId: v.id,
        frequency: v.frequency,
        isVariable: !!v.isVariable,
        entered,
        moved: date !== scheduledDate,
        skipped: !!(entry && entry.skipped),
        note: (entry && entry.note) || null,
        amount: entered ? entry.amount : v.isVariable ? null : v.amount,
        _v: v,
      };
    })
    .filter((o) => o.date >= recordsStartDate && o.date <= until)
    .sort(byDate);

  // Confirmed amounts (entered, or fixed by the schedule), oldest first, feed the estimates. Skips confirm nothing.
  const known = occ.filter((o) => !o.skipped && o.amount !== null).map((o) => ({ date: o.date, amount: o.amount }));
  occ.forEach((o) => {
    const needsEstimate = o.amount === null;
    if (needsEstimate) {
      const est = estimateAt(o._v, known, o.date);
      o.amount = est.amount;
      o.estimate = { method: est.method, basis: est.basis };
    } else {
      o.estimate = null;
    }
    o.estimated = needsEstimate && !o.skipped;
    o.status = o.skipped ? "skipped" : statusFor(o.date, today, needsEstimate);
    delete o._v;
  });
  return { occurrences: occ, known };
};

const oneTimeOccurrences = (expense, { until, today, recordsStartDate }) => {
  const v = expense.versions[expense.versions.length - 1];
  if (!v || !v.date || v.date < recordsStartDate || v.date > until) return { occurrences: [], known: [] };
  return {
    occurrences: [
      {
        expenseId: expense.id,
        kind: "one_time",
        name: expense.name,
        scheduledDate: v.date,
        date: v.date,
        month: D.monthOf(v.date),
        categoryId: v.categoryId,
        versionId: v.id,
        isVariable: false,
        entered: true,
        moved: false,
        skipped: false,
        note: null,
        amount: v.amount,
        estimate: null,
        estimated: false,
        excludeFromTypical: !!expense.excludeFromTypical,
        status: statusFor(v.date, today, false),
      },
    ],
    known: [],
  };
};

/**
 * Monthly parts of a spread purchase. The first version spreads its total over its months from the start month. A
 * later version (from the 1st of a month) re-spreads what is left of its total over the months left, so earlier parts
 * never change. Exact cents: the parts always add up to the total; extra cents go to the earliest months. Each part
 * counts on the 1st of its month, except that the first month's part is never dated before the purchase.
 */
const allocationParts = (expense) => {
  const vs = expense.versions;
  if (!vs.length) return [];
  const startMonth = vs[0].allocationStartMonth;
  const purchaseDate = vs[0].date;
  const parts = [];
  let done = 0;
  vs.forEach((v, i) => {
    const fromMonth = i === 0 ? startMonth : D.monthOf(v.effectiveFrom);
    const endMonth = D.addMonths(startMonth, v.allocationMonths - 1);
    const nextFrom = vs[i + 1] ? D.monthOf(vs[i + 1].effectiveFrom) : null;
    const lastHere = nextFrom ? D.minDate(D.addMonths(nextFrom, -1), endMonth) : endMonth;
    const monthsLeft = D.monthsBetween(fromMonth, endMonth) + 1;
    if (monthsLeft <= 0 || D.monthsBetween(fromMonth, lastHere) < 0) return;
    const split = splitCents(v.amount - done, new Array(monthsLeft).fill(1));
    D.monthRange(fromMonth, lastHere).forEach((month, j) => {
      parts.push({ month, amount: split[j], v, index: D.monthsBetween(startMonth, month) + 1, of: v.allocationMonths });
      done += split[j];
    });
  });
  return parts.map((p) => ({ ...p, date: purchaseDate && D.monthOf(purchaseDate) === p.month ? purchaseDate : D.firstDay(p.month) }));
};

const allocatedOccurrences = (expense, { until, today, recordsStartDate }) => ({
  occurrences: allocationParts(expense)
    .filter((p) => p.date >= recordsStartDate && p.date <= until)
    .map((p) => ({
      expenseId: expense.id,
      kind: "allocated",
      name: expense.name,
      scheduledDate: p.date,
      date: p.date,
      month: p.month,
      categoryId: p.v.categoryId,
      versionId: p.v.id,
      isVariable: false,
      entered: true,
      moved: false,
      skipped: false,
      note: null,
      amount: p.amount,
      estimate: null,
      estimated: false,
      part: { index: p.index, of: p.of },
      status: statusFor(p.date, today, false),
    })),
  known: [],
});

/** Every occurrence of one expense from the records start to `until`. Deleted expenses have none. */
const occurrencesOf = (expense, { until, today, recordsStart }) => {
  if (expense.deletedAt) return { occurrences: [], known: [] };
  const opts = { until, today, recordsStartDate: D.firstDay(recordsStart) };
  if (expense.kind === "recurring") return recurringOccurrences(expense, opts);
  if (expense.kind === "one_time") return oneTimeOccurrences(expense, opts);
  if (expense.kind === "allocated") return allocatedOccurrences(expense, opts);
  throw new Error(`unknown kind ${expense.kind}`);
};

/** The last day a repeating expense runs, if it stops after `date` (the day before its next stop). */
const nextEnd = (expense, date) => {
  const stop = expense.versions.find((v) => v.effectiveFrom > date && !v.active);
  return stop ? D.addDays(stop.effectiveFrom, -1) : null;
};

/** The last day it ran, when a repeating expense is stopped on `date`; null while it runs. */
const endedOn = (expense, date) => {
  const v = versionAt(expense, date);
  return v && !v.active ? D.addDays(v.effectiveFrom, -1) : null;
};

/** Where a spread purchase stands on `today`: original amount, monthly part, start/end, done/left, still to spread. */
const allocationSummary = (expense, today) => {
  const parts = allocationParts(expense);
  if (!parts.length) return null;
  const last = expense.versions[expense.versions.length - 1];
  const doneParts = parts.filter((p) => p.date <= today);
  const allocated = doneParts.reduce((s, p) => s + p.amount, 0);
  const current = parts.find((p) => p.month === D.monthOf(today)) || parts.find((p) => p.date > today) || parts[parts.length - 1];
  return {
    total: last.amount,
    purchaseDate: expense.versions[0].date,
    startMonth: parts[0].month,
    endMonth: parts[parts.length - 1].month,
    months: last.allocationMonths,
    monthly: current.amount,
    monthsDone: doneParts.length,
    monthsLeft: parts.length - doneParts.length,
    allocated,
    remaining: last.amount - allocated,
    finished: doneParts.length === parts.length,
  };
};

module.exports = {
  FREQUENCIES,
  ESTIMATE_METHODS,
  KINDS,
  scheduleDates,
  versionAt,
  isScheduled,
  estimateAt,
  occurrencesOf,
  allocationParts,
  allocationSummary,
  nextEnd,
  endedOn,
  byDate,
};
