// Shapes of the ledger's answers (backend/modules/purchasing/ledger/queries.js). Money is always integer cents.
import type { Terms } from "../vendors/types";
import type { OldDataScope } from "../shared/oldData";

/** Release 5.1: scoped answers say whether old data is left out; rows say whether they are old (when known). */
export interface OldDataAware {
  oldData?: OldDataScope;
}

export type InvoiceStatus = "not_scheduled" | "no_balance" | "unpaid" | "partially_paid" | "paid";
export type DueBucket = "overdue" | "today" | "d7" | "d30" | "later" | "nodate";
export type AgingKey = "current" | "a30" | "a60" | "a90" | "a90p" | "nodate";
export type TransactionType = "payment" | "credit_memo" | "refund" | "legacy_settlement";
export type TransactionStatus = "posted" | "failed" | "reversed";
export type HoldReason = "missing" | "damaged" | "price" | "disputed_total" | "pending_credit" | "pending_approval" | "other";

/** What is due on one invoice and when, for the invoice list. Amounts on hold are left out: they are never due. */
export interface InvoiceDue {
  /** Overdue or due today; lateCents of it was due before today. */
  nowCents: number;
  lateCents: number;
  /** The earliest due date in nowCents. */
  since: string | null;
  /** The part of nowCents that is due because it doesn't fit in the vendor's credit limit. */
  overLimitCents: number;
  /** The next amount to fall due; without a date, dueNote says what it waits for. */
  next: { cents: number; dueDate: string | null; dueNote: string | null } | null;
  moreCount: number;
  moreCents: number;
  next7Cents: number;
  /** More than 7 days away; noDateCents of it has no due date yet. */
  laterCents: number;
  noDateCents: number;
}

/** The boxes above the invoice list. openCents = dueNowCents + next7Cents + laterCents + heldCents. */
export interface DueSummary {
  openInvoices: number;
  openCents: number;
  dueNowCents: number;
  lateCents: number;
  next7Cents: number;
  laterCents: number;
  noDateCents: number;
  heldCents: number;
}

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
  /** Why what is open has no due date yet, e.g. "Waiting for received date". */
  nextDueNote?: string | null;
  /** Null when nothing can be due (no schedule, or archived). */
  due?: InvoiceDue | null;
  /** The part of appliedCents that is credits. */
  creditedCents?: number;
  status: InvoiceStatus;
  projectedPaymentStatus: string | null;
  balanceUnconfirmed: boolean;
  /** Release 5.2: the bill and the items differ, the shipment is received and checked, and nobody checked it yet. */
  totalsToCheck?: boolean;
  /** Dec 16: a shipper's bill: the invoices it is for, empty when it isn't linked. Null on every other invoice. */
  shippingFor?: ShippingFor[] | null;
  /** Dec 17: how it was last paid (in the Shipping list only). */
  lastPayment?: { transactionId: number; number: string; method: string | null; date: string } | null;
  old?: boolean;
}

/** Dec 16: an invoice a shipper's bill is for, with its part of the bill. */
export interface ShippingFor {
  invoiceId: number;
  invoiceNumber: string;
  vendorName: string | null;
  amountCents: number;
}

/** Shipping on the vendor's own bill: its goods and shipping apart. */
export interface ShippingOnBill {
  goodsCents: number;
  goodsPaidCents: number;
  goodsOpenCents: number;
  shippingCents: number;
  shippingPaidCents: number;
  shippingOpenCents: number;
}

/** Shipping by someone else: that shipper's own bill, with this invoice's part of it. */
export interface ShippingByOther {
  billId: number;
  billNumber: string;
  vendorId: number;
  vendorName: string;
  vendorCode: string | null;
  shareCents: number;
  sharePaidCents: number;
  /** The whole bill: what it is for and what is open of it. */
  totalCents: number;
  openCents: number;
  payableNowCents: number;
  overdue: boolean;
  dueDate: string | null;
  note: string | null;
  payments: Array<{ transactionId: number; number: string; method: string | null; date: string; amountCents: number }>;
  otherInvoices: ShippingFor[];
}

