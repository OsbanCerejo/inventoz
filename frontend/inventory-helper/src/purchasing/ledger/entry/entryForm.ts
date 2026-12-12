// The invoice form's rules, kept apart from the screen so they can be tested directly (test/purchasing/entry.test.ts).
// What is typed stays text until it is sent; money becomes whole cents from the text, never floating point. The
// server checks everything again; these checks only say what to fix before sending.
import { toCents } from "../../ui/money.ts";
import type { EntryBody, EntryInvoice, LockedField } from "./entryApi";

export interface LineDraft {
  key: string;
  sku: string;
  quantity: string;
  price: string;
  /** The product's name as saved (filled in by the server from the SKU). */
  itemName: string | null;
  addedLater: boolean;
}

export interface Draft {
  vendorId: number | null;
  invoiceNumber: string;
  /** Only when adding (Dec 12): the vendor gave no invoice number, so the server makes one from the order date. */
  noNumber: boolean;
  orderDate: string;
  /** Only when adding: the due date typed on the invoice, if any (after that, due dates are the schedule's). */
  dueDate: string;
  shipmentStatus: string;
  itemCheckStatus: string;
  receivedDate: string;
  trackingInfo: string;
  notes: string;
  shipping: string;
  misc: string;
  /** Release 5.2: the bill's total, as the vendor's invoice says (required on a new invoice, TT-3). */
  billTotal: string;
  /** Why the bill's total changed (an edit only, required when it changes, TT-8). */
  billReason: string;
  lines: LineDraft[];
}

export const REASON_MIN = 5;
export const REASON_MAX = 500;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_QUANTITY = 100000;
export const MAX_CENTS = 100000000;

let lineSeq = 0;
export const newLine = (): LineDraft => {
  lineSeq += 1;
  return { key: `line-${lineSeq}`, sku: "", quantity: "1", price: "", itemName: null, addedLater: false };
};

const centsText = (cents: number): string => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

export const emptyDraft = (today: string): Draft => ({
  vendorId: null,
  invoiceNumber: "",
  noNumber: false,
  orderDate: today,
  dueDate: "",
  shipmentStatus: "order_placed",
  itemCheckStatus: "not_checked",
  receivedDate: "",
  trackingInfo: "",
  notes: "",
  shipping: "",
  misc: "",
  billTotal: "",
  billReason: "",
  lines: [newLine()],
});

export const draftOf = (inv: EntryInvoice): Draft => ({
  vendorId: inv.vendorId,
  invoiceNumber: inv.invoiceNumber,
  noNumber: false,
  orderDate: inv.orderDate ?? "",
  dueDate: inv.typedDueDate ?? "",
  shipmentStatus: inv.shipmentStatus,
  itemCheckStatus: inv.itemCheckStatus,
  receivedDate: inv.receivedDate ?? "",
  trackingInfo: inv.trackingInfo ?? "",
  notes: inv.notes ?? "",
  shipping: inv.shippingCents ? centsText(inv.shippingCents) : "",
  misc: inv.miscellaneousCents ? centsText(inv.miscellaneousCents) : "",
  billTotal: inv.billTotalCents === null || inv.billTotalCents === undefined ? "" : centsText(inv.billTotalCents),
  billReason: "",
  lines: inv.lines.map((l) => ({ ...newLine(), sku: l.sku, quantity: String(l.quantity), price: centsText(l.unitPriceCents), itemName: l.itemName, addedLater: l.addedLater })),
});

const blankLine = (l: LineDraft): boolean => l.sku.trim() === "" && l.price.trim() === "" && (l.quantity.trim() === "" || l.quantity.trim() === "1");

const amount = (text: string): number | null | undefined => {
  if (text.trim() === "") return null;
  const c = toCents(text);
  return c === null || c < 0 || c > MAX_CENTS ? undefined : c;
};

const quantityOf = (text: string): number | undefined => {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n >= 1 && n <= MAX_QUANTITY ? n : undefined;
};

export interface Checked {
  /** Field → what to fix. Line problems are keyed `line:<key>:sku|quantity|price`. Empty when it can be sent. */
  problems: Record<string, string>;
  /** Every field, as the server takes it; null while there are problems. */
  body: EntryBody | null;
}

