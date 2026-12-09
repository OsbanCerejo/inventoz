// Price List screen rules that don't need React: vendor-name matching, grouping search results by product, the
// cart's notices, (step 2) how our stock, sales, last price paid and the Reorder list read, and (layout A) what
// "Add selected" adds and which vendor lists are old. Tested by test/priceList/*.test.ts (npm run test:pricelist).

export type VendorOption = {
  name: string;
  inPurchasing: boolean;
  priceList: { id: number; originalName: string; productCount: number; createdAt: string } | null;
  columnsSaved: boolean;
};

/** One of our products, as the Price List shows it beside a vendor's offer. Cost fields only with the pricing permission. */
export type OurProduct = {
  sku: string;
  brand?: string | null;
  itemName?: string | null;
  size?: string | null;
  upc?: string | null;
  onHand: number;
  minimum: number | null;
  soldPerMonth: number;
  lastPaid?: { price: number; vendorName: string | null; date: string } | null;
  averageCost?: number | null;
};

export type SearchOffer = {
  id: number;
  vendorName: string;
  upc?: string | null;
  brand?: string | null;
  productName: string;
  price: number;
  availableQty?: number | null;
  identityKey: string;
  /** Set when the item was linked to our product by hand. */
  linkId?: number | null;
  /** Our products this offer is (by hand link, else same UPC). */
  ours?: OurProduct[];
};

export type ReorderOffer = {
  offerId: number;
  vendorName: string;
  productName: string;
  upc?: string | null;
  price: number;
  availableQty: number | null;
};

export type ReorderRow = OurProduct & {
  belowMinimum: boolean;
  runningOut: boolean;
  suggested: number;
  weeksLeft: number | null;
  inCart: number;
  toBuy: number;
  offers: ReorderOffer[];
};

export type ReorderResponse = {
  weeks: number;
  sales: { from: string; to: string; months: number };
  total: number;
  limit: number;
  rows: ReorderRow[];
};

export type CartItem = {
  id: number;
  vendorName: string;
  identityKey: string;
  upc?: string | null;
  brand?: string | null;
  productName: string;
  price: number | string;
  previousPrice?: number | string | null;
  priceChangedAt?: string | null;
  missingFromListAt?: string | null;
  availableQty?: number | null;
  quantity: number;
};

/** The vendor-name rule the backend, the Invoice Tracker and Purchasing use: trimmed, spaces collapsed, lower case. */
export const normalizeVendorName = (value: string): string => value.trim().replace(/\s+/g, " ").toLowerCase();

const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "lc", "ltd", "limited", "co", "corp", "corporation", "company", "plc", "gmbh", "sa",
  "srl", "lp", "llp", "pllc",
]);

const fold = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Letters and digits only, and the same without trailing "Inc", "LLC", "Co." (as Purchasing's similar-name check). */
const nameKeys = (name: string): string[] => {
  const folded = fold(name);
  const compact = folded.replace(/[^\p{L}\p{N}]/gu, "");
  const words = folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  const stripped = words.join("");
  const keys = new Set<string>();
  if (compact) keys.add(compact);
  if (stripped.length >= 3) keys.add(stripped);
  return [...keys];
};

const editDistance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
};

/**
 * True when two vendor names probably mean the same vendor: "Nandan Sons" / "Nandansons", "Cedar Bay LLC" /
 * "Cedar Bay", "Northwind Supply" / "Northwind Suply". Identical names (after normalizing) are not "similar": they are
 * the same vendor and need no question.
 */
export const isSimilarVendorName = (a: string, b: string): boolean => {
  if (normalizeVendorName(a) === normalizeVendorName(b)) return false;
  const ka = nameKeys(a);
  const kb = nameKeys(b);
  if (ka.length === 0 || kb.length === 0) return false;
  if (ka.some((k) => kb.includes(k))) return true;
  const sa = ka[ka.length - 1];
  const sb = kb[kb.length - 1];
  const shorter = Math.min(sa.length, sb.length);
  if (shorter >= 5 && (sa.includes(sb) || sb.includes(sa))) return true;
  if (shorter >= 5 && editDistance(sa, sb) <= Math.min(2, Math.floor(shorter / 4))) return true;
  return false;
};

/** The listed vendor with exactly this name (after normalizing), if any. */
export const exactVendor = (typed: string, vendors: VendorOption[]): VendorOption | null => {
  const key = normalizeVendorName(typed);
  if (!key) return null;
  return vendors.find((v) => normalizeVendorName(v.name) === key) || null;
};

