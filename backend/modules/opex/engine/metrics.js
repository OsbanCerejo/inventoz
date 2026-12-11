"use strict";
// Every figure the module shows, worked out from the occurrences of all expenses. Pure functions: the same expenses,
// budgets, records start and "today" always give the same numbers. All amounts are integer cents.
// Definitions: docs/opex/RULES.md ("Figures").

const D = require("./dates");
const { roundDiv } = require("./money");
const O = require("./occurrences");

const monthlyEquivalent = (amount, frequency) => roundDiv(amount * O.FREQUENCIES[frequency].perYear, 12);

const phaseOf = (month, today) => {
  const cur = D.monthOf(today);
  return month < cur ? "past" : month === cur ? "current" : "future";
};
/** The date a month's figures are "as of": its last day once ended, otherwise today. */
const asOfFor = (month, today) => (phaseOf(month, today) === "past" ? D.lastDay(month) : today);

/** What kind of cost an occurrence is: fixed repeating, variable repeating, spread purchase or one-off. */
const natureOf = (o) => (o.kind === "one_time" ? "oneTime" : o.kind === "allocated" ? "allocated" : o.isVariable ? "variable" : "fixed");
const NATURES = ["fixed", "variable", "allocated", "oneTime"];

/**
 * Works out every occurrence of every expense from the records start to the end of `horizonMonth`, once per request.
 * expenses: engine-shaped (see occurrences.js); recordsStart "YYYY-MM"; today "YYYY-MM-DD".
 */
const buildBook = ({ expenses, recordsStart, today, horizonMonth }) => {
  const until = D.lastDay(horizonMonth);
  const per = new Map();
  const occurrences = [];
  for (const expense of expenses) {
    const r = O.occurrencesOf(expense, { until, today, recordsStart });
    per.set(expense.id, { expense, occurrences: r.occurrences, known: r.known });
    occurrences.push(...r.occurrences);
  }
  occurrences.sort(O.byDate);
  const byMonth = new Map();
  for (const o of occurrences) {
    if (!byMonth.has(o.month)) byMonth.set(o.month, []);
    byMonth.get(o.month).push(o);
  }
  return { expenses, per, occurrences, byMonth, recordsStart, today, until, currentMonth: D.monthOf(today) };
};

const inMonth = (book, month) => book.byMonth.get(month) || [];

/** Recorded / estimated / upcoming sums of a set of occurrences. Skipped ones count nothing. */
const tally = (occs) => {
  const t = { recorded: 0, estimated: 0, upcoming: 0, upcomingEstimated: 0, count: 0, skipped: 0 };
  for (const o of occs) {
    if (o.status === "skipped") {
      t.skipped += 1;
      continue;
    }
    t.count += 1;
    t[o.status] += o.amount;
    if (o.status === "upcoming" && o.estimated) t.upcomingEstimated += o.amount;
  }
  t.toDate = t.recorded + t.estimated;
  t.scheduled = t.toDate + t.upcoming;
  return t;
};

const byNature = (occs) => {
  const lines = Object.fromEntries(NATURES.map((n) => [n, { amount: 0, estimated: 0, count: 0 }]));
  for (const o of occs) {
    if (o.status === "skipped") continue;
    const l = lines[natureOf(o)];
    l.amount += o.amount;
    l.count += 1;
    if (o.estimated) l.estimated += o.amount;
  }
  return lines;
};

const byCategory = (occs) => {
  const map = new Map();
  for (const o of occs) {
    if (o.status === "skipped") continue;
    if (!map.has(o.categoryId)) map.set(o.categoryId, []);
    map.get(o.categoryId).push(o);
  }
  return [...map.entries()].map(([categoryId, list]) => ({ categoryId, ...tally(list) }));
};

/**
 * The usual one-off line: one-time expenses and credits over the last 12 complete months (never before the records
 * start; months with none count as zero), divided by the number of months. Those marked "exclude from typical" are
 * left out (and shown separately). With no complete month yet there is no average: `available: false`.
 */
const oneOffAverage = (book, asOf) => {
  const asOfMonth = D.monthOf(asOf);
  const lastComplete = D.lastDay(asOfMonth) === asOf ? asOfMonth : D.addMonths(asOfMonth, -1);
  if (lastComplete < book.recordsStart) return { available: false, months: 0, average: null, total: 0, excluded: 0, from: null, to: null };
  const first = D.addMonths(lastComplete, -11) < book.recordsStart ? book.recordsStart : D.addMonths(lastComplete, -11);
  const months = D.monthsBetween(first, lastComplete) + 1;
  let total = 0;
  let excluded = 0;
  for (const m of D.monthRange(first, lastComplete)) {
    for (const o of inMonth(book, m)) {
      if (o.kind !== "one_time" || o.status === "skipped") continue;
      if (o.excludeFromTypical) excluded += o.amount;
      else total += o.amount;
    }
  }
  return { available: true, months, from: first, to: lastComplete, total, excluded, average: roundDiv(total, months) };
};

