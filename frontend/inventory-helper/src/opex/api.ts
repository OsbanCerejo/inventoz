// Requests to /api/opex. Uses the app's axios, which carries the signed-in user's token. The server decides every
// request (access, the protected past); this file only sends them and turns refusals into plain words.
import axios from "axios";
import { getApiUrl } from "../config/api";
import { newRequestId, type Alert, type EffectMonth, type Frequency, type Kind, type Occurrence, type Template } from "./logic";

const url = (path: string) => getApiUrl(`/api/opex${path}`);

export interface ApiError {
  status: number | null;
  code: string;
  message: string;
  field?: string;
  details?: { effect?: { months: EffectMonth[]; endedMonths: string[] } | EffectMonth[]; dates?: string[]; rowVersion?: number };
}

export const toApiError = (error: unknown): ApiError => {
  const e = error as { response?: { status: number; data?: { error?: string; code?: string; field?: string; details?: ApiError["details"] } } };
  if (!e || !e.response) return { status: null, code: "offline", message: "Couldn't reach the server. Check the connection and try again." };
  const d = e.response.data || {};
  const status = e.response.status;
  let message = d.error || "Something went wrong.";
  if (status === 503) message = "Operating Expenses is being updated. Try again in a few minutes.";
  if (status === 401) message = "Please sign in again.";
  return { status, code: d.code || String(status), message, field: d.field, details: d.details };
};

const get = async <T>(path: string, params?: Record<string, unknown>): Promise<T> => (await axios.get<T>(url(path), { params })).data;
const send = async <T>(method: "post" | "put" | "patch" | "delete", path: string, body: Record<string, unknown> = {}, requestId = newRequestId()): Promise<T> =>
  (await axios.request<T>({ method, url: url(path), data: { requestId, ...body } })).data;

