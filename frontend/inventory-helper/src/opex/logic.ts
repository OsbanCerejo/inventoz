// Operating Expenses screen rules: money and date text, the Add form's payload, labels, alert wording, budget tones.
// Plain functions (no React), tested by test/opex/opexLogic.test.ts. The server calculates every figure; amounts
// arrive as integer cents and are sent back as the text the user typed ("1234.56"), which the server checks.

export type Kind = "one_time" | "recurring" | "allocated";
export type Frequency = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly";
export type Status = "recorded" | "estimated" | "upcoming" | "skipped";
export type EstimateMethod = "average3" | "latest" | "manual";

// ---------------------------------------------------------------- money

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 0, maximumFractionDigits: 0 });

/** 123456 -> "$1,234.56"; -1250 -> "−$12.50". `whole` drops cents (for big headline numbers and chart axes). */
export const money = (cents: number | null | undefined, { whole = false }: { whole?: boolean } = {}): string => {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return "—";
  const f = whole ? usd0 : usd;
  const text = f.format(Math.abs(cents) / 100);
  return cents < 0 ? `−${text}` : text;
};

/** "+$12.00" / "−$12.00" for changes. */
export const signedMoney = (cents: number): string => (cents > 0 ? `+${money(cents)}` : cents < 0 ? money(cents) : money(0));

/** Short axis labels: $1.2k, $25k, $1.1M. */
export const compactMoney = (cents: number): string => {
  const d = cents / 100;
  const a = Math.abs(d);
  const s = d < 0 ? "−" : "";
  if (a >= 1_000_000) return `${s}$${(a / 1_000_000).toFixed(a >= 10_000_000 ? 0 : 1)}M`;
  if (a >= 1000) return `${s}$${(a / 1000).toFixed(a >= 10_000 ? 0 : 1)}k`;
  return `${s}$${Math.round(a)}`;
};

export type AmountCheck = { ok: true; text: string; cents: number } | { ok: false; message: string };

/**
 * What the user typed in an amount box: "$1,234.5", "1234.56", "-25" (credits only where allowed). Checked on the text,
 * never through floating point. Returns the clean text to send and its cents for display.
 */
export const parseAmount = (raw: string, { allowNegative = false, allowZero = true }: { allowNegative?: boolean; allowZero?: boolean } = {}): AmountCheck => {
  const t = String(raw ?? "").trim().replace(/[$,\s]/g, "").replace(/^−/, "-");
  if (!t) return { ok: false, message: "Enter an amount." };
  const m = /^(-)?(\d+)(?:\.(\d{0,2}))?$/.exec(t);
  if (!m) return { ok: false, message: /\.\d{3,}$/.test(t) ? "Use at most 2 decimals." : "Enter an amount like 1234.56." };
  const neg = !!m[1];
  const cents = Number(m[2]) * 100 + Number((m[3] || "").padEnd(2, "0"));
  if (cents > 99_999_999_999) return { ok: false, message: "That amount is too large." };
  if (neg && cents !== 0 && !allowNegative) return { ok: false, message: "Enter an amount of zero or more." };
  if (!allowZero && cents === 0) return { ok: false, message: "The amount can't be zero." };
  const value = neg && cents !== 0 ? -cents : cents;
  const abs = Math.abs(value);
  return { ok: true, cents: value, text: `${value < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}` };
};

/** Cents as text for an amount box ("1234.56"). */
export const centsToInput = (cents: number | null | undefined): string => {
  if (cents === null || cents === undefined) return "";
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

/** Percent with one decimal at most: 92.5 -> "92.5%", 100 -> "100%". */
export const pct = (value: number | null | undefined): string => (value === null || value === undefined ? "—" : `${Number.isInteger(value) ? value : value.toFixed(1)}%`);

/** Change between two amounts as a percent of the earlier one (null when the earlier one is zero or missing). */
export const changePct = (now: number, before: number | null | undefined): number | null =>
  before === null || before === undefined || before === 0 ? null : Math.round(((now - before) * 1000) / Math.abs(before)) / 10;

// ---------------------------------------------------------------- dates (plain "YYYY-MM-DD" / "YYYY-MM" strings)

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");

export const addMonths = (month: string, k: number): string => {
  const [y, m] = month.split("-").map(Number);
  const i = y * 12 + (m - 1) + k;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
};
export const monthsBetween = (a: string, b: string): number => {
  const [ya, ma] = a.split("-").map(Number);
  const [yb, mb] = b.split("-").map(Number);
  return yb * 12 + mb - (ya * 12 + ma);
};
export const monthRange = (a: string, b: string): string[] => {
  const out: string[] = [];
  for (let m = a; m <= b; m = addMonths(m, 1)) out.push(m);
  return out;
};
export const monthLabel = (month: string): string => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
export const shortMonth = (month: string): string => `${MONTHS[Number(month.slice(5, 7)) - 1].slice(0, 3)} ${month.slice(2, 4)}`;
export const monthName = (month: string): string => MONTHS[Number(month.slice(5, 7)) - 1];
export const lastDay = (month: string): string => {
  const [y, m] = month.split("-").map(Number);
  return `${month}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;
};
export const firstDay = (month: string): string => `${month}-01`;
/** "Jun 15" (this year) or "Jun 15, 2026". */
export const dateLabel = (date: string | null | undefined, thisYear?: string): string => {
  if (!date) return "—";
  const m = MONTHS[Number(date.slice(5, 7)) - 1].slice(0, 3);
  const d = Number(date.slice(8, 10));
  return thisYear && date.slice(0, 4) === thisYear ? `${m} ${d}` : `${m} ${d}, ${date.slice(0, 4)}`;
};
export const weekday = (date: string): string => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${date}T12:00:00Z`).getUTCDay()];
export const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ---------------------------------------------------------------- labels

