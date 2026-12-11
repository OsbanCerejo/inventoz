// Calls behind the Settings page: the owner's switches for each Purchasing area (admin only on the server), the
// users list for named audiences, and a read-only check of whether bank details can work on this server.
import axios from "axios";
import { getApiUrl } from "../../config/api";
import { get, put, toApiError } from "../http";
import { vendorApi } from "../vendors/vendorApi";

export type Mode = "off" | "read" | "write";
export type Audience = "admins" | "named" | "permitted";
export type Owner = "legacy_route" | "service" | "none";

export interface Flag {
  area: string;
  mode: Mode;
  audience: Audience;
  namedUserIds: number[];
  updatedBy: number | null;
  updatedAt: string | null;
  /** The last recorded change with its reason, when the server reports it (not yet: see the hand-off notes). */
  lastChange?: { reason: string | null; userId: number | null; at: string | null } | null;
}

export interface AuthorityRow {
  writeType: string;
  owner: Owner;
  stage: string | null;
  approvalRef: string | null;
  firstNewRecordAt: string | null;
  changedBy: number | null;
  changedAt: string | null;
}

/** Release 5.1 "Show old data": one system-wide setting. show = false hides what was entered before `before`. */
export interface OldDataSetting {
  show: boolean;
  before: string;
  lastChange: { reason: string | null; userId: number | null; at: string | null } | null;
}

/** Release 5.5 Part B: "Credit limit decides what is due". installed is false before migration 150. */
export interface CreditLimitRule {
  installed: boolean;
  on: boolean;
  lastChange: { reason: string | null; userId: number | null; at: string | null } | null;
}

/** What switching on did, per vendor: money put onto the oldest invoices, and invoices given new dates. */
export interface CreditLimitRuleChange {
  before: { on: boolean };
  after: { on: boolean };
  vendors: {
    vendorId: number;
    applied: { transactionId: number; number: string; to: { invoiceId: number; invoiceNumber: string; amountCents: number }[] }[];
    changed: { invoiceId: number; invoiceNumber: string; overCents: number }[];
  }[];
}

export interface SettingsFlags {
  flags: Record<string, Flag>;
  writeAuthority: Record<string, AuthorityRow>;
  /** Missing from a server without Release 5.1. */
  oldData?: OldDataSetting;
  environment: { enabled: boolean; writes: boolean; encryption?: { available: boolean } };
}

export interface AppUser {
  id: number;
  name: string;
  username: string;
  email: string;
  role: string;
  isActive: boolean;
}

export interface FlagChange {
  mode: Mode;
  audience: Audience;
  namedUserIds?: number[];
  reason: string;
}

/** One due line in the credit-limit preview. `over`: the part over the limit, due on the order date. */
export interface PreviewLine {
  dueDate: string | null;
  amountCents: number;
  over: boolean;
}

export type PreviewStatus = "inside" | "over" | "hand_made" | "line_hold" | "paid_by_money";

export interface PreviewInvoice {
  invoiceId: number;
  invoiceNumber: string;
  orderDate: string | null;
  enteredOn: string | null;
  openCents: number;
  inBucketCents: number;
  overCents: number;
  /** Left alone (changed by hand, or a hold on one line): how much wouldn't have fit. */
  wouldBeOverCents?: number;
  moneyOnCents: number;
  status: PreviewStatus;
  changes: boolean;
  before: PreviewLine[];
  after: PreviewLine[];
}

export interface PreviewMoney {
  transactionId: number;
  number: string | null;
  type: "payment" | "credit_memo";
  date: string;
  freeCents: number;
  leftCents: number;
  to: Array<{ invoiceId: number; invoiceNumber: string; amountCents: number }>;
}

export interface PreviewVendor {
  vendorId: number;
  vendorCode: string;
  vendorName: string;
  limitCents: number;
  unpaidBeforeCents: number;
  unpaidAfterCents: number;
  inBucketCents: number;
  overCents: number;
  leftAloneOverCents: number;
  availableCents: number;
  dueByTodayBeforeCents: number;
  dueByTodayAfterCents: number;
  lateFromDayOneCents: number;
  moneyToApply: PreviewMoney[];
  moneyLeftCents: number;
  notCounted: { invoices: number; openCents: number };
  vendorSaid: { availableCreditCents: number; confirmedOn: string; ageDays: number; source: string | null; differsByCents: number } | null;
  invoices: PreviewInvoice[];
  changedInvoices: number;
}

/** What the credit-limit rule would change if it were switched on (read only). */
export interface CreditLimitPreview {
  asOf: string;
  countFrom: string;
  vendors: PreviewVendor[];
}

/** Whether vendor bank details can be read and saved here: "missing" when the server has no encryption key. */
export type KeyState = "available" | "missing" | "unknown";

export const settingsApi = {
  flags: () => get<SettingsFlags>("/settings/flags"),
  setFlag: (area: string, change: FlagChange) =>
    put<{ area: string; before: Omit<Flag, "area" | "updatedBy" | "updatedAt">; after: Omit<Flag, "area" | "updatedBy" | "updatedAt"> }>(
      `/settings/flags/${encodeURIComponent(area)}`,
      change
    ),
  setOldData: (change: { show: boolean; reason: string }) =>
    put<{ before: { show: boolean; before: string }; after: { show: boolean; before: string } }>("/settings/old-data", change),
  users: async (): Promise<AppUser[]> => (await axios.get<AppUser[]>(getApiUrl("/api/users"))).data,
  creditLimitPreview: () => get<CreditLimitPreview>("/settings/credit-limit-preview"),
  /** Release 5.5 Part B: the switch "Credit limit decides what is due". */
  creditLimitRule: () => get<CreditLimitRule>("/settings/credit-limit-rule"),
  setCreditLimitRule: (change: { on: boolean; reason: string }) => put<CreditLimitRuleChange>("/settings/credit-limit-rule", change),
  /**
   * The server only says the key is missing when a bank-details request is made (503 encryption_unavailable), and
   * only while Vendors and bank details are on for this user. Reads one vendor's masked list; nothing is revealed
   * or recorded. "unknown" when there is no vendor to ask about or the answer says nothing about the key.
   */
  bankingKey: async (): Promise<KeyState> => {
    const list = await vendorApi.list({ status: "all", pageSize: 1 });
    if (!list.items.length) return "unknown";
    try {
      await vendorApi.bankAccounts(list.items[0].id);
      return "available";
    } catch (error) {
      return toApiError(error).code === "encryption_unavailable" ? "missing" : "unknown";
    }
  },
};
