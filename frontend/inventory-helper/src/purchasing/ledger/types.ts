// Shapes of the ledger's answers (backend/modules/purchasing/ledger/queries.js). Money is always integer cents.
import type { Terms } from "../vendors/types";

export type InvoiceStatus = "not_scheduled" | "no_balance" | "unpaid" | "partially_paid" | "paid";
export type DueBucket = "overdue" | "today" | "d7" | "d30" | "later" | "nodate";
export type AgingKey = "current" | "a30" | "a60" | "a90" | "a90p" | "nodate";
export type TransactionType = "payment" | "credit_memo" | "refund" | "legacy_settlement";
export type TransactionStatus = "posted" | "failed" | "reversed";
export type HoldReason = "missing" | "damaged" | "price" | "disputed_total" | "pending_credit" | "pending_approval" | "other";

export interface InvoiceListItem {
  invoiceId: number;
  vendorId: number | null;
  vendorName: string | null;
  invoiceNumber: string;
  orderDate: string | null;
  receivedDate: string | null;
  isArchived: boolean;
  shipmentStatus: string | null;
  inboundStatus: string | null;
  invoiceTrackerPaymentStatus: string | null;
  invoiceTrackerDueBy: string | null;
  scheduled: boolean;
  totalCents: number;
  scheduledCents: number | null;
  needsResync: boolean;
  appliedCents: number;
  openCents: number | null;
  heldCents: number;
  payableNowCents: number | null;
  overdueCents: number;
  nextDueDate: string | null;
  status: InvoiceStatus;
  projectedPaymentStatus: string | null;
  balanceUnconfirmed: boolean;
}

export interface InvoiceList {
  asOf: string;
  page: number;
  pageSize: number;
  total: number;
  totals: { openCents: number; heldCents: number; overdueCents: number };
  items: InvoiceListItem[];
}

export interface Obligation {
  id: number;
  invoiceId: number;
  vendorId: number;
  scheduleVersion: number;
  seq: number;
  kind: string;
  dueDate: string | null;
  dueDateSource: string | null;
  status: string;
  amountCents: number;
  originalAmountCents: number | null;
  splitOn: string | null;
  appliedCents: number;
  openCents: number;
  heldCents: number;
  bucket: DueBucket;
  dueNote: string | null;
}

export interface Hold {
  id: number;
  invoiceId: number;
  vendorId: number;
  obligationId: number | null;
  amountCents: number | null;
  reason: HoldReason;
  notes: string | null;
  status: "active" | "released";
  placedOn: string | null;
  releasedOn: string | null;
  releaseReason: string | null;
}

export interface InvoiceApplication {
  id: number;
  transactionId: number;
  transactionNumber: string;
  transactionType: TransactionType;
  obligationId: number;
  amountCents: number;
  status: "active" | "reversed";
  appliedOn: string | null;
  reversedOn: string | null;
  reversalMode: string | null;
  reversalReason: string | null;
}

export interface LegacyProjection {
  paymentStatus: string;
  paymentDate: string | null;
  paymentDueBy: string | null;
  partialPaymentAmountCents: number | null;
  invoiceTracker?: { paymentStatus: string | null; paymentDate: string | null; paymentDueBy: string | null; partialPaymentAmountCents: number | null };
  differences?: string[];
  writtenToInvoiceTracker: boolean;
}

export interface InvoiceDetail {
  invoiceId: number;
  vendorId: number | null;
  vendorName: string | null;
  invoiceNumber: string;
  orderDate: string | null;
  receivedDate?: string | null;
  isArchived: boolean;
  migrated?: boolean;
  balanceUnconfirmed?: boolean;
  scheduled: boolean;
  termsSource?: string;
  terms?: Terms | null;
  termsLabel?: string;
  totalCents: number;
  scheduledCents?: number;
  needsResync?: boolean;
  appliedCents?: number;
  appliedByType?: { paymentCents: number; creditCents: number; legacySettlementCents: number };
  openCents?: number;
  heldCents?: number;
  payableNowCents?: number;
  overdueCents?: number;
  status: InvoiceStatus;
  nextDue?: { obligationId: number; dueDate: string | null; openCents: number; dueNote: string | null } | null;
  obligations?: Obligation[];
  holds?: Hold[];
  legacyProjection: LegacyProjection | null;
  invoiceTrackerPaymentStatus?: string | null;
  scheduleHistory?: Array<Omit<Obligation, "appliedCents" | "openCents" | "heldCents" | "bucket" | "dueNote">>;
  applications?: InvoiceApplication[];
  allHolds?: Hold[];
  items?: Array<{ sku: string | null; itemName: string | null; quantity: number; unitPriceCents?: number; lineTotalCents?: number }>;
}

