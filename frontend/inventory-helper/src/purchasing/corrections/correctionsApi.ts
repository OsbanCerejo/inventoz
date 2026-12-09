// Release 5.3: Corrections (/api/purchasing/corrections), fixing a line entered under the wrong SKU once its invoice's
// lines are locked. Admins only (decision SC-2): the server checks the area's flag and the admin role on every request.
import { get, post, qs, withKey } from "../http";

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
  role: "wrong" | "right";
  sku: string;
  stockBefore: number | null;
  stockAfter: number | null;
  averageBefore: number | null;
  averageAfter: number | null;
}

export interface CorrectionResult {
  invoiceId: number;
  invoiceNumber: string;
  rowId: number;
  fromSku: string;
  toSku: string;
  toProductName: string | null;
  status: LineStatus;
  receivedQty: number | null;
  stockMoved: number;
  products: ProductChange[];
  records: { invoiceLines: number; receivingLines: number; stockIn: number; priceHistory: number };
  negative: { sku: string; before: number; after: number } | null;
  replayed?: boolean;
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
  receivedQty: number | null;
  stockMoved: number;
  reason: string | null;
}

export interface CorrectionBody {
  invoiceId: number;
  rowId: number;
  /** The SKU the line had when the page showed it: refused if it changed since. */
  fromSku: string;
  sku: string;
}

export const correctionsApi = {
  find: (q: string, vendorId: number | null) =>
    get<{ invoices: CorrectionInvoiceItem[]; limited: boolean }>(`/corrections/invoices${qs({ q, vendorId })}`),
  invoice: (id: number) => get<CorrectionInvoice>(`/corrections/invoices/${id}`),
  recent: (invoiceId: number | null = null) => get<{ corrections: RecentCorrection[] }>(`/corrections/recent${qs({ invoiceId })}`),
  preview: (body: CorrectionBody) => post<CorrectionResult>("/corrections/preview", body),
  correct: (key: string, body: CorrectionBody & { reason: string; allowNegative: boolean }) => post<CorrectionResult>("/corrections", body, withKey(key)),
};
