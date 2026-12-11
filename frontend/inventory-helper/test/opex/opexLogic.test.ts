// node --test "test/opex/*.test.ts"
// Operating Expenses screen rules (src/opex/logic.ts): money text, what an amount box accepts, the Add form's checks
// and request body, a duplicate's starting form, a spread purchase's parts (same split as the server), the monthly
// cost of a repeating amount, alert wording, budget tones and the correction table's order. Everything is invented.

import { test } from "node:test";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import {
  addMonths,
  alertText,
  budgetTone,
  buildExpense,
  centsToInput,
  changePct,
  compactMoney,
  dateLabel,
  effectRows,
  emptyForm,
  formFromTemplate,
  groupByDate,
  lastDay,
  monthLabel,
  monthRange,
  monthlyFromAmount,
  monthsBetween,
  money,
  newRequestId,
  parseAmount,
  spreadParts,
  weekday,
  type Alert,
  type Occurrence,
} from "../../src/opex/logic.ts";

const TODAY = "2027-06-15";
// The server's own helpers, so "same as the server" is checked, not assumed.
const serverRequire = createRequire(import.meta.url);
const serverMoney = serverRequire("../../../../backend/modules/opex/engine/money.js") as { splitCents: (t: number, w: number[]) => number[]; roundDiv: (n: number, d: number) => number };

test("money shows dollars and cents, credits with a minus sign, and whole dollars when asked", () => {
  assert.equal(money(123456), "$1,234.56");
  assert.equal(money(-1250), "−$12.50");
  assert.equal(money(0), "$0.00");
  assert.equal(money(123456, { whole: true }), "$1,235");
  assert.equal(money(null), "—");
  assert.equal(compactMoney(2_500_000), "$25k");
  assert.equal(compactMoney(120_000), "$1.2k");
  assert.equal(compactMoney(99_00), "$99");
});

test("an amount box accepts $ and commas, at most 2 decimals, and negatives only where allowed", () => {
  assert.deepEqual(parseAmount("$1,234.5"), { ok: true, cents: 123450, text: "1234.50" });
  assert.deepEqual(parseAmount(" 89 "), { ok: true, cents: 8900, text: "89.00" });
  assert.deepEqual(parseAmount("-25", { allowNegative: true }), { ok: true, cents: -2500, text: "-25.00" });
  assert.equal(parseAmount("-25").ok, false);
  assert.equal(parseAmount("12.345").ok, false);
  assert.equal(parseAmount("abc").ok, false);
  assert.equal(parseAmount("").ok, false);
  assert.equal(parseAmount("0", { allowZero: false }).ok, false);
  // Never through floating point: 0.1 + 0.2 style values stay exact.
  assert.deepEqual(parseAmount("0.29"), { ok: true, cents: 29, text: "0.29" });
  assert.equal(centsToInput(-505), "-5.05");
  assert.equal(centsToInput(100000), "1000.00");
});

test("a one-time expense needs a name, an amount, a category and a date; a credit is allowed", () => {
  const f = { ...emptyForm(TODAY), name: "  Snacks ", amount: "-18.40", categoryId: 6 as const };
  const r = buildExpense(f);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.expense, { kind: "one_time", name: "Snacks", vendor: null, notes: null, categoryId: 6, amount: "-18.40", date: TODAY, excludeFromTypical: false });
  const bad = buildExpense(emptyForm(TODAY));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.deepEqual(Object.keys(bad.errors).sort(), ["amount", "categoryId", "name"]);
});