/** Listed vendors that look like a typed new name; those with a price list first. Empty when the name is listed. */
export const similarVendors = (typed: string, vendors: VendorOption[]): VendorOption[] => {
  if (!normalizeVendorName(typed) || exactVendor(typed, vendors)) return [];
  return vendors
    .filter((v) => isSimilarVendorName(typed, v.name))
    .sort((a, b) => Number(Boolean(b.priceList)) - Number(Boolean(a.priceList)) || a.name.localeCompare(b.name))
    .slice(0, 3);
};

/** Groups by barcode (leading zeros ignored, so a UPC-A and its EAN-13 form match); a row without a UPC is alone. */
export const upcKey = (upc?: string | null): string | null => {
  const trimmed = (upc || "").trim();
  if (!trimmed) return null;
  return /^\d+$/.test(trimmed) ? trimmed.replace(/^0+/, "") || "0" : trimmed.toUpperCase();
};

export type OfferGroup = { key: string; upc: string | null; offers: SearchOffer[]; bestPrice: number; ours: OurProduct[] };

/** The product an offer belongs to: our product(s) when matched (by hand link or UPC), else its barcode, else none. */
const productKey = (offer: SearchOffer): string | null => {
  const skus = (offer.ours || []).map((product) => product.sku).sort();
  if (skus.length > 0) return `sku:${skus.join("+")}`;
  const key = upcKey(offer.upc);
  return key ? `upc:${key}` : null;
};

/**
 * Search results grouped by product, one card each: offers matched to our product together (even one linked by hand
 * that has no UPC), else by barcode (leading zeros ignored); an item with neither is alone. Offers inside a group are
 * cheapest first; groups keep the order of their cheapest offer (the server sends cheapest first).
 */
export const groupOffers = (offers: SearchOffer[]): OfferGroup[] => {
  const groups: OfferGroup[] = [];
  const byKey = new Map<string, OfferGroup>();
  offers.forEach((offer) => {
    const key = productKey(offer);
    const existing = key ? byKey.get(key) : undefined;
    if (existing) {
      existing.offers.push(offer);
      existing.bestPrice = Math.min(existing.bestPrice, Number(offer.price));
      if (!existing.upc && offer.upc) existing.upc = offer.upc;
      return;
    }
    const group: OfferGroup = {
      key: key || `offer:${offer.id}`,
      upc: offer.upc || null,
      offers: [offer],
      bestPrice: Number(offer.price),
      ours: offer.ours || [],
    };
    if (key) byKey.set(key, group);
    groups.push(group);
  });
  groups.forEach((g) => g.offers.sort((a, b) => Number(a.price) - Number(b.price) || a.vendorName.localeCompare(b.vendorName)));
  return groups;
};

/** "Best price" marks the cheapest offers of a product sold by more than one vendor, when not every price is equal. */
export const isBestPrice = (group: OfferGroup, offer: SearchOffer): boolean =>
  group.offers.length > 1 &&
  Number(offer.price) === group.bestPrice &&
  group.offers.some((o) => Number(o.price) !== group.bestPrice);

export const priceChange = (item: CartItem): { was: number; direction: "down" | "up" } | null => {
  if (item.previousPrice === null || item.previousPrice === undefined || item.previousPrice === "") return null;
  const was = Number(item.previousPrice);
  const now = Number(item.price);
  if (!Number.isFinite(was) || was === now) return null;
  return { was, direction: now < was ? "down" : "up" };
};

export const overAvailable = (item: CartItem): boolean =>
  item.availableQty !== null && item.availableQty !== undefined && Number(item.quantity) > Number(item.availableQty);

/** Counts for the notice above the cart. */
export const cartNotices = (items: CartItem[]) => ({
  priceChanged: items.filter((i) => priceChange(i) !== null).length,
  missing: items.filter((i) => Boolean(i.missingFromListAt)).length,
  overAvailable: items.filter((i) => !i.missingFromListAt && overAvailable(i)).length,
});

export const money = (value: number | string | null | undefined): string => `$${Number(value || 0).toFixed(2)}`;

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One sentence for the cart notice, or null when there is nothing to say. */
export const cartNoticeText = (items: CartItem[]): string | null => {
  const n = cartNotices(items);
  const parts: string[] = [];
  if (n.priceChanged > 0) parts.push(`${plural(n.priceChanged, "line", "lines")} changed price since added`);
  if (n.missing > 0) parts.push(`${plural(n.missing, "line is", "lines are")} not on the vendor's latest list`);
  if (n.overAvailable > 0) parts.push(`${plural(n.overAvailable, "line asks", "lines ask")} for more than the vendor has`);
  if (parts.length === 0) return null;
  return `${parts.join("; ")}. Check the marked lines before saving the cart.`;
};

