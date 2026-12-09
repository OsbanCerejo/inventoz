// Words for Corrections (Release 5.3). Kept free of React so the unit tests can check them.
import { formatCents } from "../ui/money.ts";
import type { CorrectionResult, LineStatus } from "./correctionsApi";

export const REASON_MIN = 5;
export const REASON_MAX = 500;

export const statusLabel = (status: LineStatus): string =>
  ({ received: "Received", counted: "Counted, not received", not_counted: "Not counted" })[status];

const money = (amount: number | null): string => (amount === null ? "none" : formatCents(Math.round(amount * 100)));

/** "$4.50 → $4.00", or one amount when it doesn't change. */
export const averageText = (before: number | null, after: number | null): string => (before === after ? money(before) : `${money(before)} → ${money(after)}`);

/** What a correction moves, in a sentence. */
export const movesText = (r: Pick<CorrectionResult, "status" | "receivedQty" | "stockMoved" | "records" | "products">): string => {
  if (r.status !== "received") return "Not received yet: only the line's SKU changes. Receive it as usual afterwards; its stock then goes to the right product.";
  const wrong = r.products.find((p) => p.role === "wrong")?.sku ?? "the wrong product";
  const right = r.products.find((p) => p.role === "right")?.sku ?? "the right product";
  const records = ["the invoice line", "the receiving line"];
  if (r.records.stockIn > 0) records.push("the stock-in record");
  if (r.records.priceHistory > 0) records.push("the price history");
  const list = `${records.slice(0, -1).join(", ")} and ${records[records.length - 1]}`;
  const stock =
    r.stockMoved > 0
      ? `${r.stockMoved} unit${r.stockMoved === 1 ? "" : "s"} of stock move from ${wrong} to ${right}.`
      : `No stock moves: this line was received without adding stock.`;
  return `Moves ${list} to ${right}. ${stock}`;
};

/** The warning when the wrong product would go below zero (decision SC-4). */
export const negativeText = (n: { sku: string; before: number; after: number }): string =>
  `${n.sku} will show ${n.after}: ${-n.after} more were sold than you have. Count ${n.sku} after this.`;
