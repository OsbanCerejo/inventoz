// Words and status chips for ledger values.
import type { Status } from "../ui";
import type { DueView, GoodsFilter } from "./ledgerApi";
import type { AgingKey, DueBucket, HoldReason, InvoiceListItem, InvoiceStatus, TransactionStatus, TransactionType, VendorBalance } from "./types";

export const invoiceStatus: Record<InvoiceStatus, Status> = {
  not_scheduled: { tone: "neutral", label: "No schedule yet" },
  no_balance: { tone: "neutral", label: "Nothing owed" },
  unpaid: { tone: "warn", label: "Unpaid" },
  partially_paid: { tone: "info", label: "Partly paid" },
  paid: { tone: "ok", label: "Paid" },
};

/**
 * Where an invoice's goods are, as one pill that moves on: Received (it has a received date), Partly inbound (some
 * lines inbounded), Inbound (every line counted and inbounded). Null before the goods arrive. `receivedOn` is the
 * received date as the screen shows it.
 */
export const arrivalStatus = (i: Pick<InvoiceListItem, "receivedDate" | "inboundStatus">, receivedOn: string): (Status & { title: string }) | null => {
  const arrived = i.receivedDate ? ` Received ${receivedOn}.` : "";
  if (i.inboundStatus === "done") return { tone: "ok", label: "Inbound", title: `Every item is counted and inbounded.${arrived}` };
  if (i.inboundStatus === "partial") return { tone: "warn", label: "Partly inbound", title: `Some items are inbounded, the rest are not yet.${arrived}` };
  if (i.receivedDate) return { tone: "info", label: "Received", title: `Received ${receivedOn}. Not inbounded yet.` };
  return null;
};

/** The invoice list's Goods filter. To inbound holds the Received and Partly inbound pills. */
export const GOODS_FILTERS: Array<{ value: "" | GoodsFilter; label: string }> = [
  { value: "", label: "All goods" },
  { value: "not_received", label: "Not received yet" },
  { value: "to_inbound", label: "Received, to inbound" },
  { value: "inbound", label: "Inbound" },
];

/**
 * The invoice list's views. `due` ones list the invoices behind a box above the list, due soonest first; the ones with
 * `box` are opened from their box, so their tab shows only while they are open.
 */
export const INVOICE_VIEWS: Array<{ value: string; label: string; due?: DueView; box?: true }> = [
  { value: "", label: "All" },
  { value: "open", label: "Open", due: "open", box: true },
  { value: "due_now", label: "Due now", due: "now" },
  { value: "next7", label: "Next 7 days", due: "next7" },
  { value: "later", label: "Later", due: "later", box: true },
  { value: "on_hold", label: "On hold", due: "held", box: true },
  { value: "overdue", label: "Overdue" },
  { value: "unpaid", label: "Unpaid" },
  { value: "partially_paid", label: "Partly paid" },
  { value: "paid", label: "Paid" },
  { value: "not_scheduled", label: "No schedule yet" },
  // Release 5.2 (TT-7): the bill and the items differ once received and checked, and nobody checked it yet.
  { value: "totals_to_check", label: "Totals to check" },
];

/** The Shipping tab's views; `due` and `box` as in INVOICE_VIEWS. */
export const SHIPPING_VIEWS: Array<{ value: string; label: string; due?: DueView; status?: InvoiceStatus; box?: true }> = [
  { value: "", label: "All" },
  { value: "open", label: "Open", due: "open", box: true },
  { value: "due_now", label: "Due now", due: "now" },
  { value: "next7", label: "Next 7 days", due: "next7" },
  { value: "later", label: "Later", due: "later", box: true },
  { value: "paid", label: "Paid", status: "paid" },
  { value: "not_linked", label: "Not linked" },
];

export const BUCKET_LABELS: Record<DueBucket, string> = {
  overdue: "Overdue",
  today: "Due today",
  d7: "Next 7 days",
  d30: "8 to 30 days",
  later: "Later",
  nodate: "No due date yet",
};
export const BUCKETS: DueBucket[] = ["overdue", "today", "d7", "d30", "later", "nodate"];

export const bucketStatus: Record<DueBucket, Status> = {
  overdue: { tone: "bad", label: "Overdue" },
  today: { tone: "warn", label: "Due today" },
  d7: { tone: "warn", label: "Due this week" },
  d30: { tone: "info", label: "Due this month" },
  later: { tone: "neutral", label: "Due later" },
  nodate: { tone: "neutral", label: "No due date" },
};