// ── Step 2: our stock beside the vendors' offers ────────────────────────────────────────────────────────────────

const oneDecimal = (value: number): string => String(Math.round(value * 10) / 10);

/** "RO-100 · Test House Rose Oud · 100 ml" */
export const productLabel = (product: OurProduct): string =>
  [product.sku, [product.brand, product.itemName].filter(Boolean).join(" "), product.size].filter(Boolean).join(" · ");

/** "Test House Rose Oud 100 ml": the name a search card shows in big type (the SKU goes on the line under it). */
export const productTitle = (product: OurProduct): string =>
  [product.brand, product.itemName, product.size].filter(Boolean).join(" ") || product.sku;

/** Same as the Reorder tab and the server: a month counts as 4 weeks. */
const WEEKS_PER_MONTH = 4;

/** How long the stock lasts at the current sales: "Sold out", "Under 1 week", "3 weeks", "5 months", "Over a year", "No sales". */
export const lastsText = (product: OurProduct): string => {
  if (product.onHand <= 0) return "Sold out";
  if (!(product.soldPerMonth > 0)) return "No sales";
  const weeks = product.onHand / (product.soldPerMonth / WEEKS_PER_MONTH);
  if (weeks < 1) return "Under 1 week";
  if (weeks < 8) return plural(Math.round(weeks), "week", "weeks");
  const months = Math.round(weeks / WEEKS_PER_MONTH);
  return months >= 12 ? "Over a year" : plural(months, "month", "months");
};

/** alert: shown in red. muted: not a number ("None", "Not set", "No sales"), shown in grey. */
export type StockFact = { label: string; value: string; alert: boolean; muted: boolean };

/**
 * The four numbers at the top of a search card: on hand (red when sold out or below the minimum), sales per month,
 * the minimum, and how long the stock lasts (red when under 2 weeks).
 */
export const stockFacts = (product: OurProduct): StockFact[] => {
  const belowMinimum = Boolean(product.minimum && product.minimum > 0 && product.onHand < product.minimum);
  const rate = product.soldPerMonth > 0 ? product.soldPerMonth : 0;
  const weeksLeft = rate > 0 ? Math.max(product.onHand, 0) / (rate / WEEKS_PER_MONTH) : null;
  const hasMinimum = Boolean(product.minimum && product.minimum > 0);
  const lasts = lastsText(product);
  return [
    { label: "On hand", value: String(product.onHand), alert: product.onHand <= 0 || belowMinimum, muted: false },
    { label: "Sells per month", value: rate > 0 ? `~${oneDecimal(rate)}` : "None", alert: false, muted: rate <= 0 },
    { label: "Minimum", value: hasMinimum ? String(product.minimum) : "Not set", alert: false, muted: !hasMinimum },
    {
      label: "Lasts about",
      value: lasts,
      alert: product.onHand <= 0 || (weeksLeft !== null && weeksLeft < 2),
      muted: lasts === "No sales",
    },
  ];
};

/**
 * The offer's price against what we last paid: "Last paid $19.70 · $1.20 less". null without a last price
 * (or without the pricing permission, when the server leaves it out).
 */
export const lastPaidText = (offerPrice: number, product?: OurProduct | null): { text: string; direction: "down" | "up" | "same" } | null => {
  const last = product?.lastPaid;
  if (!last) return null;
  const diff = Math.round((offerPrice - last.price) * 100) / 100;
  const base = `Last paid ${money(last.price)}`;
  if (diff < 0) return { text: `${base} · ${money(-diff)} less`, direction: "down" };
  if (diff > 0) return { text: `${base} · ${money(diff)} more`, direction: "up" };
  return { text: `${base} · same price`, direction: "same" };
};

/** Why a product is on the Reorder list: "Sold out", "Runs out in ~1.2 weeks", "Below minimum". */
export const reorderReason = (row: ReorderRow): string[] => {
  const reasons: string[] = [];
  if (row.onHand <= 0 && row.soldPerMonth > 0) reasons.push("Sold out");
  else if (row.runningOut && row.weeksLeft !== null) {
    reasons.push(`Runs out in ~${oneDecimal(row.weeksLeft)} week${row.weeksLeft === 1 ? "" : "s"}`);
  }
  if (row.belowMinimum) reasons.push("Below minimum");
  return reasons;
};

/** The Reorder tab's own filters: words (SKU, brand, name, UPC) and "only items a vendor has". */
export const filterReorder = (rows: ReorderRow[], { text = "", onlyWithOffers = false } = {}): ReorderRow[] => {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (onlyWithOffers && row.offers.length === 0) return false;
    if (words.length === 0) return true;
    const haystack = [row.sku, row.brand, row.itemName, row.size, row.upc].filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
};