export const KIND_LABEL: Record<Kind, string> = { one_time: "One-time", recurring: "Repeating", allocated: "Spread" };
export const FREQUENCY_LABEL: Record<Frequency, string> = { weekly: "Every week", biweekly: "Every 2 weeks", monthly: "Every month", quarterly: "Every 3 months", yearly: "Every year" };
export const FREQUENCY_SHORT: Record<Frequency, string> = { weekly: "/week", biweekly: "/2 weeks", monthly: "/month", quarterly: "/quarter", yearly: "/year" };
export const STATUS_LABEL: Record<Status, string> = { recorded: "Recorded", estimated: "Estimated", upcoming: "Upcoming", skipped: "Skipped" };
export const ESTIMATE_LABEL: Record<EstimateMethod | "starting", string> = {
  average3: "Average of the last 3",
  latest: "Same as the last one",
  manual: "The amount I give",
  starting: "Starting estimate",
};
export const STATE_LABEL: Record<string, string> = {
  running: "Running",
  ended: "Ended",
  paused: "Paused",
  not_started: "Starts later",
  finished: "Fully spread",
  recorded: "Recorded",
  upcoming: "Upcoming",
  deleted: "Deleted",
};

export const ACTION_LABEL: Record<string, string> = {
  create: "Added",
  edit_details: "Name or notes changed",
  edit_one_time: "Changed",
  change_from_date: "Changed from a date",
  correct_version: "Past corrected",
  remove_planned_change: "Planned change removed",
  end: "End date set",
  restart: "Restarted",
  respread: "Spread changed",
  correct_spread: "Spread corrected",
  payment: "Payment updated",
  delete: "Deleted",
  restore: "Restored",
  move_category: "Moved to another category",
  create_category: "Category added",
  update_category: "Category changed",
  set_budget: "Budget set",
  set_alerts: "Alert settings changed",
  set_records_start: "Records start changed",
  grant_access: "Access given",
  revoke_access: "Access removed",
};

export type Tone = "neutral" | "info" | "ok" | "warn" | "bad";
export const STATUS_TONE: Record<Status, Tone> = { recorded: "ok", estimated: "warn", upcoming: "info", skipped: "neutral" };

/** Budget bar tone: under 90% fine, 90-100% near, above 100% over. */
export const budgetTone = (used: number | null | undefined): Tone => (used === null || used === undefined ? "neutral" : used > 100 ? "bad" : used >= 90 ? "warn" : "ok");

// ---------------------------------------------------------------- the Add form

export interface ExpenseForm {
  kind: Kind;
  name: string;
  vendor: string;
  notes: string;
  categoryId: number | "";
  amount: string;
  date: string; // one-time date / purchase date
  excludeFromTypical: boolean;
  frequency: Frequency;
  firstDate: string;
  startDate: string; // "" = same as firstDate
  endDate: string;
  isVariable: boolean;
  estimateMethod: EstimateMethod;
  allocationMonths: string;
  allocationStartMonth: string; // "" = month of purchase
}

export const emptyForm = (today: string, kind: Kind = "one_time"): ExpenseForm => ({
  kind,
  name: "",
  vendor: "",
  notes: "",
  categoryId: "",
  amount: "",
  date: today,
  excludeFromTypical: false,
  frequency: "monthly",
  firstDate: today,
  startDate: "",
  endDate: "",
  isVariable: false,
  estimateMethod: "average3",
  allocationMonths: "12",
  allocationStartMonth: "",
});