/** Dec 12: the number the server makes for an invoice with no number (or the same ending in -2, -3… when taken). */
export const madeUpNumber = (orderDate: string): string | null => (DATE.test(orderDate) ? `NONUM-${orderDate}` : null);

/**
 * Checks the form and builds the whole body. Blank lines are left out. `billBefore` is the bill's total as loaded
 * (an edit; null when the invoice has none): changing it needs a reason, removing it isn't possible.
 */
export const check = (d: Draft, { isNew, billBefore = null }: { isNew: boolean; billBefore?: number | null }): Checked => {
  const problems: Record<string, string> = {};
  const bill = amount(d.billTotal);
  const billChanged = !isNew && typeof bill === "number" && bill !== billBefore;
  const billReason = d.billReason.trim();
  if (bill === undefined) problems.billTotal = "Enter an amount like 1000.00.";
  else if (bill === null && isNew) problems.billTotal = "Type the bill's total (what the vendor's invoice says).";
  else if (bill === null && billBefore !== null) problems.billTotal = "The bill's total can be changed, not removed.";
  if (billChanged && (billReason.length < REASON_MIN || billReason.length > REASON_MAX)) {
    problems.billReason = `Say why the bill's total ${billBefore === null ? "is added" : "changed"} (${REASON_MIN} to ${REASON_MAX} characters).`;
  }
  if (!d.vendorId) problems.vendor = "Choose the vendor.";
  const noNumber = isNew && d.noNumber;
  if (!noNumber && !d.invoiceNumber.trim()) problems.invoiceNumber = "Enter the invoice number, or tick \"The vendor gave no invoice number\".";
  if (!DATE.test(d.orderDate)) problems.orderDate = "Enter the order date.";
  if (isNew && d.dueDate && !DATE.test(d.dueDate)) problems.dueDate = "Enter a full date, or leave it empty.";
  if (d.shipmentStatus === "received" && !DATE.test(d.receivedDate)) problems.receivedDate = "A received shipment needs the date it arrived.";
  const shipping = amount(d.shipping);
  const misc = amount(d.misc);
  if (shipping === undefined) problems.shipping = "Enter an amount like 12.50.";
  if (misc === undefined) problems.misc = "Enter an amount like 12.50.";
  const lines: NonNullable<EntryBody["lines"]> = [];
  d.lines.filter((l) => !blankLine(l)).forEach((l) => {
    const sku = l.sku.trim();
    const quantity = quantityOf(l.quantity);
    const price = amount(l.price);
    if (!sku) problems[`line:${l.key}:sku`] = "Enter the SKU.";
    if (quantity === undefined) problems[`line:${l.key}:quantity`] = `A whole number from 1 to ${MAX_QUANTITY.toLocaleString("en-US")}.`;
    if (price === undefined || price === null) problems[`line:${l.key}:price`] = "Enter the unit price.";
    if (sku && quantity !== undefined && typeof price === "number") lines.push({ sku, quantity, unitPriceCents: price });
  });
  if (Object.keys(problems).length) return { problems, body: null };
  const body: EntryBody = {
    vendorId: d.vendorId as number,
    ...(noNumber ? { noInvoiceNumber: true } : { invoiceNumber: d.invoiceNumber.trim() }),
    orderDate: d.orderDate,
    shipmentStatus: d.shipmentStatus,
    itemCheckStatus: d.itemCheckStatus,
    receivedDate: d.shipmentStatus === "received" ? d.receivedDate : null,
    trackingInfo: d.trackingInfo.trim() || null,
    notes: d.notes.trim() || null,
    shippingCents: shipping ?? 0,
    miscellaneousCents: misc ?? 0,
    lines,
    ...(typeof bill === "number" ? { billTotalCents: bill } : {}),
    ...(billChanged ? { billTotalReason: billReason } : {}),
    ...(isNew && d.dueDate ? { dueDate: d.dueDate } : {}),
  };
  return { problems, body };
};

