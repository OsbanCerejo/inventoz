// Words for Corrections (Release 5.3; quantity and price since Dec 19). Kept free of React so the unit tests can check
// them.
import { formatCents } from "../ui/money.ts";
import type { CorrectionLine, CorrectionMoney, CorrectionResult, FieldChange, LineChange, LineStatus, RecentCorrection, StockChange } from "./correctionsApi";

export const REASON_MIN = 5;
export const REASON_MAX = 500;

export const statusLabel = (status: LineStatus): string =>
  ({ received: "Received", counted: "Counted, not received", not_counted: "Not counted" })[status];

const money = (amount: number | null): string => (amount === null ? "none" : formatCents(Math.round(amount * 100)));

/** "$4.50 → $4.00", or one amount when it doesn't change. */
export const averageText = (before: number | null, after: number | null): string => (before === after ? money(before) : `${money(before)} → ${money(after)}`);

/** "$660.00 → $120.00", or one amount when it doesn't change. */
export const centsChange = (c: { before: number | null; after: number | null }): string => {
  const text = (v: number | null) => (v === null ? "—" : formatCents(v));
  return c.before === c.after ? text(c.after) : `${text(c.before)} → ${text(c.after)}`;
};

/** The warning when a product would go below zero (decision SC-4). */
export const negativeText = (n: { sku: string; before: number; after: number }): string =>
  `${n.sku} will show ${n.after}: ${-n.after} more were sold than you have. Count ${n.sku} after this.`;

const FIELD_LABELS: Record<FieldChange["field"], string> = {
  sku: "SKU",
  invoiceQty: "On the invoice",
  receivedQty: "Received",
  unitPriceCents: "Price",
};

/** "On the invoice 100 → 10", "Price $6.00 → $6.50". */
export const fieldChangeText = (c: FieldChange): string => {
  const text = (v: string | number | null) => (c.field === "unitPriceCents" && typeof v === "number" ? formatCents(v) : String(v ?? "none"));
  return `${FIELD_LABELS[c.field]} ${text(c.from)} → ${text(c.to)}`;
};

/** "TST-MUG-RED −90", with a true minus sign. */
export const stockChangeText = (c: StockChange): string => `${c.sku} ${c.change < 0 ? "−" : "+"}${Math.abs(c.change)}`;

/** What a correction in the list did to the stock, one line each. */
export const stockTexts = (c: Pick<RecentCorrection, "stockChanges" | "stockLeftAlone">): string[] => {
  if (c.stockLeftAlone) return ["Left as it was"];
  return c.stockChanges.length ? c.stockChanges.map(stockChangeText) : ["None"];
};

/** The quantities and the price a correction in the list changed (its SKU has a column of its own). */
export const otherChangeTexts = (c: Pick<RecentCorrection, "changes">): string[] => c.changes.filter((x) => x.field !== "sku").map(fieldChangeText);

/** The message after a correction: what changed and what the stock is now. */
export const doneText = (r: CorrectionResult): string => {
  const changes = r.changed.map((field) => fieldChangeText({ field, from: r.before[field], to: r.after[field] }));
  const moved = r.products.filter((p) => p.stockBefore !== p.stockAfter);
  const stock = moved.length
    ? `Stock: ${moved.map((p) => `${p.sku} ${p.stockBefore} → ${p.stockAfter}`).join(", ")}.`
    : r.stockLeftAlone
      ? "The stock was left as it was."
      : "The stock didn't change.";
  const count = r.negative ? ` Count ${r.negative.sku}: it now shows ${r.negative.after}.` : "";
  const again = r.countCleared ? " Count this line again in Receiving." : "";
  return `${r.fromSku} corrected. ${changes.join(", ")}. ${stock}${count}${again}`;
};

const BILL_STATE: Partial<Record<CorrectionMoney["billState"]["after"], string>> = { matches: "the items match it", to_check: "the items don't match it", checked: "the difference was checked" };

/** What the correction does to the invoice's money, as labelled amounts. */
export const moneyRows = (m: CorrectionMoney): Array<{ label: string; value: string }> => {
  const rows = [{ label: m.billCents === null ? "Invoice total" : "Items and charges", value: centsChange(m.itemsCents) }];
  if (m.billCents !== null) {
    const state = BILL_STATE[m.billState.after];
    rows.push({ label: "Bill total", value: `${formatCents(m.billCents)}${state ? `, ${state}` : ""}` });
  }
  if (m.paidCents > 0) rows.push({ label: "Paid", value: formatCents(m.paidCents) });
  if (m.openCents.after !== null) rows.push({ label: "Still owed", value: centsChange(m.openCents) });
  return rows;
};

/** A paid invoice whose total goes up stays paid, unless the admin ticks that the difference is owed. */
export const asksIfOwed = (m: CorrectionMoney): boolean => m.paidInFull && m.differenceCents > 0 && m.outcome !== "undecided";

/** What has to be said about a paid invoice, or one already waiting for a decision. Null when the amounts say it all. */
export const moneyNote = (m: CorrectionMoney, vendorName: string | null): string | null => {
  if (m.outcome === "undecided") return "The invoice's page already asks whether a changed total is owed. It will ask about the new total.";
  // What this correction leaves paid above the new total. Less than the difference when the old total wasn't all paid (a
  // difference kept earlier).
  const tooMuch = Math.min(-m.differenceCents, m.paidCents - (m.totalCents.after ?? 0));
  if (m.paidInFull && tooMuch > 0) return `The invoice stays paid. If ${vendorName ?? "the vendor"} owes you the ${formatCents(tooMuch)}, record it as a vendor credit.`;
  return null;
};

/** What the person typed, compared with the line as it was shown: only what changes is sent. */
export const changeOf = (
  line: Pick<CorrectionLine, "sku" | "expectedQty" | "receivedQty" | "unitPriceCents">,
  typed: { sku: string; invoiceQty: number; receivedQty: number | null; unitPriceCents: number; differenceReason: string }
): { change: LineChange; changed: boolean; needsReason: boolean } => {
  const change: LineChange = {};
  if (typed.sku.trim().toLowerCase() !== line.sku.trim().toLowerCase()) change.sku = typed.sku.trim();
  if (typed.invoiceQty !== line.expectedQty) change.invoiceQty = typed.invoiceQty;
  if (line.receivedQty !== null && typed.receivedQty !== null && typed.receivedQty !== line.receivedQty) change.receivedQty = typed.receivedQty;
  if (typed.unitPriceCents !== (line.unitPriceCents ?? 0)) change.unitPriceCents = typed.unitPriceCents;
  const changed = Object.keys(change).length > 0;
  // As when counting: a quantity received that isn't the invoice's needs a reason.
  const needsReason = line.receivedQty !== null && (change.invoiceQty !== undefined || change.receivedQty !== undefined) && typed.receivedQty !== typed.invoiceQty;
  if (needsReason && typed.differenceReason) change.differenceReason = typed.differenceReason;
  return { change, changed, needsReason };
};