/**
 * Normal monthly cost as of a date: what a typical month costs with what is in effect then.
 * - fixed repeating: amount × payments per year ÷ 12, per expense;
 * - variable repeating: the current estimate × payments per year ÷ 12, per expense;
 * - spread purchases: their part for the as-of month;
 * - usual one-offs: the average above (its own line; absent while there is no complete month).
 * Each expense's line is rounded once; the total is the sum of the lines.
 */
const typicalMonth = (book, asOf) => {
  const asOfMonth = D.monthOf(asOf);
  const startDate = D.firstDay(book.recordsStart);
  const lines = { fixed: [], variable: [], allocated: [] };
  const twelveMonthsOn = D.addDays(D.shiftMonthsClamped(asOf, 12), -1);
  for (const { expense, known } of book.per.values()) {
    if (expense.deletedAt) continue;
    if (expense.kind === "recurring") {
      const v = O.versionAt(expense, asOf);
      if (!v || !v.active) continue;
      const endsOn = O.nextEnd(expense, asOf);
      const base = { expenseId: expense.id, name: expense.name, categoryId: v.categoryId, frequency: v.frequency, endsOn, endsWithin12Months: !!endsOn && endsOn <= twelveMonthsOn };
      if (!v.isVariable) {
        lines.fixed.push({ ...base, perPayment: v.amount, amount: monthlyEquivalent(v.amount, v.frequency) });
      } else {
        const est = O.estimateAt(v, known, D.addDays(asOf, 1));
        lines.variable.push({ ...base, perPayment: est.amount, estimate: { method: est.method, basis: est.basis }, amount: monthlyEquivalent(est.amount, v.frequency) });
      }
    } else if (expense.kind === "allocated") {
      const parts = O.allocationParts(expense);
      const p = parts.find((x) => x.month === asOfMonth);
      if (!p || p.date < startDate) continue;
      const endMonth = parts[parts.length - 1].month;
      lines.allocated.push({
        expenseId: expense.id,
        name: expense.name,
        categoryId: p.v.categoryId,
        amount: p.amount,
        part: { index: p.index, of: p.of },
        endMonth,
        endsWithin12Months: D.monthsBetween(asOfMonth, endMonth) < 12,
      });
    }
  }
  const sum = (l) => l.reduce((s, x) => s + x.amount, 0);
  const oneOffs = oneOffAverage(book, asOf);
  const totals = { fixed: sum(lines.fixed), variable: sum(lines.variable), allocated: sum(lines.allocated), oneOffs: oneOffs.available ? oneOffs.average : 0 };
  const total = totals.fixed + totals.variable + totals.allocated + totals.oneOffs;
  const endingWithin12Months = [...lines.fixed, ...lines.variable, ...lines.allocated].filter((l) => l.endsWithin12Months).reduce((s, l) => s + l.amount, 0);
  return {
    asOf,
    lines,
    totals,
    oneOffs,
    total,
    perDay: roundDiv(total * 12, 365),
    yearlyRate: total * 12,
    endingWithin12Months,
  };
};

/**
 * How much of the usual one-off spending is still to come in a month, without counting twice what is already entered:
 * the average × days left ÷ days in the month (all days for a future month, none for an ended one), less the
 * one-offs already entered for those remaining days, never below zero. Null while there is no average.
 */
const oneOffsStillExpected = (book, month, oneOffs) => {
  if (!oneOffs.available) return null;
  const days = D.daysInMonthKey(month);
  const phase = phaseOf(month, book.today);
  const daysLeft = phase === "past" ? 0 : phase === "current" ? days - D.dayOfMonth(book.today) : days;
  const share = roundDiv(oneOffs.average * daysLeft, days);
  const enteredAhead = inMonth(book, month)
    .filter((o) => o.kind === "one_time" && !o.excludeFromTypical && o.status === "upcoming")
    .reduce((s, o) => s + o.amount, 0);
  return { share, enteredAhead, amount: Math.max(0, share - enteredAhead), daysLeft };
};