export interface InvoiceShipping {
  /** On a shipper's bill: the invoices it is for, empty when it isn't linked (then the rest is empty). Null on every other invoice. */
  forInvoices: ShippingFor[] | null;
  onBill: ShippingOnBill | null;
  others: ShippingByOther[];
}

/**
 * Release 5.2: how the bill's total stands against the items (items + shipping + other charges).
 * none: no total typed (items are the total); items_to_add / items_over: they differ, not received and checked yet;
 * to_check: they differ once received and checked (the alert); checked: someone left that difference, with a reason.
 */
export type BillTotalState = "none" | "matches" | "items_to_add" | "items_over" | "to_check" | "checked";

export type BillTotalEvent =
  | { kind: "set"; at: string; byName: string | null; reason: string | null; fromCents: number | null; toCents: number }
  | { kind: "checked"; at: string; byName: string | null; reason: string | null; billCents: number; itemsCents: number };

export interface BillTotal {
  billCents: number | null;
  itemsCents: number;
  /** Items minus the bill; negative when items are still to add. Null with no bill total. */
  differenceCents: number | null;
  received: boolean;
  state: BillTotalState;
  checked: { reason: string; byName: string | null; at: string } | null;
  /** Newest first. */
  history: BillTotalEvent[];
}

export interface InvoiceList extends OldDataAware {
  asOf: string;
  page: number;
  pageSize: number;
  total: number;
  totals: { openCents: number; heldCents: number; overdueCents: number };
  /** The same whichever view is picked; it follows the vendor, the search and the filters. */
  summary?: DueSummary;
  items: InvoiceListItem[];
  /** While old data is hidden: how many old invoices the search also matched. */
  hiddenOld?: number;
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
  /** FB-013: undone by a move to this invoice. */
  movedTo?: MovedInvoice;
  /** FB-013: made by a move from this invoice. */
  movedFrom?: MovedInvoice;
  /** Dec 16: a payment for the shipping on this invoice's own bill ("Pay shipping"). */
  shipping?: boolean;
}

