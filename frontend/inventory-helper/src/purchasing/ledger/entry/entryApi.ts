// Release 4: adding, editing, archiving and restoring invoices in Purchasing (/api/purchasing/invoice-entry and
// /api/purchasing/invoices). Money is whole cents. An edit sends only what changed, with the save stamp the form
// loaded (expectedUpdatedAt), so a change made meanwhile is never overwritten.
import { get, post, put } from "../../http";
import { documentApi } from "../../vendors/vendorApi";
import type { DocumentList } from "../../vendors/types";
import type { BillTotal } from "../types";

export interface EntryStatus {
  /** Invoice entry is open in Purchasing (the opening step has run). */
  open: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canArchive: boolean;
}

export interface EntryLine {
  sku: string;
  itemName: string | null;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
  addedLater: boolean;
}

/** The fields locked once receiving has started (decision R4-4). */
export type LockedField = "vendor" | "items" | "shipmentStatus" | "itemCheckStatus";
/** The kinds of file an invoice's Files panel adds. The Invoice Tracker shows only the first two. */
export type InvoiceFileKind = "vendor_invoice" | "payment_proof" | "packing_slip";

export interface EntryInvoice {
  id: number;
  vendorId: number | null;
  vendorName: string | null;
  vendorStatus: string | null;
  invoiceNumber: string;
  orderDate: string | null;
  shipmentStatus: string;
  itemCheckStatus: string;
  inboundStatus: string;
  receivingStarted: boolean;
  receivedDate: string | null;
  trackingInfo: string | null;
  notes: string | null;
  shippingCents: number;
  miscellaneousCents: number;
  itemsCents: number;
  /** What the items add up to, with shipping and other charges. */
  totalCents: number;
  /** Release 5.2: the bill's total typed for the invoice (what it is for); null when none was typed. */
  billTotalCents: number | null;
  typedDueDate: string | null;
  isArchived: boolean;
  archivedAt: string | null;
  updatedAt: string;
  lockedFields: LockedField[];
  lines: EntryLine[];
}

export interface EntryBody {
  vendorId?: number;
  invoiceNumber?: string;
  /** Adding only (Dec 12): the vendor gave no invoice number; the server makes NONUM-<order date>, -2, -3… */
  noInvoiceNumber?: boolean;
  orderDate?: string;
  dueDate?: string | null;
  shipmentStatus?: string;
  itemCheckStatus?: string;
  receivedDate?: string | null;
  trackingInfo?: string | null;
  notes?: string | null;
  shippingCents?: number;
  miscellaneousCents?: number;
  lines?: Array<{ sku: string; quantity: number; unitPriceCents: number }>;
  /** Release 5.2: the bill's total in cents (required on a new invoice); a change needs billTotalReason. */
  billTotalCents?: number;
  billTotalReason?: string;
  expectedUpdatedAt?: string;
  /** New invoices only: which due date the schedule uses when the typed one and the vendor's terms differ (R2-4). */
  dueDateChoice?: "typed" | "terms";
}

export const SHIPMENT_STATUSES = [
  { value: "order_placed", label: "Ordered" },
  { value: "shipped", label: "Shipped" },
  { value: "received", label: "Received" },
];

export const ITEM_CHECK_STATUSES = [
  { value: "not_checked", label: "Not checked" },
  { value: "working_on_it", label: "Working on it" },
  { value: "verified", label: "Verified" },
  { value: "missing_items", label: "Missing items" },
];

export const entryApi = {
  status: () => get<EntryStatus>("/invoice-entry"),
  invoice: (id: number) => get<EntryInvoice>(`/invoices/${id}/entry`),
  create: (body: EntryBody) => post<{ invoice: EntryInvoice }>("/invoices", body),
  update: (id: number, body: EntryBody) => put<{ invoice: EntryInvoice }>(`/invoices/${id}`, body),
  archive: (id: number, body: { expectedUpdatedAt: string; reason?: string }) => post<{ invoice: EntryInvoice }>(`/invoices/${id}/archive`, body),
  restore: (id: number, body: { expectedUpdatedAt: string }) => post<{ invoice: EntryInvoice }>(`/invoices/${id}/restore`, body),
  /** Release 5.2 (TT-5): leave a difference between the bill and the items as it is, for the amounts shown, with a reason. */
  checkTotals: (id: number, body: { reason: string; billCents: number; itemsCents: number }) =>
    post<{ billTotal: BillTotal | null }>(`/invoices/${id}/total-check`, body),
  /** The invoice's files in private storage (its invoice file and payment proofs). */
  files: (id: number) => get<DocumentList>(`/documents?ownerType=invoice&ownerId=${id}`),
  uploadFile: (id: number, file: File, kind: InvoiceFileKind, onProgress?: (fraction: number) => void) =>
    documentApi.upload({ file, ownerType: "invoice", ownerId: id, kind }, onProgress),
};