/**
 * One month's figures: recorded, estimated and upcoming; scheduled (all three); the lines by kind of cost; the usual
 * one-offs still expected; expected month-end; per-day figures; categories.
 * - Past month: everything is recorded or estimated; expected = scheduled = the month total; per day = total ÷ days.
 * - Current month: "per day so far" = recorded+estimated to today ÷ days elapsed (today included);
 *   "projected per day" = expected month-end ÷ days in the month. Never one divided by the other's days.
 * - Future month: the forecast; projected per day = expected ÷ days.
 */
const monthView = (book, month, oneOffs) => {
  const occs = inMonth(book, month);
  const t = tally(occs);
  const phase = phaseOf(month, book.today);
  const days = D.daysInMonthKey(month);
  const still = oneOffsStillExpected(book, month, oneOffs);
  const expected = t.scheduled + (still ? still.amount : 0);
  let daily;
  if (phase === "past") daily = { month: roundDiv(t.scheduled, days) };
  else if (phase === "current") {
    const elapsed = D.dayOfMonth(book.today);
    daily = { soFar: roundDiv(t.toDate, elapsed), daysElapsed: elapsed, projected: roundDiv(expected, days) };
  } else daily = { projected: roundDiv(expected, days) };
  return {
    month,
    phase,
    days,
    asOf: asOfFor(month, book.today),
    ...t,
    lines: byNature(occs),
    usualOneOffs: still ? { available: true, average: oneOffs.average, months: oneOffs.months, ...still } : { available: false, months: oneOffs.months },
    expected,
    daily,
    categories: byCategory(occs),
  };
};

/** The budget row that applies to a category (null = overall) in a month: a this-month-only row, else the latest
 * "from this month on" row at or before it. Amount null = no budget. */
const budgetFor = (budgets, categoryId, month) => {
  const key = categoryId === null || categoryId === undefined ? null : categoryId;
  const rows = budgets.filter((b) => (b.categoryId ?? null) === key);
  const only = rows.find((b) => b.thisMonthOnly && b.fromMonth === month);
  if (only) return { amount: only.amount, row: only };
  let found = null;
  for (const b of rows) if (!b.thisMonthOnly && b.fromMonth <= month && (!found || b.fromMonth > found.fromMonth)) found = b;
  return found ? { amount: found.amount, row: found } : { amount: null, row: null };
};

const budgetLine = (budget, spent, upcoming, projected) => {
  if (budget === null || budget === undefined) return { budget: null, spent, upcoming, projected };
  return {
    budget,
    spent,
    remaining: budget - spent,
    upcoming,
    projected,
    overUnder: budget - projected,
    usedPct: budget > 0 ? Math.round((spent * 1000) / budget) / 10 : null,
    projectedPct: budget > 0 ? Math.round((projected * 1000) / budget) / 10 : null,
  };
};

/**
 * Budgets for a month. Overall: projected = expected month-end (usual one-offs still to come included, shown as their
 * own figure). Per category: projected = scheduled (the usual one-offs are not split by category).
 */
const budgetView = (view, budgets, categories) => {
  const overall = budgetFor(budgets, null, view.month).amount;
  const catTotals = new Map(view.categories.map((c) => [c.categoryId, c]));
  const ids = new Set([...categories.filter((c) => !c.archivedAt).map((c) => c.id), ...catTotals.keys()]);
  return {
    overall: { ...budgetLine(overall, view.toDate, view.upcoming, view.expected), scheduled: view.scheduled, usualOneOffs: view.usualOneOffs },
    categories: [...ids].map((id) => {
      const t = catTotals.get(id) || { toDate: 0, upcoming: 0, scheduled: 0 };
      return { categoryId: id, ...budgetLine(budgetFor(budgets, id, view.month).amount, t.toDate, t.upcoming, t.scheduled) };
    }),
  };
};

const monthTotal = (book, month) => tally(inMonth(book, month)).scheduled;