export interface Me {
  level: "owner" | "edit" | "view";
  canEdit: boolean;
  isOwner: boolean;
  today: string;
  currentMonth: string;
  recordsStart: string;
}
export interface Category {
  id: number;
  name: string;
  sortOrder: number;
  archivedAt: string | null;
  rowVersion: number;
}
export interface Line {
  amount: number;
  estimated: number;
  count: number;
}
export interface MonthView {
  month: string;
  phase: "past" | "current" | "future";
  days: number;
  asOf: string;
  recorded: number;
  estimated: number;
  upcoming: number;
  upcomingEstimated: number;
  toDate: number;
  scheduled: number;
  count: number;
  lines: { fixed: Line; variable: Line; allocated: Line; oneTime: Line };
  usualOneOffs: { available: boolean; average?: number; months: number; share?: number; enteredAhead?: number; amount?: number; daysLeft?: number };
  expected: number;
  daily: { month?: number; soFar?: number; daysElapsed?: number; projected?: number };
  categories: { categoryId: number; recorded: number; estimated: number; upcoming: number; scheduled: number; toDate: number }[];
}
export interface TypicalLine {
  expenseId: number;
  name: string;
  categoryId: number;
  amount: number;
  perPayment?: number;
  frequency?: Frequency;
  endsOn?: string | null;
  endMonth?: string;
  part?: { index: number; of: number };
  estimate?: { method: string; basis: string[] };
  endsWithin12Months: boolean;
}
export interface Typical {
  asOf: string;
  lines: { fixed: TypicalLine[]; variable: TypicalLine[]; allocated: TypicalLine[] };
  totals: { fixed: number; variable: number; allocated: number; oneOffs: number };
  oneOffs: { available: boolean; months: number; average: number | null; total: number; excluded: number; from: string | null; to: string | null };
  total: number;
  perDay: number;
  yearlyRate: number;
  endingWithin12Months: number;
}
export interface BudgetLine {
  budget: number | null;
  spent: number;
  remaining?: number;
  upcoming: number;
  projected: number;
  overUnder?: number;
  usedPct?: number | null;
  projectedPct?: number | null;
}
export interface Overview {
  today: string;
  currentMonth: string;
  recordsStart: string;
  month: string;
  categories: Category[];
  typical: Typical;
  view: MonthView;
  corrections: number;
  lateEntries: number;
  lastMonth: MonthView | null;
  nextMonth: MonthView;
  budget: { overall: BudgetLine & { scheduled: number; usualOneOffs: MonthView["usualOneOffs"] }; categories: (BudgetLine & { categoryId: number })[] };
  alerts: Alert[];
  chart: { month: string; phase: string; recorded: number; estimated: number; upcoming: number; upcomingEstimated: number; total: number }[];
  typicalNow: number | null;
  comingUp: Occurrence[];
  next12: { month: string; scheduled: number; estimated: number }[];
}
export interface Compare {
  from: string;
  to: string;
  months: { month: string; scheduled: number }[];
  total: number;
  averageMonth: number | null;
  fixedVsVariable: { fixed: number; variable: number };
  categories: { categoryId: number; amount: number; sharePct: number | null }[];
  top: { expenseId: number; name: string; amount: number }[];
  versus: { month: string; total: number; lastMonth: number | null; average3: number | null; average3Months: number; sameMonthLastYear: number | null };
  yearToDate: { year: string; total: number; months: number };
  next12: { month: string; scheduled: number; estimated: number }[];
}
export interface ExpenseSummary {
  id: number;
  kind: Kind;
  name: string;
  vendor: string | null;
  notes: string | null;
  state: string;
  categoryId: number;
  amount: number;
  startingAmount?: number;
  monthly?: number;
  isVariable?: boolean;
  estimateMethod?: string | null;
  estimate?: { method: string; basis: string[] } | null;
  frequency?: Frequency;
  firstDate?: string;
  date?: string;
  startDate?: string;
  endsOn?: string | null;
  endedOn?: string | null;
  nextDate?: string | null;
  lastDate?: string | null;
  plannedChanges?: number;
  waiting: number;
  excludeFromTypical: boolean;
  rowVersion: number;
  deletedAt: string | null;
  deleteReason: string | null;
  allocation?: Allocation;
}
export interface Allocation {
  total: number;
  purchaseDate: string;
  startMonth: string;
  endMonth: string;
  months: number;
  monthly: number;
  monthsDone: number;
  monthsLeft: number;
  allocated: number;
  remaining: number;
  finished: boolean;
}
export interface Version {
  id: number;
  effectiveFrom: string;
  active: boolean;
  categoryId: number | null;
  amount: number | null;
  date: string | null;
  frequency: Frequency | null;
  firstDate: string | null;
  isVariable: boolean;
  estimateMethod: string | null;
  allocationMonths: number | null;
  allocationStartMonth: string | null;
}
export interface HistoryItem {
  id: number;
  occurredAt: string;
  userName: string;
  action: string;
  entityType: string;
  entityId: number | null;
  expenseName: string | null;
  changeKind: "normal" | "late_entry" | "correction";
  reason: string | null;
  affectedMonths: string[];
  effect: EffectMonth[] | null;
}
export interface ExpenseDetail {
  today: string;
  recordsStart: string;
  expense: { id: number; kind: Kind; name: string; vendor: string | null; notes: string | null; excludeFromTypical: boolean; rowVersion: number; deletedAt: string | null; deleteReason: string | null; versions: Version[] };
  summary: ExpenseSummary;
  occurrences: Occurrence[];
  allocation: Allocation | null;
  template: Template;
  history: HistoryItem[];
}
export interface BudgetCell extends BudgetLine {
  categoryId?: number;
  source: "month" | "set" | "carried" | null;
}
export interface BudgetGrid {
  today: string;
  recordsStart: string;
  categories: Category[];
  months: { month: string; phase: string; overall: BudgetCell; categories: (BudgetCell & { categoryId: number })[] }[];
}
export interface AlertSetting {
  on: boolean;
  percent?: number;
  days?: number;
}
export interface Settings {
  recordsStart: string;
  alerts: Record<string, AlertSetting>;
  rowVersion: number;
  categories: Category[];
  level: string;
  today: string;
}
export interface AccessList {
  items: { userId: number; level: "owner" | "edit" | "view"; grantedAt: string; name: string | null; username: string; isActive: boolean }[];
  candidates: { userId: number; name: string | null; username: string }[];
}
export interface ChangeResult {
  id: number;
  rowVersion: number;
  changeKind: "normal" | "late_entry" | "correction";
  effect: EffectMonth[];
  replayed: boolean;
}

