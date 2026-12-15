// Returns: plain helpers shared by the screens (dates, names, the history in words, loading the lists).
import { useEffect, useState } from "react";
import { returnsApi, toApiError, type ApiError, type Item, type Meta, type Product, type ReturnEvent } from "./api";

export const fmtDate = (ts: string | null | undefined) =>
  ts ? new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
export const fmtDateTime = (ts: string | null | undefined) =>
  ts ? new Date(ts).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";
export const daysSince = (ts: string | null | undefined) => (ts ? Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 86400000)) : 0);
export const waitedText = (days: number) => (days === 0 ? "today" : days === 1 ? "1 day" : `${days} days`);

export const productLine = (p: Product) => `${p.name}${p.condition ? ` (${p.condition})` : ""}`;

/** The item's name as staff see it: the product, or what was written for an unknown or wrong item. */
export const itemName = (i: Pick<Item, "productName" | "description" | "sku">) => i.productName || i.description || i.sku || "Item";

/** The lists and what this person may do (loaded each time a Returns screen opens, so it follows who is signed in). */
export const useMeta = () => {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  useEffect(() => {
    let live = true;
    returnsApi
      .meta()
      .then((m) => live && setMeta(m))
      .catch((e) => live && setError(toApiError(e)));
    return () => {
      live = false;
    };
  }, []);
  return { meta, error };
};

const label = (list: { code: string; label: string }[], code: unknown) => (list.find((x) => x.code === code) || { label: String(code ?? "") }).label;

const stockText = (s: unknown) => {
  const st = s as { sku?: string; before?: number; after?: number } | null;
  return st && st.sku ? ` (stock of ${st.sku}: ${st.before} → ${st.after})` : "";
};

/** One line of a return's history, in plain words. */
export const eventText = (e: ReturnEvent, meta: Meta): string => {
  const d = (e.details || {}) as Record<string, unknown>;
  const what = (d.sku as string) || (d.description as string) || "item";
  switch (e.action) {
    case "received":
      return d.trackingNumber ? `Received, tracking ${d.trackingNumber}` : `Received without a tracking number (${label(meta.noTrackingReasons, d.noTrackingReason)})`;
    case "opened":
      return "Box opened";
    case "item_added":
      return `Added ${d.quantity} × ${what}, ${label(meta.conditions, d.condition)}: ${label(meta.outcomes, d.outcome)}${stockText(d.stock)}`;
    case "item_removed":
      return `Removed ${d.quantity} × ${what} (added by mistake)${stockText(d.stock)}`;
    case "details_changed": {
      const changes = (d.changes || {}) as Record<string, { from: unknown; to: unknown }>;
      return `Details changed: ${Object.entries(changes)
        .map(([k, v]) => `${k} ${v.from ?? "(empty)"} → ${v.to ?? "(empty)"}`)
        .join("; ")}`;
    }
    case "finished":
      return "Return finished";
    case "reopened":
      return "Reopened";
    case "item_split":
      return `${d.quantity} of the line taken to decide separately; ${d.left} left on the hold shelf`;
    case "decided": {
      const other = d.outcome === "restocked" && d.stockSku && d.sameSku === false ? ` under ${d.stockSku}` : "";
      return `Decided ${d.quantity} × ${what}: ${label(meta.outcomes, d.outcome)}${other}${d.note ? ` (${d.note})` : ""}${stockText(d.stock)}`;
    }
    case "undone":
      return `Undone (was ${label(meta.outcomes, d.was)}): ${d.reason}${stockText(d.stock)}`;
    default:
      return e.action;
  }
};
