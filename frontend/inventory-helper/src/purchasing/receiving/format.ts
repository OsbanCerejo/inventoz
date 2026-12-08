// Words for the receiving screens. No imports from React, so the screen-kit tests can check them directly.
import type { Tone } from "../ui/tokens";
import type { LineStatus, ListStatus, NotReadyReason, ReceivingLine } from "./receivingApi";

export const LIST_VIEWS: Array<{ key: ListStatus; label: string; empty: string }> = [
  { key: "ready", label: "Ready to receive", empty: "Nothing is waiting to be received. An invoice appears here once its shipment is received and its items are checked." },
  { key: "in_progress", label: "Partly received", empty: "No invoice is partly received." },
  { key: "waiting", label: "Not ready yet", empty: "No invoice is waiting for its shipment or its item check." },
  { key: "done", label: "Received", empty: "No invoice has been received yet." },
];

/** The reasons a counted quantity may differ from the invoice, in the Invoice Tracker's words. */
export const REASONS: Array<{ value: string; label: string }> = [
  { value: "short_shipped", label: "Short shipped" },
  { value: "damaged", label: "Damaged" },
  { value: "backordered", label: "Backordered" },
  { value: "not_in_carton", label: "Not in carton" },
  { value: "counting_error", label: "Counting error" },
  { value: "overage", label: "Overage" },
];

export const reasonLabel = (reason: string | null | undefined): string => {
  if (!reason || reason === "none") return "No reason";
  return REASONS.find((r) => r.value === reason)?.label ?? reason;
};

export const NOT_READY: Record<NotReadyReason, string> = {
  shipment_not_received: "the shipment isn't marked Received with a received date",
  items_not_checked: "the item check isn't marked Verified",
  no_items: "the invoice has no items",
};

/** "Not ready: the shipment isn't marked Received with a received date, and the item check isn't marked Verified." */
export const notReadyText = (reasons: NotReadyReason[]): string => {
  if (!reasons.length) return "";
  const parts = reasons.map((r) => NOT_READY[r] ?? r);
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Not ready to receive: ${joined}.`;
};

export const LINE_STATUS: Record<LineStatus, { tone: Tone; label: string }> = {
  not_started: { tone: "neutral", label: "Not started" },
  not_counted: { tone: "neutral", label: "Not counted" },
  counted: { tone: "info", label: "Counted" },
  received: { tone: "ok", label: "Received" },
};

/** "−2" / "+1" / "" for a count that matches or isn't made. */
export const differenceText = (difference: number | null | undefined): string => {
  if (difference === null || difference === undefined || difference === 0) return "";
  return difference > 0 ? `+${difference}` : `−${Math.abs(difference)}`;
};

/** A typed count: a whole number, 0 or more, or null (blank, decimal, negative, text). */
export const parseCount = (text: string): number | null => {
  const t = String(text ?? "").trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
};

/** The lines a "Receive" press may take: counted, not received, with a line id. */
export const receivableLines = (lines: ReceivingLine[]): ReceivingLine[] => lines.filter((l) => l.status === "counted" && l.rowId !== null);

/**
 * What receiving these lines does to stock, in words. Items added later are received without stock (decision R5-5);
 * a record-only invoice adds none.
 */
export const stockEffect = (lines: ReceivingLine[], recordOnly: boolean): { units: number; toStock: number; later: number; text: string } => {
  const units = lines.reduce((s, l) => s + (l.countedQty ?? 0), 0);
  const laterUnits = lines.filter((l) => l.addedLater).reduce((s, l) => s + (l.countedQty ?? 0), 0);
  const toStock = recordOnly ? 0 : units - laterUnits;
  const unit = (n: number) => `${n} unit${n === 1 ? "" : "s"}`;
  let text: string;
  if (recordOnly) text = `Record only: the receipt is recorded and stock doesn't change.`;
  else if (laterUnits === 0) text = `${unit(toStock)} will be added to stock.`;
  else
    text = `${unit(toStock)} will be added to stock. ${unit(laterUnits)} of items added later are received without stock; add their stock on the invoice page once you've checked they were never counted.`;
  return { units, toStock, later: laterUnits, text };
};