/** Compare panel for a range of months (and the selected month against earlier ones). */
const compare = (book, { from, to, month }) => {
  const months = D.monthRange(from < book.recordsStart ? book.recordsStart : from, to);
  const occs = months.flatMap((m) => inMonth(book, m)).filter((o) => o.status !== "skipped");
  const totals = months.map((m) => ({ month: m, ...tally(inMonth(book, m)) }));
  const sum = totals.reduce((s, t) => s + t.scheduled, 0);
  const n = byNature(occs);
  const cats = byCategory(occs).map((c) => ({ categoryId: c.categoryId, amount: c.scheduled, sharePct: sum !== 0 ? Math.round((c.scheduled * 1000) / sum) / 10 : null }));
  const perExpense = new Map();
  for (const o of occs) perExpense.set(o.expenseId, (perExpense.get(o.expenseId) || 0) + o.amount);
  const top = [...perExpense.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, 5)
    .map(([expenseId, amount]) => ({ expenseId, name: book.per.get(expenseId).expense.name, amount }));

  const m = month || book.currentMonth;
  const valid = (x) => x >= book.recordsStart;
  const last3 = [1, 2, 3].map((k) => D.addMonths(m, -k)).filter(valid);
  const ytdMonths = D.monthRange(`${m.slice(0, 4)}-01`, m).filter(valid);
  return {
    from: months[0] || from,
    to,
    months: totals,
    total: sum,
    averageMonth: months.length ? roundDiv(sum, months.length) : null,
    fixedVsVariable: { fixed: n.fixed.amount + n.allocated.amount, variable: n.variable.amount + n.oneTime.amount, lines: n },
    categories: cats.sort((a, b) => b.amount - a.amount),
    top,
    versus: {
      month: m,
      total: monthTotal(book, m),
      lastMonth: valid(D.addMonths(m, -1)) ? monthTotal(book, D.addMonths(m, -1)) : null,
      average3: last3.length ? roundDiv(last3.reduce((s, x) => s + monthTotal(book, x), 0), last3.length) : null,
      average3Months: last3.length,
      sameMonthLastYear: valid(D.addMonths(m, -12)) ? monthTotal(book, D.addMonths(m, -12)) : null,
    },
    yearToDate: {
      year: m.slice(0, 4),
      // Up to today: the current month counts its recorded and estimated part only.
      total: ytdMonths.reduce((s, x) => s + (phaseOf(x, book.today) === "past" ? monthTotal(book, x) : phaseOf(x, book.today) === "current" ? tally(inMonth(book, x)).toDate : 0), 0),
      months: ytdMonths.length,
    },
  };
};

/** The 12 months after the current one: what is scheduled (estimates included and shown), one-offs not included. */
const next12Months = (book) =>
  D.monthRange(D.addMonths(book.currentMonth, 1), D.addMonths(book.currentMonth, 12)).map((m) => {
    const t = tally(inMonth(book, m));
    return { month: m, scheduled: t.scheduled, estimated: t.upcomingEstimated };
  });

/** Chart bars: up to 12 months back (never before the records start) and 3 months ahead. */
const chart = (book) =>
  D.monthRange(D.addMonths(book.currentMonth, -11) < book.recordsStart ? book.recordsStart : D.addMonths(book.currentMonth, -11), D.addMonths(book.currentMonth, 3)).map((m) => {
    const t = tally(inMonth(book, m));
    return { month: m, phase: phaseOf(m, book.today), recorded: t.recorded, estimated: t.estimated, upcoming: t.upcoming, upcomingEstimated: t.upcomingEstimated, total: t.scheduled };
  });

/** Occurrences still to come within `days` days (today excluded). */
const comingUp = (book, days = 30) => {
  const end = D.addDays(book.today, days);
  return book.occurrences.filter((o) => o.status === "upcoming" && o.date <= end);
};

const DEFAULT_ALERTS = {
  waiting: { on: true },
  budget: { on: true, percent: 90 },
  dueSoon: { on: true, days: 7 },
  renewals: { on: true, days: 30 },
  amountUp: { on: true, percent: 10 },
  categoryUp: { on: true, percent: 25 },
  allocationEnding: { on: true },
};
const alertSettings = (saved) => {
  const out = {};
  for (const [k, v] of Object.entries(DEFAULT_ALERTS)) out[k] = { ...v, ...((saved && saved[k]) || {}) };
  return out;
};

/**
 * "Needs attention", worked out when the page opens. Each alert has a key (what it is about) and a fingerprint
 * (its month and numbers): a dismissal hides it until the fingerprint changes.
 */