export interface Transaction {
  id: number;
  number: string;
  vendorId: number;
  vendorName?: string | null;
  type: TransactionType;
  status: TransactionStatus;
  amountCents: number;
  appliedCents: number;
  refundedCents: number;
  unappliedCents: number;
  date: string | null;
  method: string | null;
  reference: string | null;
  memoNumber: string | null;
  categoryCode: string | null;
  reason: string | null;
  refundOfId: number | null;
  sourceInvoiceId: number | null;
  isLegacy: boolean;
  failedOn: string | null;
  reversedOn: string | null;
  statusReason: string | null;
}

export interface TransactionList {
  page: number;
  pageSize: number;
  total: number;
  items: Transaction[];
}

export interface TransactionApplication {
  id: number;
  obligationId: number;
  invoiceId: number;
  invoiceNumber: string;
  amountCents: number;
  status: "active" | "reversed";
  appliedOn: string | null;
  reversedOn: string | null;
  reversalMode: string | null;
  reversalReason: string | null;
}

export interface TransactionDetail extends Transaction {
  applications: TransactionApplication[];
  links: Array<{ targetType: string; targetId: string; amountCents: number | null; note: string | null }>;
}

export interface DuePick {
  invoiceId: number;
  invoiceNumber: string;
  obligationId: number;
  dueDate: string | null;
  openCents: number;
}

export interface VendorBalance {
  vendorId: number;
  vendorCode: string;
  vendorName: string;
  asOf: string;
  outstandingCents: number;
  overdueCents: number;
  buckets: Record<DueBucket, number>;
  heldCents: number;
  payableNowCents: number;
  creditsCents: number;
  advancesCents: number;
  netCents: number;
  exposureBasis: "net" | "gross";
  exposureCents: number;
  creditLimitCents: number | null;
  creditLimitAction: string | null;
  creditReviewDue: boolean;
  utilizationPct: number | null;
  availableCents: number | null;
  warn: boolean;
  over: boolean;
  lastConfirmedCredit: { availableCreditCents: number; confirmedOn: string; ageDays?: number | null; source?: string | null } | null;
  nextDue: DuePick | null;
  oldestOverdue: DuePick | null;
  openInvoices: number;
}

export interface Dashboard {
  today: string;
  outstandingCents: number;
  buckets: Record<DueBucket, number>;
  heldCents: number;
  payableNowCents: number;
  overdueHeldCents: number;
  overduePayableCents: number;
  next7DaysCents: number;
  creditsCents: number;
  advancesCents: number;
  netCents: number;
  paidCents: number;
  paidCount: number;
  paidSince: string;
  paidDays: number;
  openInvoices: number;
  vendors: VendorBalance[];
}

export interface AgingReport {
  asOf: string;
  keys: AgingKey[];
  vendors: Array<{ vendorId: number; vendorCode: string | null; vendorName: string | null; buckets: Record<AgingKey, number>; totalCents: number }>;
  totals: Record<AgingKey, number>;
  totalCents: number;
}

export interface Controls {
  today: string;
  ok: boolean;
  checks: Array<{ key: number; name: string; ok: boolean; detail: string }>;
  needsResync: Array<Record<string, unknown>>;
}

export interface StatementLine {
  date: string | null;
  kind: string;
  reference: string | null;
  invoiceId?: number;
  transactionId?: number;
  amountCents: number;
  balanceCents: number;
}

export interface Statement {
  vendorId: number;
  vendorCode: string;
  vendorName: string;
  from: string | null;
  to: string | null;
  openingBalanceCents: number;
  lines: StatementLine[];
  closingBalanceCents: number;
}

export interface Allocation {
  invoiceId?: number;
  obligationId?: number;
  amountCents: number;
}
