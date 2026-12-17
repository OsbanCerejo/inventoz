// Calls to the ledger routes under /api/purchasing (invoices, payments, credits, refunds, holds, balances,
// dashboard, reports, exports). Every write carries a request id (Idempotency-Key) made once per form.
import axios from "axios";
import { get, post, purchasingUrl, put, qs, withKey } from "../http";
import type {
  AgingReport,
  Allocation,
  Controls,
  Dashboard,
  Hold,
  InvoiceDetail,
  InvoiceList,
  LaterItems,
  NightlyChecks,
  Statement,
  Transaction,
  TransactionDetail,
  TransactionList,
  VendorBalance,
} from "./types";
import type { Terms } from "../vendors/types";

/** CB-7: "this invoice only (vendor asked)", with the reason. Only sent when ticked. */
export interface PinChoice {
  thisInvoiceOnly?: true;
  pinReason?: string;
}

/** Where new money would go for a vendor the credit-limit rule covers (Release 5.5 Part B). */
export type WhereMoneyGoes =
  | { active: false }
  | {
      active: true;
      limitCents: number;
      /** Open invoices the rule covers (entered from Dec 1). Money put on any other stays where it is put. */
      countedInvoiceIds: number[];
      to: { invoiceId: number; invoiceNumber: string; amountCents: number; paidInFull: boolean }[];
      /** What is left after every covered invoice is paid: kept as an advance or credit. */
      leftCents: number;
    };

/** The invoices behind each box: open, now (late or due today), next7, later (or no date yet), held. */
export type DueView = "open" | "now" | "next7" | "later" | "held";
export type GoodsFilter = "not_received" | "to_inbound" | "inbound";

export interface InvoiceQuery {
  vendorId?: number | string;
  status?: string;
  q?: string;
  archived?: "include" | "exclude" | "only";
  overdue?: "true";
  /** Release 5.2: only invoices whose totals are to check. */
  totals?: "to_check";
  /** Where the goods are; to_inbound: received, and not all inbounded yet. */
  goods?: GoodsFilter;
  due?: DueView;
  /** The shippers' invoices: left out (Invoices), or just them (Shipping). */
  shipping?: "exclude" | "only";
  /** With shipping "only": those linked to no invoice. */
  linked?: "no";
  sort?: string;
  direction?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  asOf?: string;
}