export interface Template {
  kind: Kind;
  name: string;
  vendor: string | null;
  notes: string | null;
  categoryId: number;
  amount: number;
  date?: string;
  excludeFromTypical?: boolean;
  frequency?: Frequency;
  isVariable?: boolean;
  estimateMethod?: EstimateMethod | null;
  firstDate?: string;
  allocationMonths?: number;
}

/** Duplicate: the form filled from an expense's definition (dates today; no payments or history come with it). */
export const formFromTemplate = (t: Template, today: string): ExpenseForm => ({
  ...emptyForm(today, t.kind),
  name: t.name,
  vendor: t.vendor || "",
  notes: t.notes || "",
  categoryId: t.categoryId,
  amount: centsToInput(t.amount),
  excludeFromTypical: !!t.excludeFromTypical,
  frequency: t.frequency || "monthly",
  isVariable: !!t.isVariable,
  estimateMethod: t.estimateMethod || "average3",
  allocationMonths: t.allocationMonths ? String(t.allocationMonths) : "12",
});

export type FormErrors = Partial<Record<keyof ExpenseForm, string>>;

/** Checks the form like the server will (so most mistakes show before saving) and builds the request body. */
export const buildExpense = (f: ExpenseForm): { ok: true; expense: Record<string, unknown> } | { ok: false; errors: FormErrors } => {
  const errors: FormErrors = {};
  if (!f.name.trim()) errors.name = "Give it a name.";
  if (f.categoryId === "") errors.categoryId = "Choose a category.";
  const amount = parseAmount(f.amount, { allowNegative: f.kind === "one_time", allowZero: f.kind === "recurring" && f.isVariable });
  if (!amount.ok) errors.amount = amount.message;
  else if (f.kind !== "one_time" && amount.cents < 0) errors.amount = "Enter an amount of zero or more.";
  else if (f.kind === "recurring" && !f.isVariable && amount.cents === 0) errors.amount = "The amount can't be zero.";
  const base = { kind: f.kind, name: f.name.trim(), vendor: f.vendor.trim() || null, notes: f.notes.trim() || null, categoryId: f.categoryId, amount: amount.ok ? amount.text : null };
  if (f.kind === "one_time") {
    if (!f.date) errors.date = "Choose the date.";
    return Object.keys(errors).length ? { ok: false, errors } : { ok: true, expense: { ...base, date: f.date, excludeFromTypical: f.excludeFromTypical } };
  }
  if (f.kind === "recurring") {
    if (!f.firstDate) errors.firstDate = "Choose a payment date.";
    if (f.endDate && f.endDate < (f.startDate || f.firstDate)) errors.endDate = "The end is before it starts.";
    if (Object.keys(errors).length) return { ok: false, errors };
    return {
      ok: true,
      expense: {
        ...base,
        frequency: f.frequency,
        firstDate: f.firstDate,
        startDate: f.startDate || null,
        endDate: f.endDate || null,
        isVariable: f.isVariable,
        estimateMethod: f.isVariable ? f.estimateMethod : null,
      },
    };
  }
  const months = Number(f.allocationMonths);
  if (!Number.isInteger(months) || months < 1 || months > 120) errors.allocationMonths = "1 to 120 months.";
  if (!f.date) errors.date = "Choose the purchase date.";
  if (f.allocationStartMonth && f.date && f.allocationStartMonth < f.date.slice(0, 7)) errors.allocationStartMonth = "Not before the month of purchase.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, expense: { ...base, date: f.date, allocationMonths: months, allocationStartMonth: f.allocationStartMonth || null } };
};

/** The monthly cost a repeating amount adds (shown under the amount while typing): weekly × 52 / 12 etc. */
export const monthlyFromAmount = (cents: number, frequency: Frequency): number => {
  const perYear = { weekly: 52, biweekly: 26, monthly: 12, quarterly: 4, yearly: 1 }[frequency];
  const n = cents * perYear;
  const q = Math.floor(Math.abs(n) / 12);
  const r = Math.abs(n) - q * 12;
  return Math.sign(n) * (2 * r >= 12 ? q + 1 : q);
};

/** Each monthly part of a spread purchase, as the server splits it (exact cents, extra cents first). */
export const spreadParts = (totalCents: number, months: number): number[] => {
  if (!Number.isInteger(months) || months < 1) return [];
  const base = Math.floor(totalCents / months);
  const extra = totalCents - base * months;
  return Array.from({ length: months }, (_, i) => base + (i < extra ? 1 : 0));
};

// ---------------------------------------------------------------- lists