test("a repeating expense: fixed ones can't be zero; variable ones send their estimate method; the end can't be before the start", () => {
  const base = { ...emptyForm(TODAY, "recurring"), name: "Rent", amount: "4500", categoryId: 3 as const, firstDate: "2027-07-01" };
  const r = buildExpense(base);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.expense, { kind: "recurring", name: "Rent", vendor: null, notes: null, categoryId: 3, amount: "4500.00", frequency: "monthly", firstDate: "2027-07-01", startDate: null, endDate: null, isVariable: false, estimateMethod: null });
  assert.equal(buildExpense({ ...base, amount: "0" }).ok, false);
  const variable = buildExpense({ ...base, name: "Electricity", amount: "0", isVariable: true, estimateMethod: "latest" });
  assert.equal(variable.ok, true);
  if (variable.ok) assert.equal(variable.expense.estimateMethod, "latest");
  const ends = buildExpense({ ...base, endDate: "2027-06-30" });
  assert.equal(ends.ok, false);
  if (!ends.ok) assert.ok(ends.errors.endDate);
  assert.equal(buildExpense({ ...base, amount: "-5" }).ok, false);
});

test("a spread purchase: 1 to 120 months, first month not before the purchase", () => {
  const base = { ...emptyForm(TODAY, "allocated"), name: "Forklift", amount: "12000", categoryId: 7 as const, date: "2027-03-10", allocationMonths: "36" };
  const r = buildExpense(base);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.expense, { kind: "allocated", name: "Forklift", vendor: null, notes: null, categoryId: 7, amount: "12000.00", date: "2027-03-10", allocationMonths: 36, allocationStartMonth: null });
  assert.equal(buildExpense({ ...base, allocationMonths: "0" }).ok, false);
  assert.equal(buildExpense({ ...base, allocationMonths: "121" }).ok, false);
  assert.equal(buildExpense({ ...base, allocationStartMonth: "2027-02" }).ok, false);
  assert.equal(buildExpense({ ...base, allocationStartMonth: "2027-04" }).ok, true);
});

test("spread parts match the server's split: exact cents, extra cents in the first months", () => {
  assert.deepEqual(spreadParts(100000, 7), [14286, 14286, 14286, 14286, 14286, 14285, 14285]);
  assert.equal(spreadParts(100000, 7).reduce((s, x) => s + x, 0), 100000);
  assert.deepEqual(spreadParts(1200000, 36).slice(10, 14), [33334, 33334, 33333, 33333]);
  for (const [total, months] of [[100000, 7], [1200000, 36], [99999, 12], [1, 3], [123457, 120]]) {
    assert.deepEqual(spreadParts(total, months), serverMoney.splitCents(total, new Array(months).fill(1)), `${total} over ${months}`);
  }
  assert.equal(spreadParts(1200000, 36).reduce((s, x) => s + x, 0), 1200000);
  assert.deepEqual(spreadParts(5, 0), []);
});

test("the monthly cost of a repeating amount rounds like the server (half away from zero)", () => {
  assert.equal(monthlyFromAmount(80000, "weekly"), 346667); // 800 × 52 ÷ 12 = 3,466.67
  assert.equal(monthlyFromAmount(300000, "biweekly"), 650000);
  assert.equal(monthlyFromAmount(135000, "quarterly"), 45000);
  assert.equal(monthlyFromAmount(120000, "yearly"), 10000);
  assert.equal(monthlyFromAmount(1, "weekly"), 4); // 52 ÷ 12 = 4.33
  assert.equal(monthlyFromAmount(3, "yearly"), 0); // 0.25 rounds to 0
  assert.equal(monthlyFromAmount(6, "yearly"), 1); // 0.5 rounds up
  const per = { weekly: 52, biweekly: 26, monthly: 12, quarterly: 4, yearly: 1 } as const;
  for (const amount of [1, 6, 7, 18, 80000, 123457]) {
    for (const f of Object.keys(per) as (keyof typeof per)[]) assert.equal(monthlyFromAmount(amount, f), serverMoney.roundDiv(amount * per[f], 12), `${amount} ${f}`);
  }
});