export interface PaymentQuery {
  vendorId?: number | string;
  type?: string;
  status?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

type Body = Record<string, unknown>;

export interface ShippingShare {
  invoiceId: number;
  amountCents: number;
}

export interface AddShippingBody {
  vendorId?: number;
  newVendorName?: string;
  /** A similar name is on file, and this is someone else. */
  confirmNewVendor?: boolean;
  /** The shipper's own number; one is made without it. */
  invoiceNumber?: string;
  amountCents: number;
  /** Which invoices it is for, adding up to the amount; empty when it isn't linked. */
  shares: ShippingShare[];
  paid?: { date: string; method?: string };
  dueDate?: string;
  note?: string;
}

export interface VendorTermsPreview {
  invoiceId: number;
  termsLabel: string | null;
  rows: Array<{ kind: string; amountCents: number; dueDate: string | null; dueNote: string | null }>;
  problem: { code: string; message: string } | null;
}

export const ledgerApi = {
  invoices: (query: InvoiceQuery) => get<InvoiceList>(`/invoices${qs({ ...query })}`),
  invoice: (id: number) => get<InvoiceDetail>(`/invoices/${id}`),
  /** `dueDateChoice` answers decision R2-4 when the typed due date and the vendor's terms differ. */
  captureTerms: (id: number, key: string, override?: Terms, dueDateChoice?: "typed" | "terms") =>
    post<Body>(`/invoices/${id}/terms`, { ...(override ? { override } : {}), ...(dueDateChoice ? { dueDateChoice } : {}) }, withKey(key)),
  /** What "Use the vendor's terms" would give the invoice (read only), or why it can't. */
  vendorTermsPreview: (id: number) => get<VendorTermsPreview>(`/invoices/${id}/vendor-terms`),
  /** Puts an invoice on its typed due date (or other one-off terms) onto the vendor's terms; a reason is kept. */
  useVendorTerms: (id: number, key: string, reason: string) => post<Body>(`/invoices/${id}/terms`, { useVendorTerms: true, reason }, withKey(key)),
  reschedule: (id: number, key: string, body: { reason: string; rows: Array<{ amountCents: number; dueDate: string }> }) =>
    post<Body>(`/invoices/${id}/schedule`, body, withKey(key)),
  syncTotal: (id: number, key: string) => post<{ invoiceId: number; changed: boolean; totalCents?: number; reason?: string }>(`/invoices/${id}/sync-total`, {}, withKey(key)),
  syncBasisDate: (id: number, key: string) => post<Body>(`/invoices/${id}/basis-date`, {}, withKey(key)),
  /** Decision R2-5: the changed total is kept out of what is owed. `expectedTotalCents` is the total on screen. */
  keepDifference: (id: number, key: string, body: { expectedTotalCents: number; reason: string }) =>
    post<{ invoiceId: number; keptId: number; differenceCents: number }>(`/invoices/${id}/keep-difference`, body, withKey(key)),
  cancelKeptDifference: (id: number, keptId: number, key: string, body: { reason: string }) =>
    post<Body>(`/invoices/${id}/kept-differences/${keptId}/cancel`, body, withKey(key)),
  /** Items added later to the invoice and their stock (receiving). */
  laterItems: (id: number) => get<LaterItems>(`/receiving/invoices/${id}/later-items`),
  addLaterStock: (id: number, key: string, rowIds: number[]) =>
    post<{ invoiceId: number; rows: Array<{ rowId: number; sku: string; addedQty: number; stockBefore: number; stockAfter: number }> }>(
      `/receiving/invoices/${id}/later-items/add-stock`,
      { rowIds },
      withKey(key)
    ),

  payments: (query: PaymentQuery) => get<TransactionList>(`/payments${qs({ ...query })}`),
  payment: (id: number) => get<TransactionDetail>(`/payments/${id}`),
  recordPayment: (
    key: string,
    body: { vendorId: number; amountCents: number; date?: string; method: string; reference?: string; note?: string; allocations?: Allocation[] } & PinChoice
  ) => post<{ transaction: Transaction; applications: unknown[] }>("/payments", body, withKey(key)),
  allocate: (id: number, key: string, body: { date?: string; allocations: Allocation[] } & PinChoice) => post<Body>(`/payments/${id}/allocations`, body, withKey(key)),
  /** For a vendor the credit-limit rule covers: where a payment or credit of this amount would go, oldest first. */
  whereMoneyGoes: (vendorId: number, amountCents: number) => get<WhereMoneyGoes>(`/credit-limit/vendors/${vendorId}/where${qs({ amountCents })}`),
  reverse: (id: number, key: string, body: { mode: "failed" | "reversed"; reason: string; date?: string }) =>
    post<{ transaction: Transaction }>(`/payments/${id}/reverse`, body, withKey(key)),
  unapply: (applicationId: number, key: string, body: { mode: "effective_today" | "correct_history"; reason: string }) =>
    post<Body>(`/applications/${applicationId}/reverse`, body, withKey(key)),
  /** "Mark paid" (FB-012): one payment for everything open on the invoice, dated today. */
  markPaid: (invoiceId: number, key: string, body: { method?: string; reference?: string }) =>
    post<{ transaction: Transaction; applications: unknown[] }>(`/invoices/${invoiceId}/mark-paid`, body, withKey(key)),
  /** "Pay shipping" (Dec 16): a payment for the shipping on this invoice's own bill. */
  payShipping: (invoiceId: number, key: string, body: { amountCents: number; date: string; method: string; reference?: string; note?: string }) =>
    post<{ transaction: Transaction }>(`/invoices/${invoiceId}/pay-shipping`, body, withKey(key)),
  /** Who shipped before, the latest first, with how each was last paid. */
  shippers: () => get<{ items: Array<{ id: number; name: string; vendorCode: string; lastMethod: string | null }> }>("/shipping/shippers"),
  /** "Add shipping", "New shipping invoice": a shipper's charge, for one or more invoices or none, paid already or to pay later. */
  addShipping: (key: string, body: AddShippingBody) =>
    post<{ billId: number; billNumber: string; vendorName: string; paymentNumber: string | null }>("/shipping", body, withKey(key)),
  /** "Link invoices": which invoices a shipping invoice is for, all of them; `was` is what the form showed. */
  linkShipping: (billId: number, key: string, body: { shares: ShippingShare[]; was: ShippingShare[] }) =>
    put<{ billId: number; shares: ShippingShare[] }>(`/shipping/${billId}/links`, body, withKey(key)),
  /** Takes a shipper's charge off: its payment is cancelled too. */
  removeShipping: (billId: number, key: string, reason: string) =>
    post<{ billId: number; cancelledPayments: string[] }>(`/shipping/${billId}/remove`, { reason }, withKey(key)),
  /** Moves what a payment or credit has on one invoice to another invoice of the vendor (FB-013). */
  moveToInvoice: (id: number, key: string, body: { fromInvoiceId: number; toInvoiceId: number; amountCents?: number; reason: string; date?: string }) =>
    post<{ transaction: Transaction; moved: { fromInvoiceNumber: string; toInvoiceNumber: string; amountCents: number; date: string } }>(`/payments/${id}/move`, body, withKey(key)),
  recordCredit: (
    key: string,
    body: { vendorId: number; amountCents: number; date?: string; categoryCode: string; memoNumber?: string; reference?: string; note?: string; allocations?: Allocation[] } & PinChoice
  ) => post<{ transaction: Transaction }>("/credits", body, withKey(key)),
  recordRefund: (key: string, body: { refundOfId: number; amountCents: number; date?: string; method: string; reference?: string; note?: string }) =>
    post<{ transaction: Transaction }>("/refunds", body, withKey(key)),
  placeHold: (key: string, body: { invoiceId: number; obligationId?: number; amountCents?: number; reason: string; notes?: string }) =>
    post<{ hold: Hold }>("/holds", body, withKey(key)),
  releaseHold: (id: number, key: string, body: { reason: string }) => post<{ hold: Hold }>(`/holds/${id}/release`, body, withKey(key)),

  vendorBalance: (vendorId: number) => get<VendorBalance>(`/balances/vendors/${vendorId}`),
  statement: (vendorId: number, from?: string, to?: string) => get<Statement>(`/statements/vendors/${vendorId}${qs({ from, to })}`),
  dashboard: () => get<Dashboard>("/dashboard"),
  aging: (asOf?: string, vendorId?: number | string) => get<AgingReport>(`/reports/aging${qs({ asOf, vendorId })}`),
  controls: () => get<Controls>("/reports/controls"),
  nightlyChecks: (limit?: number) => get<NightlyChecks>(`/reports/controls/nightly${qs({ limit })}`),
  /** CSV exports need the sign-in header, so they are fetched as a file and saved from memory. */
  exportCsv: async (name: "payments" | "open-obligations" | "aging", params: Record<string, string | undefined> = {}): Promise<Blob> => {
    try {
      return (await axios.get<Blob>(purchasingUrl(`/exports/${name}${qs(params)}`), { responseType: "blob" })).data;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response && error.response.data instanceof Blob) {
        try {
          error.response.data = JSON.parse(await error.response.data.text());
        } catch {
          error.response.data = {};
        }
      }
      throw error;
    }
  },
};
