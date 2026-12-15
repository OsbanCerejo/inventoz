// Requests to /returns (docs/returns/RETURNS-PLAN.md). The server decides every request; this file sends them and turns
// refusals into plain words.
import axios from "axios";
import { getApiUrl } from "../config/api";

export interface Option {
  code: string;
  label: string;
}
export interface ConditionOption extends Option {
  goesTo: "restocked" | "held" | "missing";
  needsSku: boolean;
}
export interface Meta {
  channels: Option[];
  conditions: ConditionOption[];
  outcomes: Option[];
  decisions: string[];
  noTrackingReasons: Option[];
  statuses: Option[];
  can: { view: boolean; receive: boolean; decide: boolean };
}
export interface Summary {
  waiting: number;
  beingChecked: number;
  heldLines: number;
  heldUnits: number;
  oldestWaitingAt: string | null;
  oldestHeldAt: string | null;
}
export interface Product {
  sku: string;
  alternativeSku: string | null;
  brand: string;
  itemName: string;
  name: string;
  sizeOz: string | null;
  sizeMl: string | null;
  shade: string | null;
  condition: string | null;
  upc: string | null;
  image: string | null;
  quantity: number;
  location: string | null;
  active: boolean;
}
export interface ProductResult {
  exact?: boolean;
  matches: Product[];
  related: Product[];
}
export interface Item {
  id: number;
  packageId: number;
  sku: string | null;
  productName: string | null;
  description: string | null;
  image: string | null;
  quantity: number;
  condition: string;
  conditionLabel: string;
  outcome: "held" | "restocked" | "thrown_away" | "sent_to_market" | "missing";
  outcomeLabel: string;
  stockSku: string | null;
  stockQuantity: number | null;
  decidedAt: string | null;
  decidedByName: string | null;
  decisionNote: string | null;
  splitFromId: number | null;
  createdAt: string;
  createdByName: string | null;
}
export interface HeldItem extends Item {
  stockNow: number | null;
  daysWaiting: number;
  returnNumber: string;
  channel: string;
  channelLabel: string;
  trackingNumber: string | null;
  receivedAt: string;
  packageStatus: string;
}
export interface PackageSummary {
  id: number;
  returnNumber: string;
  trackingNumber: string | null;
  carrier: string | null;
  noTrackingReason: string | null;
  noTrackingLabel: string | null;
  channel: string;
  channelLabel: string;
  orderNumber: string | null;
  buyer: string | null;
  customerReason: string | null;
  notes: string | null;
  status: "waiting" | "open" | "done";
  statusLabel: string;
  receivedAt: string;
  receivedByName: string | null;
  openedAt: string | null;
  openedByName: string | null;
  finishedAt: string | null;
  finishedByName: string | null;
}
export interface ListRow extends PackageSummary {
  lineCount: number;
  units: number;
  heldUnits: number;
  restockedUnits: number;
  missingUnits: number;
}
export interface ListResult {
  page: number;
  pageSize: number;
  total: number;
  rows: ListRow[];
}
export interface ReturnEvent {
  id: number;
  itemId: number | null;
  action: string;
  details: Record<string, unknown> | null;
  at: string;
  userName: string | null;
}
export interface ReturnDetail extends PackageSummary {
  items: Item[];
  events: ReturnEvent[];
}
export interface Match {
  id: number;
  returnNumber: string;
  trackingNumber: string | null;
  status: string;
  statusLabel: string;
  receivedAt: string;
  receivedByName: string | null;
}
export interface ScanResult {
  trackingNumber: string;
  carrier: string | null;
  matches: Match[];
}
export interface PackageInput {
  trackingNumber?: string | null;
  noTrackingReason?: string | null;
  channel?: string;
  orderNumber?: string | null;
  buyer?: string | null;
  customerReason?: string | null;
  notes?: string | null;
  openNow?: boolean;
}
export interface ItemInput {
  sku?: string | null;
  description?: string | null;
  quantity: number;
  condition: string;
}
export interface Decision {
  outcome: string;
  sku?: string | null;
  quantity?: number;
  note?: string | null;
}
export interface ListQuery {
  q?: string;
  status?: string;
  channel?: string;
  from?: string;
  to?: string;
  page?: number;
  sort?: "oldest" | "newest";
}

export interface ApiError {
  status: number | null;
  code: string;
  message: string;
  field?: string;
  details?: { matches?: Match[] };
}

export const toApiError = (error: unknown): ApiError => {
  const e = error as { response?: { status: number; data?: { error?: string; code?: string; field?: string; details?: ApiError["details"] } } };
  if (!e || !e.response) return { status: null, code: "offline", message: "Couldn't reach the server. Check the connection and try again." };
  const d = e.response.data || {};
  const status = e.response.status;
  let message = d.error || "Something went wrong.";
  if (status === 503) message = "Returns is being updated. Try again in a few minutes.";
  if (status === 401) message = "Please sign in again.";
  if (status === 403) message = d.error || "You don't have access to this.";
  return { status, code: d.code || String(status), message, field: d.field, details: d.details };
};

/** A fresh id for one change, so a double click or a retry does it once. */
export const newRequestId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
};

export const returnsApi = {
  meta: async (): Promise<Meta> => (await axios.get<Meta>(getApiUrl("returns/meta"))).data,
  summary: async (): Promise<Summary> => (await axios.get<Summary>(getApiUrl("returns/summary"))).data,
  holdShelf: async (): Promise<HeldItem[]> => (await axios.get<HeldItem[]>(getApiUrl("returns/hold-shelf"))).data,
  products: async (params: { q?: string; relatedTo?: string }): Promise<ProductResult> =>
    (await axios.get<ProductResult>(getApiUrl("returns/products"), { params })).data,
  list: async (params: ListQuery): Promise<ListResult> => (await axios.get<ListResult>(getApiUrl("returns"), { params })).data,
  detail: async (id: number | string): Promise<ReturnDetail> => (await axios.get<ReturnDetail>(getApiUrl(`returns/${id}`))).data,

  scan: async (trackingNumber: string): Promise<ScanResult> =>
    (await axios.post<ScanResult>(getApiUrl("returns/scan"), { trackingNumber })).data,
  create: async (input: PackageInput, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl("returns"), { requestId, return: input })).data,
  update: async (id: number, input: PackageInput, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.patch<ReturnDetail>(getApiUrl(`returns/${id}`), { requestId, return: input })).data,
  open: async (id: number, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/${id}/open`), { requestId })).data,
  addItem: async (id: number, item: ItemInput, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/${id}/items`), { requestId, item })).data,
  removeItem: async (id: number, itemId: number, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.delete<ReturnDetail>(getApiUrl(`returns/${id}/items/${itemId}`), { data: { requestId } })).data,
  finish: async (id: number, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/${id}/finish`), { requestId })).data,
  reopen: async (id: number, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/${id}/reopen`), { requestId })).data,
  decide: async (itemId: number, decision: Decision, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/items/${itemId}/decide`), { requestId, decision })).data,
  undo: async (itemId: number, reason: string, requestId = newRequestId()): Promise<ReturnDetail> =>
    (await axios.post<ReturnDetail>(getApiUrl(`returns/items/${itemId}/undo`), { requestId, reason })).data,
};