test("a duplicate starts from the expense's definition with today's dates (no payments or history come with it)", () => {
  const f = formFromTemplate({ kind: "recurring", name: "Warehouse rent", vendor: "Landlord", notes: null, categoryId: 3, amount: 472500, frequency: "monthly", isVariable: false, estimateMethod: null }, TODAY);
  assert.equal(f.name, "Warehouse rent");
  assert.equal(f.amount, "4725.00");
  assert.equal(f.firstDate, TODAY);
  assert.equal(f.date, TODAY);
  assert.equal(f.vendor, "Landlord");
  assert.equal(f.estimateMethod, "average3");
  assert.equal(Object.keys(f).some((k) => /entries|history|occurrence/i.test(k)), false);
});

test("months and dates are plain text: no time-zone shifts", () => {
  assert.equal(addMonths("2027-12", 1), "2028-01");
  assert.equal(addMonths("2027-01", -13), "2025-12");
  assert.equal(monthsBetween("2025-12", "2027-06"), 18);
  assert.deepEqual(monthRange("2027-11", "2028-02"), ["2027-11", "2027-12", "2028-01", "2028-02"]);
  assert.equal(lastDay("2028-02"), "2028-02-29");
  assert.equal(lastDay("2027-02"), "2027-02-28");
  assert.equal(monthLabel("2027-06"), "June 2027");
  assert.equal(dateLabel("2027-06-04", "2027"), "Jun 4");
  assert.equal(dateLabel("2026-12-25", "2027"), "Dec 25, 2026");
  assert.equal(weekday("2027-06-15"), "Tue");
});

test("payments are grouped by day, and a skipped one doesn't count in the day's total", () => {
  const o = (date: string, amount: number, status: Occurrence["status"] = "recorded") => ({ expenseId: 1, scheduledDate: date, date, amount, status }) as Occurrence;
  const g = groupByDate([o("2027-06-04", 100), o("2027-06-04", 50, "skipped"), o("2027-06-01", 20)], true);
  assert.deepEqual(g.map((d) => [d.date, d.total, d.items.length]), [["2027-06-04", 100, 2], ["2027-06-01", 20, 1]]);
});

test("alerts read in plain words and lead to the right page", () => {
  const a = (x: Partial<Alert>) => ({ key: "k", fingerprint: "f", severity: "warning", ...x }) as Alert;
  assert.deepEqual(alertText(a({ type: "waiting", count: 3, amount: 452000 }), "2027"), { title: "3 amounts to fill in", detail: "Estimated at $4,520.00 until you enter what was paid.", link: "list?view=waiting" });
  assert.equal(alertText(a({ type: "budgetOver", categoryId: null, budget: 5000000, projected: 5250000 }), "2027").title, "Overall is heading over budget");
  assert.equal(alertText(a({ type: "renewal", name: "Licence", date: "2027-02-28", amount: 120000, frequency: "yearly", expenseId: 7 }), "2027").link, "list?open=7");
  assert.equal(alertText(a({ type: "amountUp", name: "Rent", from: 450000, to: 472500, date: "2027-01-01", expenseId: 3 }), "2027").detail, "$4,500.00 → $4,725.00 (5%) on Jan 1.");
});

test("budget tones: under 90% fine, 90-100% near, over 100% over; percentages of change", () => {
  assert.equal(budgetTone(50), "ok");
  assert.equal(budgetTone(90), "warn");
  assert.equal(budgetTone(100), "warn");
  assert.equal(budgetTone(100.1), "bad");
  assert.equal(budgetTone(null), "neutral");
  assert.equal(changePct(110, 100), 10);
  assert.equal(changePct(100, 0), null);
  assert.equal(changePct(90, 120), -25);
});

test("the correction table lists ended months first, each with its change", () => {
  const rows = effectRows([
    { month: "2027-07", ended: false, before: 100, after: 120 },
    { month: "2027-03", ended: true, before: 500, after: 450 },
    { month: "2027-01", ended: true, before: 400, after: 400 },
  ]);
  assert.deepEqual(rows.map((r) => [r.month, r.change]), [["2027-01", 0], ["2027-03", -50], ["2027-07", 20]]);
});

test("each save gets its own request id", () => {
  const ids = new Set(Array.from({ length: 50 }, () => newRequestId()));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9]{16,64}$/);
});
