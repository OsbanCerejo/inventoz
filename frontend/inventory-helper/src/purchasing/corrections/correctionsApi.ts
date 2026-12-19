// Corrections (/api/purchasing/corrections, Release 5.3): fixing a line entered with the wrong SKU, quantity or price
// once its invoice's lines are locked. Admins only (decision SC-2): the server checks the area's flag and the admin role on every request.
import { get, post, qs, withKey } from "../http";
import type { BillTotalState } from "../ledger/types";
import type { AgreementEditLine } from "../vendors/types";

export type LineStatus = "received" | "counted" | "not_counted";

export interface CorrectionInvoiceItem {
  invoiceId: number;
  invoiceNumber: string;
  vendorId: number | null;
  vendorName: string | null;
  orderDate: string | null;
  receivedDate: string | null;
  inboundStatus: "pending" | "partial" | "done";
  lineCount: number;
  receivedCount: number;
}

export interface CorrectionLine {
  rowId: number;
  sku: string;
  /** The item's name on the invoice line. */
  itemName: string | null;
  /** The product's name in Inventoz (brand and item name), when the product exists. */
  productName: string | null;
  unitPriceCents: number | null;
  expectedQty: number;
  countedQty: number | null;
  receivedQty: number | null;
  /** Why the quantity received differs from the invoice's. */
  differenceReason: string | null;
  status: LineStatus;
  addedLater: boolean;
  /** What this line put into stock; null when that can't be told. */
  stockQty: number | null;
  correctable: boolean;
  whyNot: string | null;
  whyNotCode: "use_edit_invoice" | "line_ambiguous" | "lines_disagree" | "stock_unknown" | null;
}

export interface CorrectionInvoice {
  invoice: {
    invoiceId: number;
    invoiceNumber: string;
    vendorId: number | null;
    vendorName: string | null;
    orderDate: string | null;
    receivedDate: string | null;
    inboundStatus: "pending" | "partial" | "done";
    recordOnly: boolean;
    /** Lines are locked once anything is received; before that, Edit invoice changes them. */
    locked: boolean;
  };
  note: string | null;
  lines: CorrectionLine[];
}

export interface ProductChange {
  /** The same product, or (when the SKU changes) the one entered by mistake and the right one. */
  role: "same" | "wrong" | "right";
  sku: string;
  stockBefore: number | null;
  stockAfter: number | null;
  averageBefore: number | null;
  averageAfter: number | null;
}

export type CorrectedField = "sku" | "invoiceQty" | "receivedQty" | "unitPriceCents";

/** A line's values. Quantity received is null until the line is received. */
export interface LineValues {
  sku: string;
  invoiceQty: number;
  receivedQty: number | null;
  unitPriceCents: number;
  differenceReason: string | null;
}

export interface StockChange {
  sku: string;
  change: number;
}

interface Change {
  before: number | null;
  after: number | null;
}

/** What a corrected quantity or price does to the invoice's money. Payments and credits never move. */
export interface CorrectionMoney {
  /**
   * same: nothing owed changes (a typed bill total decides it); follows: what is owed follows the new total; kept_paid:
   * the invoice is paid and stays paid; undecided: the invoice was already asking about a changed total; no_schedule.
   */
  outcome: "same" | "follows" | "kept_paid" | "undecided" | "no_schedule";
  /** Paid in full before the correction: a higher total is owed only if the admin says so. */
  paidInFull: boolean;
  differenceCents: number;
  paidCents: number;
  totalCents: Change;
  itemsCents: Change;
  openCents: Change;
  /** The bill's total typed on the invoice, if any. */
  billCents: number | null;
  billState: { before: BillTotalState; after: BillTotalState };
  /** The vendor's other invoices whose open amounts or due dates move (the credit-limit rule). */
  otherInvoices: { invoiceId: number; invoiceNumber: string; orderDate: string | null; before: AgreementEditLine[]; after: AgreementEditLine[] }[];
}

export interface CorrectionResult {
  invoiceId: number;
  invoiceNumber: string;
  vendorName: string | null;
  rowId: number;
  changed: CorrectedField[];
  before: LineValues;
  after: LineValues;
  fromSku: string;
  toSku: string;
  toProductName: string | null;
  status: LineStatus;
  /** The line was counted but not received, and has to be counted again. */
  countCleared: boolean;
  /** What the stock changes by, or would have if it weren't left alone. */
  stockChanges: StockChange[];
  stockLeftAlone: boolean;
  products: ProductChange[];
  records: { invoiceLines: number; receivingLines: number; stockIn: number; priceHistory: number };
  negative: { sku: string; before: number; after: number } | null;
  money: CorrectionMoney | null;
  replayed?: boolean;
}

export interface CorrectionPreview extends CorrectionResult {
  /** Stock of these products changed by hand since the line was received: the newest few, and how many. */
  handChanges: { count: number; changes: { sku: string; at: string | null; userName: string | null; before: number; after: number }[] };
}

export interface FieldChange {
  field: CorrectedField;
  from: string | number | null;
  to: string | number | null;
}

export interface RecentCorrection {
  id: number;
  at: string | null;
  userName: string | null;
  invoiceId: number | null;
  invoiceNumber: string | null;
  vendorName: string | null;
  rowId: number | null;
  fromSku: string | null;
  toSku: string | null;
  changes: FieldChange[];
  stockChanges: StockChange[];
  stockLeftAlone: boolean;
  reason: string | null;
}

/** What should change on the line; what is left out stays. */
export interface LineChange {
  sku?: string;
  invoiceQty?: number;
  receivedQty?: number;
  unitPriceCents?: number;
  differenceReason?: string;
}

export interface CorrectionBody extends LineChange {
  invoiceId: number;
  rowId: number;
  /** The values the line had when the page showed it: refused if one changed since. */
  fromSku: string;
  fromInvoiceQty: number | null;
  fromReceivedQty: number | null;
  fromUnitPriceCents: number | null;
  /** false: the stock was already fixed by hand. */
  changeStock: boolean;
  /** A paid invoice whose total goes up: the difference is owed. */
  owed: boolean;
}

export const correctionsApi = {
  find: (q: string, vendorId: number | null) =>
    get<{ invoices: CorrectionInvoiceItem[]; limited: boolean }>(`/corrections/invoices${qs({ q, vendorId })}`),
  invoice: (id: number) => get<CorrectionInvoice>(`/corrections/invoices/${id}`),
  recent: (invoiceId: number | null = null) => get<{ corrections: RecentCorrection[] }>(`/corrections/recent${qs({ invoiceId })}`),
  preview: (body: CorrectionBody) => post<CorrectionPreview>("/corrections/preview", body),
  correct: (key: string, body: CorrectionBody & { reason: string; allowNegative: boolean }) => post<CorrectionResult>("/corrections", body, withKey(key)),
};