export const api = {
  me: () => get<Me>("/me"),
  overview: (month?: string) => get<Overview>("/overview", month ? { month } : undefined),
  compare: (params: { from?: string; to?: string; month?: string }) => get<Compare>("/compare", params),
  occurrences: (params: { from?: string; to?: string; status?: string; categoryId?: number | string; expenseId?: number; kind?: string; q?: string }) =>
    get<{ from: string; to: string; today: string; items: Occurrence[]; total: number; count: number }>("/occurrences", params),
  expenses: (params: { q?: string; categoryId?: number | string; kind?: string; state?: string }) => get<{ today: string; items: ExpenseSummary[] }>("/expenses", params),
  expense: (id: number) => get<ExpenseDetail>(`/expenses/${id}`),
  suggestions: (q: string) => get<{ items: { name: string; kind: Kind; vendor: string | null; categoryId: number; amount: number; frequency: Frequency | null; isVariable: boolean }[] }>("/suggestions", { q }),
  budgets: (from: string, to: string) => get<BudgetGrid>("/budgets", { from, to }),
  settings: () => get<Settings>("/settings"),
  history: (params: { expenseId?: number; kind?: string; limit?: number }) => get<{ items: HistoryItem[] }>("/history", params),
  access: () => get<AccessList>("/access"),

  createExpense: (expense: Record<string, unknown>, requestId?: string) => send<ChangeResult>("post", "/expenses", { expense }, requestId),
  preview: (id: number, change: Record<string, unknown>) => axios.post<{ changeKind: string; effect: EffectMonth[]; needsReason: boolean }>(url(`/expenses/${id}/preview`), { change }).then((r) => r.data),
  change: (id: number, rowVersion: number, change: Record<string, unknown>, reason?: string, requestId?: string) =>
    send<ChangeResult>("post", `/expenses/${id}/changes`, { rowVersion, change, reason }, requestId),
  createCategory: (name: string) => send<{ id: number }>("post", "/categories", { name }),
  updateCategory: (id: number, rowVersion: number, patch: { name?: string; archived?: boolean; sortOrder?: number }) => send<{ id: number }>("patch", `/categories/${id}`, { rowVersion, ...patch }),
  moveCategoryExpenses: (id: number, toCategoryId: number) => send<{ moved: { id: number; name: string }[] }>("post", `/categories/${id}/move-expenses`, { toCategoryId }),
  setBudget: (body: { categoryId: number | null; month: string; amount: string | null; scope: "month" | "onward" | "inherit"; reason?: string }) => send<{ months: unknown[] }>("put", "/budgets", body),
  setAlerts: (alerts: Record<string, AlertSetting>, rowVersion: number) => send<{ alerts: Record<string, AlertSetting> }>("put", "/settings/alerts", { alerts, rowVersion }),
  dismissAlert: (key: string, fingerprint: string) => axios.post(url("/alerts/dismiss"), { key, fingerprint }).then((r) => r.data),
  setRecordsStart: (month: string, reason: string, rowVersion: number) => send<{ recordsStart: string; hiddenOneTimeExpenses: number }>("put", "/settings/records-start", { month, reason, rowVersion }),
  grantAccess: (userId: number, level: "edit" | "view") => send("put", `/access/${userId}`, { level }),
  revokeAccess: (userId: number) => send("delete", `/access/${userId}`, {}),
};

/** The effect months from a correction_needed refusal (the server sends them under details.effect). */
export const effectFromError = (e: ApiError): EffectMonth[] => {
  const eff = e.details?.effect;
  if (!eff) return [];
  return Array.isArray(eff) ? eff : eff.months || [];
};