/** "Sep–Nov 2026" for the sales months the Reorder list averages. */
export const salesMonthsLabel = (sales: ReorderResponse["sales"]): string => {
  const name = (value: string) => {
    const [year, month] = value.split("-").map(Number);
    return { month: new Date(year, month - 1, 1).toLocaleString("en-US", { month: "short" }), year };
  };
  const from = name(sales.from);
  const to = name(sales.to);
  return from.year === to.year ? `${from.month}–${to.month} ${to.year}` : `${from.month} ${from.year}–${to.month} ${to.year}`;
};

// ── Layout A (Dec 9): four tabs, "Add selected" on Reorder, old vendor lists ────────────────────────────────────

export type UploadSummary = {
  id: number;
  vendorName: string;
  originalName: string;
  productCount: number;
  createdAt: string;
  columnsSaved: boolean;
};

export type DashboardResponse = {
  uploads: UploadSummary[];
  cartItems: CartItem[];
  cartHasItems: boolean;
};

/** A vendor list older than this many days is marked, so someone asks the vendor for a fresh one. */
export const STALE_LIST_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days since the list was uploaded (0 on the day itself). */
export const listAgeDays = (createdAt: string, now: Date = new Date()): number =>
  Math.max(0, Math.floor((now.getTime() - new Date(createdAt).getTime()) / DAY_MS));

/** "today", "1 day ago", "41 days ago". */
export const listAgeText = (days: number): string => (days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`);

export const isStaleList = (createdAt: string, now: Date = new Date()): boolean => listAgeDays(createdAt, now) > STALE_LIST_DAYS;

/** What the person changed on the Reorder tab; anything not set falls back to the suggestion. */
export type ReorderChoices = {
  /** Ticked (true) or unticked (false) by hand, by SKU. */
  ticks: Record<string, boolean>;
  /** The Buy box as typed, by SKU. */
  quantities: Record<string, string>;
  /** The vendor offer picked instead of the cheapest, by SKU. */
  chosenOffer: Record<string, number>;
};

/** The picked vendor offer, else the cheapest; null when no vendor has it. */
export const chosenOfferFor = (row: ReorderRow, chosenOffer: Record<string, number>): ReorderOffer | null =>
  row.offers.find((offer) => offer.offerId === chosenOffer[row.sku]) || row.offers[0] || null;

/** The Buy box: what was typed, else what is still to buy ("" when the cart already covers it). */
export const quantityFor = (row: ReorderRow, quantities: Record<string, string>): string =>
  quantities[row.sku] ?? (row.toBuy > 0 ? String(row.toBuy) : "");

/** A row starts ticked when a vendor has it and the cart doesn't cover it yet; a row no vendor has can't be ticked. */
export const isTicked = (row: ReorderRow, choices: ReorderChoices): boolean =>
  chosenOfferFor(row, choices.chosenOffer) !== null && (choices.ticks[row.sku] ?? row.toBuy > 0);

export type ReorderSelection = {
  /** Rows a vendor has (only these have a tick box). */
  tickable: number;
  selected: number;
  allTicked: boolean;
  /** What "Add selected" sends: each ticked row's chosen offer and Buy number. */
  items: { sku: string; offerId: number; quantity: number }[];
  /** Ticked rows with an empty or zero Buy box: not added, and named to the person. */
  noQuantity: string[];
  total: number;
  vendorCount: number;
};

/** The ticked rows (among those shown) and what adding them would cost. */
export const reorderSelection = (rows: ReorderRow[], choices: ReorderChoices): ReorderSelection => {
  const tickable = rows.filter((row) => chosenOfferFor(row, choices.chosenOffer) !== null);
  const selected = tickable.filter((row) => isTicked(row, choices));
  const items: ReorderSelection["items"] = [];
  const noQuantity: string[] = [];
  const vendors = new Set<string>();
  let total = 0;
  selected.forEach((row) => {
    const offer = chosenOfferFor(row, choices.chosenOffer) as ReorderOffer;
    const quantity = Math.floor(Number(quantityFor(row, choices.quantities)));
    if (!Number.isFinite(quantity) || quantity < 1) {
      noQuantity.push(row.sku);
      return;
    }
    items.push({ sku: row.sku, offerId: offer.offerId, quantity });
    total += quantity * Number(offer.price);
    vendors.add(normalizeVendorName(offer.vendorName));
  });
  return {
    tickable: tickable.length,
    selected: selected.length,
    allTicked: tickable.length > 0 && selected.length === tickable.length,
    items,
    noQuantity,
    total: Math.round(total * 100) / 100,
    vendorCount: vendors.size,
  };
};