/**
 * How full a vendor's credit limit is: over it, exactly at it (nothing left, so the next invoice goes over), near it
 * (the server warns from 80%), or null when there is room or no limit.
 */
export const limitStatus = (v: Pick<VendorBalance, "over" | "warn" | "availableCents">): (Status & { tone: "bad" | "warn"; sentence: string }) | null => {
  if (v.over) return { tone: "bad", label: "Over limit", sentence: "Over the credit limit." };
  if (v.availableCents === 0) return { tone: "bad", label: "At limit", sentence: "At the credit limit: no credit is left." };
  if (v.warn) return { tone: "warn", label: "Near limit", sentence: "Near the credit limit." };
  return null;
};

export const AGING_LABELS: Record<AgingKey, string> = {
  current: "Current",
  a30: "1–30 days",
  a60: "31–60 days",
  a90: "61–90 days",
  a90p: "Over 90 days",
  nodate: "No due date",
};

export const TYPE_LABELS: Record<TransactionType, string> = {
  payment: "Payment",
  credit_memo: "Credit",
  refund: "Refund received",
  legacy_settlement: "Earlier payment (Invoice Tracker)",
};

export const transactionStatus: Record<TransactionStatus, Status> = {
  posted: { tone: "ok", label: "Posted" },
  failed: { tone: "bad", label: "Failed" },
  reversed: { tone: "neutral", label: "Reversed" },
};

export const METHODS: Array<{ value: string; label: string }> = [
  { value: "ach", label: "ACH" },
  { value: "wire", label: "Wire" },
  { value: "bank_transfer", label: "Bank transfer" },
  { value: "check", label: "Check" },
  { value: "card", label: "Card" },
  { value: "zelle", label: "Zelle" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];
export const methodLabel = (m: string | null): string => (m ? METHODS.find((x) => x.value === m)?.label ?? m : "—");

export const HOLD_REASONS: Array<{ value: HoldReason; label: string }> = [
  { value: "missing", label: "Goods missing" },
  { value: "damaged", label: "Goods damaged" },
  { value: "price", label: "Price difference" },
  { value: "disputed_total", label: "Total disputed" },
  { value: "pending_credit", label: "Waiting for a credit" },
  { value: "pending_approval", label: "Waiting for approval" },
  { value: "other", label: "Other" },
];
export const holdReasonLabel = (r: string): string => HOLD_REASONS.find((x) => x.value === r)?.label ?? r;

/** Credit categories seeded by the ledger migration (creditCategories). */
export const CREDIT_CATEGORIES: Array<{ value: string; label: string }> = [
  { value: "rebate", label: "Rebate" },
  { value: "allowance", label: "Allowance" },
  { value: "damaged_goods", label: "Damaged goods" },
  { value: "shortage", label: "Shortage" },
  { value: "pricing_error", label: "Pricing error" },
  { value: "freight", label: "Freight" },
  { value: "returns", label: "Returns" },
  { value: "goodwill", label: "Goodwill" },
  { value: "other", label: "Other" },
];
export const categoryLabel = (c: string | null): string => (c ? CREDIT_CATEGORIES.find((x) => x.value === c)?.label ?? c : "—");

export const TERMS_SOURCE: Record<string, string> = {
  vendor_default: "the vendor's terms",
  invoice_override: "terms set for this invoice",
  // A due date typed on the invoice: in Purchasing, or earlier in the Invoice Tracker.
  legacy_due_date: "the due date on the invoice",
  none: "no terms on file",
};

export const STATEMENT_KINDS: Record<string, string> = {
  invoice: "Invoice",
  payment: "Payment",
  payment_failed: "Payment failed",
  payment_reversed: "Payment reversed",
  credit: "Credit",
  credit_reversed: "Credit reversed",
  refund_received: "Refund received",
  // Release 3 (R3-5): a refund undone; the money is owed to you again as credit.
  refund_reversed: "Refund undone",
  legacy_settlement: "Earlier payment",
  legacy_settlement_reversed: "Earlier payment cancelled",
  // Decision R2-3: the part of a payment or credit that went to invoices archived since; added back so the
  // statement ends at what is owed while the payment keeps its full amount.
  applied_to_archived: "Part applied to archived invoices",
  // Release 5.1: the same for invoices entered before Dec 8 while old data is hidden.
  applied_to_old: "Part applied to old invoices (hidden)",
};