export interface MovedInvoice {
  invoiceId: number;
  invoiceNumber: string;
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

export interface InvoiceDetail extends OldDataAware {
  invoiceId: number;
  old?: boolean;
  vendorId: number | null;
  vendorName: string | null;
  /** The vendor master's code (V00012), for forms that preselect this vendor. */
  vendorCode?: string | null;
  invoiceNumber: string;
  orderDate: string | null;
  receivedDate?: string | null;
  isArchived: boolean;
  /** Release 5.2: the bill's total against the items (null before the release's migration). */
  billTotal?: BillTotal | null;
  shipping?: InvoiceShipping;
  migrated?: boolean;
  balanceUnconfirmed?: boolean;
  scheduled: boolean;
  termsSource?: string;
  terms?: Terms | null;
  termsLabel?: string;
  totalCents: number;
  scheduledCents?: number;
  /** Differences kept out of what is owed (decision R2-5): the schedule follows total − kept. */
  keptCents?: number;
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
  keptDifferences?: KeptDifference[];
  /** Decision R2-4: not scheduled yet, and the typed due date and the vendor's terms differ; someone chooses. */
  dueDateChoice?: DueDateChoice | null;
  items?: Array<{
    sku: string | null;
    itemName: string | null;
    quantity: number;
    unitPriceCents?: number;
    lineTotalCents?: number;
    /** Added later with the Invoice Tracker's retroactive items button. */
    addedLater?: boolean;
    addedLaterAt?: string | null;
  }>;
}

/** The two due dates to choose between (decision R2-4). */
export interface DueDateChoice {
  typedDueDate: string;
  termsLabel: string;
  termsDueDates: Array<{ kind: string; dueDate: string | null; dueNote: string | null }>;
}

/** A decision on a changed total: the difference was kept out of what is owed (decision R2-5). */
export interface KeptDifference {
  id: number;
  amountCents: number;
  invoiceTotalCents: number;
  scheduledCents: number;
  reason: string;
  status: "active" | "cancelled";
  createdAt: string;
  createdByName: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelledByName: string | null;
}

/** An item added later and what happened to its stock (receiving, decision R2-5). */
export interface LaterItem {
  rowId: number;
  sku: string;
  itemName: string;
  expectedQty: number;
  unitPriceCents?: number;
  addedAt: string;
  /** stock_added_on_receipt: its receipt added the stock (an invoice that adds stock, before Release 5). */
  state: "waiting" | "nothing_received" | "not_in_stock" | "stock_added" | "stock_added_on_receipt";
  receivedQty: number | null;
  receivedAt: string | null;
  stockAddedQty: number | null;
  stockAddedAt: string | null;
  stockAddedByName: string | null;
  stockNow: number | null;
}

export interface LaterItems {
  invoiceId: number;
  recordOnly: boolean;
  rows: LaterItem[];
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
  old?: boolean;
}

export interface TransactionList extends OldDataAware {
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
  movedTo?: MovedInvoice;
  movedFrom?: MovedInvoice;
}

export interface TransactionDetail extends Transaction, OldDataAware {
  applications: TransactionApplication[];
  links: Array<{ targetType: string; targetId: string; amountCents: number | null; note: string | null }>;
  /** A refund: the number of the payment or credit it came from. */
  refundOfNumber?: string | null;
  /** A payment or credit: its refunds, undone ones too (Release 3, R3-5). */
  refunds?: Array<{ id: number; number: string; amountCents: number; status: TransactionStatus; date: string; reversedOn: string | null }>;
}

export interface DuePick {
  invoiceId: number;
  invoiceNumber: string;
  obligationId: number;
  dueDate: string | null;
  openCents: number;
}

export interface VendorBalance extends OldDataAware {
  /** Dec 17: every invoice of theirs is a shipping invoice, so they are listed in Shipping (on the vendor's own page only). */
  shipsOnly?: boolean;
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
  /** Release 5.5 Part B: what the credit-limit rule made due on order dates (it doesn't fit in the limit). */
  overLimitCents?: number;
  utilizationPct: number | null;
  availableCents: number | null;
  warn: boolean;
  over: boolean;
  lastConfirmedCredit: { availableCreditCents: number; confirmedOn: string; ageDays?: number | null; source?: string | null } | null;
  nextDue: DuePick | null;
  oldestOverdue: DuePick | null;
  openInvoices: number;
}

/** One column of "What to pay each week": its amount and each vendor's part, largest first. */
export interface PayPart {
  cents: number;
  vendors: Array<{ vendorId: number; cents: number }>;
}

/**
 * What to pay each week. overdue + weeks + later + noDateCents + heldCents = outstanding. Weeks run Monday to Sunday;
 * the first starts today.
 */
export interface PayWeeks {
  overdue: PayPart;
  weeks: Array<PayPart & { from: string; to: string }>;
  later: PayPart;
  noDateCents: number;
  heldCents: number;
}

export interface Dashboard extends OldDataAware {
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
  payWeeks?: PayWeeks;
  /** Release 5.2: invoices whose bill and items differ once received and checked, not checked yet. */
  totalsToCheck?: number;
  /** Dec 17: what is owed to shippers. It isn't in any other figure here. dueNowCents has the late ones in it. */
  shipping?: { openCents: number; dueNowCents: number; overdueCents: number; openInvoices: number };
  vendors: VendorBalance[];
}

export interface AgingReport extends OldDataAware {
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

/** One night of the nightly integrity check (Release 2 part 8). */
export interface NightlyRun {
  id: number;
  runDate: string;
  ranAt: string;
  durationMs: number;
  result: "passed" | "failed" | "error";
  checks: Array<{ key: number; name: string; ok: boolean; detail: string }>;
  failedKeys: number[];
  /** Invoices whose total changed and wait for a decision: counted, not a failure. */
  waitingCount: number;
  waiting: Array<{ invoiceId: number; invoiceNumber: string; differenceCents: number }>;
  errorMessage: string | null;
}

export interface NightlyChecks {
  today: string;
  latest: NightlyRun | null;
  /** First night of the current run of nights that did not pass; null when the latest passed. */
  failingSince: string | null;
  daysSinceLatest: number | null;
  /** The latest run is two or more days old: the job has stopped. */
  stale: boolean;
  runs: NightlyRun[];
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

export interface Statement extends OldDataAware {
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