const alerts = (book, { settings, view, budgets, categories, categoryName = (id) => String(id) }) => {
  const s = alertSettings(settings);
  const out = [];
  const m = book.currentMonth;
  if (s.waiting.on) {
    const waiting = book.occurrences.filter((o) => o.status === "estimated");
    if (waiting.length) {
      const amount = waiting.reduce((x, o) => x + o.amount, 0);
      out.push({ key: "waiting", type: "waiting", severity: "warning", count: waiting.length, amount, fingerprint: `${waiting.length}|${amount}|${waiting.map((o) => `${o.expenseId}:${o.scheduledDate}`).join(",")}` });
    }
  }
  if (s.budget.on && view) {
    const b = budgetView(view, budgets, categories);
    const check = (line, categoryId) => {
      if (line.budget === null || line.budget <= 0) return;
      const pct = (line.projected * 100) / line.budget;
      if (pct < s.budget.percent) return;
      out.push({
        key: `budget:${categoryId ?? "overall"}:${m}`,
        type: line.projected > line.budget ? "budgetOver" : "budgetNear",
        severity: line.projected > line.budget ? "critical" : "warning",
        categoryId: categoryId ?? null,
        budget: line.budget,
        projected: line.projected,
        fingerprint: `${m}|${line.budget}|${line.projected}`,
      });
    };
    check(b.overall, null);
    b.categories.forEach((c) => check(c, c.categoryId));
  }
  if (s.dueSoon.on) {
    const due = comingUp(book, s.dueSoon.days);
    if (due.length) {
      const amount = due.reduce((x, o) => x + o.amount, 0);
      out.push({ key: `dueSoon:${book.today}`, type: "dueSoon", severity: "info", count: due.length, amount, days: s.dueSoon.days, fingerprint: `${due.length}|${amount}` });
    }
  }
  if (s.renewals.on) {
    for (const o of comingUp(book, s.renewals.days)) {
      if (o.kind !== "recurring" || (o.frequency !== "yearly" && o.frequency !== "quarterly")) continue;
      out.push({ key: `renewal:${o.expenseId}:${o.scheduledDate}`, type: "renewal", severity: "info", expenseId: o.expenseId, name: o.name, date: o.date, amount: o.amount, frequency: o.frequency, fingerprint: `${o.date}|${o.amount}` });
    }
  }
  if (s.amountUp.on) {
    const recent = D.addDays(book.today, -31);
    const soon = D.addDays(book.today, 30);
    for (const { expense, occurrences } of book.per.values()) {
      if (expense.kind !== "recurring") continue;
      // The latest rise between two confirmed payments (entered, or fixed by the schedule) paid in the last 31 days
      // or due in the next 30.
      const confirmed = occurrences.filter((o) => o.status !== "skipped" && !o.estimated);
      for (let i = confirmed.length - 1; i > 0; i -= 1) {
        const cur = confirmed[i];
        if (cur.date > soon) continue;
        if (cur.date < recent) break;
        const prev = confirmed[i - 1];
        if (prev.amount > 0 && cur.amount * 100 >= prev.amount * (100 + s.amountUp.percent)) {
          out.push({
            key: `amountUp:${expense.id}:${cur.scheduledDate}`,
            type: "amountUp",
            severity: "warning",
            expenseId: expense.id,
            name: expense.name,
            from: prev.amount,
            to: cur.amount,
            date: cur.date,
            fingerprint: `${prev.amount}|${cur.amount}`,
          });
          break;
        }
      }
    }
  }
  if (s.categoryUp.on && view) {
    const last3 = [1, 2, 3].map((k) => D.addMonths(m, -k)).filter((x) => x >= book.recordsStart);
    if (last3.length) {
      for (const c of view.categories) {
        const avg = roundDiv(last3.reduce((x, mm) => x + inMonth(book, mm).filter((o) => o.categoryId === c.categoryId && o.status !== "skipped").reduce((y, o) => y + o.amount, 0), 0), last3.length);
        if (avg > 0 && c.scheduled * 100 >= avg * (100 + s.categoryUp.percent)) {
          out.push({ key: `categoryUp:${c.categoryId}:${m}`, type: "categoryUp", severity: "warning", categoryId: c.categoryId, average: avg, months: last3.length, projected: c.scheduled, fingerprint: `${avg}|${c.scheduled}` });
        }
      }
    }
  }
  if (s.allocationEnding.on) {
    for (const { expense } of book.per.values()) {
      if (expense.kind !== "allocated" || expense.deletedAt) continue;
      const parts = O.allocationParts(expense);
      if (parts.length && parts[parts.length - 1].month === m) {
        out.push({ key: `allocationEnding:${expense.id}:${m}`, type: "allocationEnding", severity: "info", expenseId: expense.id, name: expense.name, amount: parts[parts.length - 1].amount, fingerprint: m });
      }
    }
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  return out
    .map((a) => ({ ...a, categoryName: a.categoryId !== undefined && a.categoryId !== null ? categoryName(a.categoryId) : undefined }))
    .sort((a, b) => rank[a.severity] - rank[b.severity]);
};

module.exports = {
  monthlyEquivalent,
  phaseOf,
  asOfFor,
  natureOf,
  buildBook,
  tally,
  byNature,
  byCategory,
  oneOffAverage,
  typicalMonth,
  oneOffsStillExpected,
  monthView,
  budgetFor,
  budgetView,
  compare,
  next12Months,
  chart,
  comingUp,
  alerts,
  alertSettings,
  DEFAULT_ALERTS,
};
