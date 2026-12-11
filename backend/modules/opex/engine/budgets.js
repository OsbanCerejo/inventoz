"use strict";
// Budget rows: { categoryId (null = overall), fromMonth, thisMonthOnly, amount (cents | null = no budget) }.
// The budget for a month is its this-month-only row if there is one, otherwise the latest "from this month on" row
// at or before it (metrics.budgetFor). Setting a budget returns new rows; the input is never modified.

const D = require("./dates");
const { budgetFor } = require("./metrics");

const fail = (code, message, field) => {
  throw Object.assign(new Error(message), { status: 400, code, field });
};

const SCOPES = ["month", "onward", "inherit"];

/**
 * scope "month": this month only. "onward": this month and every month after (later rows for the same budget are
 * replaced). "inherit": remove this month's one-month row, so the month follows the carried-forward amount again.
 */
const setBudget = (rows, { categoryId, month, amount, scope }, ctx) => {
  if (!D.isMonth(month)) fail("bad_month", "Choose a month.", "month");
  if (!SCOPES.includes(scope)) fail("bad_scope", "Choose this month only or from this month on.", "scope");
  if (month < ctx.recordsStart) fail("before_records_start", `That's before your records start (${ctx.recordsStart}).`, "month");
  if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) fail("bad_amount", "A budget must be zero or more.", "amount");
  const key = categoryId === null || categoryId === undefined ? null : Number(categoryId);
  if (key !== null && !(ctx.categories || []).some((c) => c.id === key)) fail("bad_category", "Choose a category.", "categoryId");
  const same = (r) => (r.categoryId ?? null) === key;
  let next = rows.map((r) => ({ ...r }));
  if (scope === "inherit") {
    next = next.filter((r) => !(same(r) && r.thisMonthOnly && r.fromMonth === month));
  } else if (scope === "month") {
    next = next.filter((r) => !(same(r) && r.thisMonthOnly && r.fromMonth === month));
    next.push({ id: null, categoryId: key, fromMonth: month, thisMonthOnly: true, amount });
  } else {
    next = next.filter((r) => !(same(r) && (r.fromMonth > month || r.fromMonth === month)));
    next.push({ id: null, categoryId: key, fromMonth: month, thisMonthOnly: false, amount });
  }
  return next;
};

/** Months (from the records start up to `toMonth`) whose budget for this category changes. */
const budgetEffect = (before, after, categoryId, ctx, toMonth) => {
  const months = D.monthRange(ctx.recordsStart, toMonth);
  const changed = months
    .map((m) => ({ month: m, before: budgetFor(before, categoryId, m).amount, after: budgetFor(after, categoryId, m).amount }))
    .filter((x) => x.before !== x.after);
  const currentMonth = D.monthOf(ctx.today);
  return { months: changed, endedMonths: changed.filter((x) => x.month < currentMonth).map((x) => x.month) };
};

module.exports = { setBudget, budgetEffect, SCOPES };