/** Items, shipping, other charges and the total, in cents; a part that isn't a valid amount counts as 0. */
export const totals = (d: Draft): { itemsCents: number; shippingCents: number; miscCents: number; totalCents: number } => {
  const itemsCents = d.lines.reduce((sum, l) => {
    const q = quantityOf(l.quantity);
    const p = amount(l.price);
    return sum + (q && typeof p === "number" ? q * p : 0);
  }, 0);
  const shippingCents = amount(d.shipping) || 0;
  const miscCents = amount(d.misc) || 0;
  return { itemsCents, shippingCents, miscCents, totalCents: itemsCents + shippingCents + miscCents };
};

/**
 * Release 5.2 (TT-2): how the items stand against the bill's total, in quiet words while the invoice is being typed.
 * Null while no bill total is typed. The alert itself only opens once the shipment is received and checked.
 */
export const billComparison = (d: Draft, itemsTotalCents: number): { billCents: number; differenceCents: number } | null => {
  const bill = amount(d.billTotal);
  return typeof bill === "number" ? { billCents: bill, differenceCents: itemsTotalCents - bill } : null;
};

export const lineTotalCents = (l: LineDraft): number | null => {
  const q = quantityOf(l.quantity);
  const p = amount(l.price);
  return q && typeof p === "number" ? q * p : null;
};

const signature = (lines: Array<{ sku: string; quantity: number; unitPriceCents: number }>): string =>
  lines.map((l) => `${l.sku.trim().toLowerCase()}|${l.quantity}|${l.unitPriceCents}`).join("\n");

/**
 * What an edit sends: only the fields that differ from the invoice as loaded, with its save stamp. Empty (no keys)
 * when nothing changed. The due date is never sent on an edit (the schedule decides due dates after the invoice is in).
 */
export const changesFrom = (body: EntryBody, loaded: EntryInvoice): EntryBody => {
  const out: EntryBody = {};
  const text = (v: string | null | undefined) => (v ?? "").trim();
  if (body.vendorId !== loaded.vendorId) out.vendorId = body.vendorId;
  if (text(body.invoiceNumber) !== text(loaded.invoiceNumber)) out.invoiceNumber = body.invoiceNumber;
  if (text(body.orderDate) !== text(loaded.orderDate)) out.orderDate = body.orderDate;
  if (body.shipmentStatus !== loaded.shipmentStatus) out.shipmentStatus = body.shipmentStatus;
  if (body.itemCheckStatus !== loaded.itemCheckStatus) out.itemCheckStatus = body.itemCheckStatus;
  if (text(body.receivedDate) !== text(loaded.receivedDate)) out.receivedDate = body.receivedDate ?? null;
  if (text(body.trackingInfo) !== text(loaded.trackingInfo)) out.trackingInfo = body.trackingInfo ?? null;
  if (text(body.notes) !== text(loaded.notes)) out.notes = body.notes ?? null;
  if (body.shippingCents !== loaded.shippingCents) out.shippingCents = body.shippingCents;
  if (body.miscellaneousCents !== loaded.miscellaneousCents) out.miscellaneousCents = body.miscellaneousCents;
  if (body.lines && signature(body.lines) !== signature(loaded.lines)) out.lines = body.lines;
  if (body.billTotalCents !== undefined && body.billTotalCents !== (loaded.billTotalCents ?? null)) {
    out.billTotalCents = body.billTotalCents;
    if (body.billTotalReason) out.billTotalReason = body.billTotalReason;
  }
  return Object.keys(out).length ? { ...out, expectedUpdatedAt: loaded.updatedAt } : {};
};

/** Locked fields (decision R4-4) that this edit would change; the form disables them, so normally none. */
export const lockedChanges = (changes: EntryBody, locked: LockedField[]): LockedField[] => {
  const touched: Record<LockedField, boolean> = {
    vendor: changes.vendorId !== undefined,
    items: changes.lines !== undefined,
    shipmentStatus: changes.shipmentStatus !== undefined,
    itemCheckStatus: changes.itemCheckStatus !== undefined,
  };
  return locked.filter((f) => touched[f]);
};

export const LOCKED_WORDS: Record<LockedField, string> = {
  vendor: "vendor",
  items: "item lines",
  shipmentStatus: "shipment status",
  itemCheckStatus: "item check",
};

/** "vendor, item lines and shipment status". */
export const listWords = (words: string[]): string =>
  words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
