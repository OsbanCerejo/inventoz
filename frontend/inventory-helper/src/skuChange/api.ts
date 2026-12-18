// Change SKU (backend routes/SkuChange.js, mounted at /sku-changes): the owner only; the server checks every request.
import axios from "axios";
import { getApiUrl } from "../config/api";
import type { Pair, ShipStationOrder } from "./logic";

export interface CheckedLine extends Pair {
  index: number;
  product: { name: string; stock: number; isActive: boolean } | null;
  error: { code: string; message: string } | null;
}

export interface Count {
  label: string;
  rows: number;
}

export interface PreviewedChange extends Pair {
  counts: Count[];
  total: number;
  keptStickers: number;
  product: { name: string; brand: string | null; stock: number; isActive: boolean };
  typed: { label: string; from: string; to: string }[];
  typedMore: number;
  warnings: string[];
  listings: { name: string; orders: number }[];
}

export interface DoneChange extends Pair {
  id: number;
  counts: Count[];
  keptStickers: number;
}

export interface PastChange extends Pair {
  id: number;
  name: string;
  reason: string;
  by: string | null;
  at: string;
  total: number;
  counts: Count[];
  keptStickers: number;
  lateRows: number;
}

export interface Left extends Pair {
  id: number;
  usedAgain: boolean;
  left: { table: string; label: string | null; column: string; rows: number }[];
  stickers: number;
}

export interface SkuError {
  status: number | null;
  code: string;
  message: string;
}

/** What to show for a failed call. `write`: the answer to a change got lost, so it may have been made. */
export const errorOf = (e: unknown, { write = false } = {}): SkuError => {
  const r = (e as { response?: { status: number; data?: { error?: string; code?: string } } })?.response;
  if (r && r.data?.error) return { status: r.status, code: r.data.code || "", message: r.data.error };
  if (write) return { status: r?.status ?? null, code: "no_answer", message: "The answer didn't arrive, so the change may have been made. Click again: it is never made twice." };
  return { status: r?.status ?? null, code: "no_answer", message: "The server could not be reached. Try again." };
};

const url = (path = "") => getApiUrl(`sku-changes${path}`);

export const api = {
  past: async () => (await axios.get<{ changes: PastChange[] }>(url())).data.changes,
  check: async (changes: Pair[]) => (await axios.post<{ lines: CheckedLine[]; groups: number[][] }>(url("/check"), { changes })).data,
  preview: async (changes: Pair[]) => (await axios.post<{ changes: PreviewedChange[] }>(url("/preview"), { changes })).data.changes,
  change: async (body: { changes: Pair[]; reason: string; stepsDone: boolean; requestId: string }) =>
    (await axios.post<{ replayed: boolean; changes: DoneChange[] }>(url(), body)).data.changes,
  left: async (id: number) => (await axios.get<Left>(url(`/${id}/left`))).data,
  /** Marketplace orders waiting to be approved, the same list as the Marketplace Orders page. */
  waitingOrders: async () => (await axios.get<{ orders?: ShipStationOrder[] }>(getApiUrl("orders/allOrders"))).data.orders || [],
  labelData: async (sku: string) => {
    const [product, details] = await Promise.all([
      axios.get(getApiUrl(`products/byId/${encodeURIComponent(sku)}?nocache=${Date.now()}`)).then((r) => r.data),
      axios
        .get(getApiUrl("productDetails/bySku"), { params: { sku } })
        .then((r) => r.data)
        .catch(() => ({})),
    ]);
    return { product, details };
  },
};