export interface Occurrence {
  expenseId: number;
  name: string;
  vendor: string | null;
  kind: Kind;
  scheduledDate: string;
  date: string;
  month: string;
  categoryId: number;
  amount: number;
  status: Status;
  estimated: boolean;
  estimate: { method: string; basis: string[] } | null;
  entered: boolean;
  isVariable: boolean;
  moved: boolean;
  note: string | null;
  frequency: Frequency | null;
  part: { index: number; of: number } | null;
  excludeFromTypical: boolean;
  rowVersion: number;
}

/** Occurrences grouped by date, newest first or oldest first. */
export const groupByDate = (items: Occurrence[], newestFirst = false): { date: string; items: Occurrence[]; total: number }[] => {
  const map = new Map<string, Occurrence[]>();
  for (const o of items) {
    if (!map.has(o.date)) map.set(o.date, []);
    map.get(o.date)!.push(o);
  }
  const days = [...map.entries()].map(([date, list]) => ({ date, items: list, total: list.filter((o) => o.status !== "skipped").reduce((s, o) => s + o.amount, 0) }));
  return days.sort((a, b) => (newestFirst ? (a.date < b.date ? 1 : -1) : a.date < b.date ? -1 : 1));
};

/** The key a payment is known by (an expense can have two payments on one date after a move). */
export const occurrenceKey = (o: Pick<Occurrence, "expenseId" | "scheduledDate">): string => `${o.expenseId}:${o.scheduledDate}`;

// ---------------------------------------------------------------- alerts

export interface Alert {
  key: string;
  type: string;
  severity: "critical" | "warning" | "info";
  fingerprint: string;
  count?: number;
  amount?: number;
  days?: number;
  categoryId?: number | null;
  categoryName?: string;
  budget?: number;
  projected?: number;
  expenseId?: number;
  name?: string;
  date?: string;
  from?: number;
  to?: number;
  average?: number;
  months?: number;
  frequency?: Frequency;
}

/** What an alert says, in plain words, and where it leads. */
export const alertText = (a: Alert, thisYear: string): { title: string; detail: string; link: string } => {
  const who = a.categoryId === null || a.categoryId === undefined ? "Overall" : a.categoryName || "A category";
  switch (a.type) {
    case "waiting":
      return { title: `${a.count} ${a.count === 1 ? "amount" : "amounts"} to fill in`, detail: `Estimated at ${money(a.amount)} until you enter what was paid.`, link: "list?view=waiting" };
    case "budgetOver":
      return { title: `${who} is heading over budget`, detail: `Projected ${money(a.projected)} against a budget of ${money(a.budget)}.`, link: "budgets" };
    case "budgetNear":
      return { title: `${who} is close to its budget`, detail: `Projected ${money(a.projected)} of ${money(a.budget)}.`, link: "budgets" };
    case "dueSoon":
      return { title: `${a.count} ${a.count === 1 ? "payment" : "payments"} in the next ${a.days} days`, detail: `${money(a.amount)} in all.`, link: "list?view=upcoming" };
    case "renewal":
      return { title: `${a.name} renews ${dateLabel(a.date, thisYear)}`, detail: `${money(a.amount)} ${a.frequency === "yearly" ? "for the year" : "for the quarter"}.`, link: `list?open=${a.expenseId}` };
    case "amountUp":
      return { title: `${a.name} went up`, detail: `${money(a.from)} → ${money(a.to)} (${pct(changePct(a.to || 0, a.from))}) on ${dateLabel(a.date, thisYear)}.`, link: `list?open=${a.expenseId}` };
    case "categoryUp":
      return { title: `${who} is higher than usual`, detail: `${money(a.projected)} this month against ${money(a.average)} on average over the last ${a.months} ${a.months === 1 ? "month" : "months"}.`, link: `list?view=month&categoryId=${a.categoryId}` };
    case "allocationEnding":
      return { title: `${a.name}: last month of its spread`, detail: `The final part is ${money(a.amount)}.`, link: `list?open=${a.expenseId}` };
    default:
      return { title: a.type, detail: "", link: "" };
  }
};

// ---------------------------------------------------------------- request ids

/** A fresh id for one save (the server uses it to ignore a double submission). */
export const newRequestId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replace(/-/g, "");
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
};

// ---------------------------------------------------------------- effects of a change

export interface EffectMonth {
  month: string;
  ended: boolean;
  before: number;
  after: number;
}

/** Rows for the correction dialog: ended months first (those need the reason), each with its change. */
export const effectRows = (months: EffectMonth[]): (EffectMonth & { change: number })[] =>
  [...months].sort((a, b) => (a.ended === b.ended ? (a.month < b.month ? -1 : 1) : a.ended ? -1 : 1)).map((m) => ({ ...m, change: m.after - m.before }));
