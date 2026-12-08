// Release 5: receiving in Purchasing (/api/purchasing/receiving). The server decides every request: the receiving
// area's flag, the permission "Receiving: receive invoices in Purchasing", and whether receiving is open here yet (its
// opening step). Unit prices and values come only to people who may see costs. Each write answers with the invoice's
// receiving page as it is after the save.
import { get, post, qs, withKey } from "../http";
import type { OldDataScope } from "../shared/oldData";

export type ListStatus = "ready" | "waiting" | "in_progress" | "done";
export type NotReadyReason = "shipment_not_received" | "items_not_checked" | "no_items";
export type LineStatus = "not_started" | "not_counted" | "counted" | "received";

export interface ReceivingAccess {
  /** Receiving is done in Purchasing (the opening step has run). Before, these pages only show it. */
  open: boolean;
  canReceive: boolean;
  canSeeCosts: boolean;
  /** Adding items found later also changes the invoice's lines, so it needs invoice editing too. */
  canAddItems: boolean;
}

export interface ReceivingListItem {
  invoiceId: number;
  vendorId: number | null;
  vendorName: string | null;
  invoiceNumber: string;
  orderDate: string | null;
  receivedDate: string | null;
  inboundStatus: "pending" | "partial" | "done";
  recordOnly: boolean;
  notReadyReasons: NotReadyReason[];
  started: boolean;
  lines: number;
  countedLines: number;
  receivedLines: number;
  laterLines: number;
  differenceLines: number;
  unitsOrdered: number;
  unitsReceived: number;
  completedAt: string | null;
  reopenedAt: string | null;
  /** Release 5.1: entered before the cut-off day (when the server knows it). */
  old?: boolean;
}

export interface ReceivingList {
  status: ListStatus;
  page: number;
  pageSize: number;
  total: number;
  counts: Record<ListStatus, number>;
  items: ReceivingListItem[];
  oldData?: OldDataScope;
  /** While old data is hidden: how many old invoices the search also matched. */
  hiddenOld?: number;
}

export interface ReceivingLine {
  /** null before receiving starts: the line receiving will create. */
  rowId: number | null;
  sku: string;
  itemName: string | null;
  /** "line 1 of 2" when the invoice has the SKU on more than one line. */
  label: string | null;
  status: LineStatus;
  expectedQty: number;
  countedQty: number | null;
  difference: number | null;
  reason: string | null;
  countedByName: string | null;
  countedAt: string | null;
  receivedQty: number | null;
  receivedAt: string | null;
  receivedByName: string | null;
  batchId: number | null;
  addedLater: boolean;
  /** Whether its receipt added stock; null when received before Release 5 recorded it (or not received). */
  stockOnReceipt: boolean | null;
  stockAddedLater: boolean;
  unitPriceCents?: number;
  expectedValueCents?: number;
  receivedValueCents?: number | null;
}

export interface ReceivingView {
  invoice: {
    invoiceId: number;
    vendorId: number | null;
    vendorName: string | null;
    invoiceNumber: string;
    orderDate: string | null;
    receivedDate: string | null;
    shipmentStatus: string;
    itemCheckStatus: string;
    inboundStatus: "pending" | "partial" | "done";
    recordOnly: boolean;
    /** Add to stock or record only can't change once a line is received. */
    choiceLocked: boolean;
    reopenedAt: string | null;
    completedAt: string | null;
    completedByName: string | null;
    updatedAt: string | null;
    old?: boolean;
  };
  /** The receiving lines exist (every edit of the invoice makes them; so does Start receiving). */
  started: boolean;
  ready: boolean;
  notReadyReasons: NotReadyReason[];
  lines: ReceivingLine[];
  summary: {
    lines: number;
    notCounted: number;
    counted: number;
    received: number;
    withDifference: number;
    unitsExpected: number;
    unitsCounted: number;
    unitsReceived: number;
    valueExpectedCents?: number;
    valueReceivedCents?: number;
  };
  receipts: Array<{ batchId: number; receivedAt: string | null; receivedByName: string | null; lines: number; units: number }>;
  access: ReceivingAccess;
  oldData?: OldDataScope;
  result?: Record<string, unknown> & { replayed?: boolean };
}

export interface DifferenceItem {
  rowId: number;
  invoiceId: number;
  vendorId: number | null;
  vendorName: string | null;
  invoiceNumber: string;
  sku: string;
  itemName: string | null;
  expectedQty: number;
  receivedQty: number;
  difference: number;
  reason: string | null;
  addedLater: boolean;
  receivedAt: string | null;
  receivedByName: string | null;
  unitPriceCents?: number;
  differenceValueCents?: number;
  old?: boolean;
}

export interface Differences {
  page: number;
  pageSize: number;
  total: number;
  byReason: Array<{ reason: string; lines: number; unitsShort: number; unitsOver: number }>;
  items: DifferenceItem[];
  oldData?: OldDataScope;
}

export interface LaterItemInput {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

export const receivingApi = {
  status: () => get<ReceivingAccess>("/receiving/status"),
  list: (params: { status: ListStatus; q?: string; vendorId?: number; page?: number; pageSize?: number }) =>
    get<ReceivingList>(`/receiving/invoices${qs(params)}`),
  invoice: (id: number) => get<ReceivingView>(`/receiving/invoices/${id}`),
  start: (id: number, recordOnly: boolean) => post<ReceivingView>(`/receiving/invoices/${id}/start`, { recordOnly }),
  count: (id: number, rowId: number, countedQty: number | string, reason: string | null) =>
    post<ReceivingView>(`/receiving/invoices/${id}/lines/${rowId}/count`, { countedQty, reason }),
  verifyAll: (id: number) => post<ReceivingView>(`/receiving/invoices/${id}/verify-all`),
  receive: (id: number, key: string, rowIds: number[]) => post<ReceivingView>(`/receiving/invoices/${id}/receive`, { rowIds }, withKey(key)),
  addItemsLater: (id: number, key: string, items: LaterItemInput[]) => post<ReceivingView>(`/receiving/invoices/${id}/items-later`, { items }, withKey(key)),
  differences: (params: { vendorId?: number; reason?: string; from?: string; to?: string; page?: number; pageSize?: number }) =>
    get<Differences>(`/receiving/differences${qs(params)}`),
};
