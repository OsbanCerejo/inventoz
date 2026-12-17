// Price List screen rules that don't need React: vendor-name matching, grouping search results by product, the
// cart's notices, (step 2) how our stock, sales, last price paid and the Reorder list read, (layout A) what
// "Add selected" adds and which vendor lists are old, and (Dec 10) the Google Images link for a UPC and the vendor
// price history (the "since" tag on a vendor line and the graph's timeline).
// Tested by test/priceList/*.test.ts (npm run test:pricelist).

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
  soldPerMonth: number;
  lastPaid?: { price: number; vendorName: string | null; date: string } | null;
  averageCost?: number | null;
  /** The product's photo address (Find and compare only); shown only when someone asks to see it. */
  image?: string | null;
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
  /** When the vendor's list holding this offer was uploaded. */
  listDate?: string | null;
  /** Set when this list changed the item's price: the price on the vendor's list before, and that list's date. */
  priceChange?: { previousPrice: number; previousSeenAt: string } | null;
  /** Set when the item was linked to our product by hand. */
  linkId?: number | null;
  /** Our products this offer is (by hand link, else same UPC). */
  ours?: OurProduct[];
};

/** A vendor's offer on a Reorder row: only what the tab shows (the vendor's item name and UPC are left out). */
export type ReorderOffer = {
  offerId: number;
  vendorName: string;
  price: number;
  availableQty: number | null;
};

export type ReorderRow = OurProduct & {
  suggested: number;
  weeksLeft: number;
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

/**
 * Whether a vendor line's UPC only repeats the one in the card's heading (leading zeros ignored): the line then leaves
 * it out. A vendor's different UPC, or a missing one where the heading has one, is still shown.
 */
export const repeatsHeadingUpc = (group: Pick<OfferGroup, "upc" | "ours">, offer: Pick<SearchOffer, "upc">): boolean => {
  const own = upcKey(offer.upc);
  if (group.ours.length === 0) return own === upcKey(group.upc);
  const shown = group.ours.map((product) => upcKey(product.upc)).filter((key) => key !== null);
  return own !== null && shown.length > 0 && shown.every((key) => key === own);
};

/**
 * The barcode to look up pictures with. A UPC-A saved without its leading zero (11 digits, as spreadsheets often do)
 * is searched as the full 12 digits, because image search matches exact numbers; other codes as typed, without
 * spaces or dashes. null when there is no code.
 */
export const imageSearchCode = (upc?: string | null): string | null => {
  const cleaned = (upc || "").replace(/[\s-]/g, "");
  if (!cleaned) return null;
  return /^\d{11}$/.test(cleaned) ? `0${cleaned}` : cleaned;
};

/** Google Images for a barcode: what the product looks like, without loading any picture in Inventoz. */
export const googleImagesUrl = (upc?: string | null): string | null => {
  const code = imageSearchCode(upc);
  return code ? `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(code)}` : null;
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
 * cheapest first; groups keep the server's order, A to Z by the name on the card. The server groups the same way to
 * work that order out (cardsByName in Services/PriceListStock.js): change both together.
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

/**
 * The next batch of cards after the ones on screen, which stay as they are (so they aren't drawn again). A card already
 * there is left out: a vendor's list replaced between two batches can shift a product into the next one.
 */
export const appendGroups = (groups: OfferGroup[], next: OfferGroup[]): OfferGroup[] => {
  const keys = new Set(groups.map((group) => group.key));
  return [...groups, ...next.filter((group) => !keys.has(group.key))];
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

/**
 * How many search cards are drawn at first, and how many more each time (Dec 10, 2026): drawing all of a broad
 * search's cards at once (268 cards, 500 rows) froze the page for about 2 seconds.
 */
export const CARDS_STEP = 30;

/** The line under the drawn cards and its button ("Showing 30 of 268 products." / "Show 30 more"); null when all are drawn. */
export const moreCards = (
  shown: number,
  total: number,
  step = CARDS_STEP
): { text: string; button: string; next: number } | null => {
  if (shown >= total) return null;
  const more = Math.min(step, total - shown);
  return { text: `Showing ${shown} of ${total} products.`, button: `Show ${more} more`, next: shown + more };
};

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
 * The three numbers at the top of a search card: on hand (red when sold out), sales per month, and how long the stock
 * lasts (red when under 2 weeks).
 */
export const stockFacts = (product: OurProduct): StockFact[] => {
  const rate = product.soldPerMonth > 0 ? product.soldPerMonth : 0;
  const weeksLeft = rate > 0 ? Math.max(product.onHand, 0) / (rate / WEEKS_PER_MONTH) : null;
  const lasts = lastsText(product);
  return [
    { label: "On hand", value: String(product.onHand), alert: product.onHand <= 0, muted: false },
    { label: "Sells per month", value: rate > 0 ? `~${oneDecimal(rate)}` : "None", alert: false, muted: rate <= 0 },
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

/** Why a product is on the Reorder list: "Sold out" or "Runs out in ~1.2 weeks". */
export const reorderReason = (row: ReorderRow): string[] => {
  if (row.onHand <= 0) return ["Sold out"];
  return [`Runs out in ~${oneDecimal(row.weeksLeft)} week${row.weeksLeft === 1 ? "" : "s"}`];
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

// ---- Vendor price history (Dec 10, 2026) ----

export type HistorySegment = {
  price: number;
  /** The first and the latest list that showed this price. */
  from: string;
  to: string;
  /** On the vendor's current list: the price still holds today. */
  current: boolean;
  /** The item was missing from the vendor's list just before this price started. */
  followsGap: boolean;
};
export type HistorySeries = {
  identityKey: string;
  vendorName: string;
  /** The vendor's place in the order vendors first sent a list (0 for the first); null when unknown. */
  vendorNumber?: number | null;
  productName: string | null;
  segments: HistorySegment[];
};
export type PaidPoint = { sku: string; price: number; vendorName: string | null; invoice: string | null; date: string };
export type HistoryResponse = { series: HistorySeries[]; paid?: PaidPoint[]; since: string | null };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 3", or "Dec 3, 2025" when not this year. */
export const shortDate = (value: string | number | Date, now: Date = new Date()): string => {
  const d = new Date(value);
  const text = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? text : `${text}, ${d.getFullYear()}`;
};

/** The tag on a vendor line whose current list changed the price: "↓ $1.20 since Dec 3" (down is cheaper). */
export const priceChangeTag = (
  offer: Pick<SearchOffer, "price" | "vendorName" | "priceChange">,
  now: Date = new Date()
): { text: string; down: boolean; detail: string } | null => {
  const change = offer.priceChange;
  if (!change) return null;
  const diff = Math.round((Number(offer.price) - Number(change.previousPrice)) * 100) / 100;
  if (diff === 0) return null;
  const when = shortDate(change.previousSeenAt, now);
  return {
    text: `${diff < 0 ? "↓" : "↑"} ${money(Math.abs(diff))} since ${when}`,
    down: diff < 0,
    detail: `Was ${money(change.previousPrice)} on ${offer.vendorName}'s ${when} list.`,
  };
};

const ms = (value: string) => new Date(value).getTime();

/**
 * The vendor's price at time t (ms): the price of the latest segment started by then. After a segment's last list
 * the price holds until the next list changed it; it is unknown (null) in a gap, before the first list, and after
 * the item left the vendor's lists. A current segment holds until now.
 */
export const priceAt = (segments: HistorySegment[], t: number, now: number): number | null => {
  let value: number | null = null;
  segments.forEach((segment, i) => {
    if (t < ms(segment.from)) return;
    const end = segment.current ? now : ms(segment.to);
    const next = segments[i + 1];
    if (t <= end) value = segment.price;
    else if (next && !next.followsGap && t < ms(next.from)) value = segment.price;
    else value = null;
  });
  return value;
};

export type TimelineRow = { t: number; paid?: number; paidText?: string } & Record<string, number | string | null | undefined>;

/**
 * Rows for the graph: one per moment something happened (a list, a gap, a payment, and now), each with every
 * vendor's price at that moment under the vendor's series key (s0, s1, ...), and what we paid on that day.
 * With `from` (a time range's start) the rows start there, with each price as it stood at that moment.
 */
export const historyTimeline = (history: HistoryResponse, now: Date = new Date(), from?: number): TimelineRow[] => {
  const nowMs = now.getTime();
  const times = new Set<number>();
  if (from !== undefined) times.add(from);
  history.series.forEach((series) =>
    series.segments.forEach((segment) => {
      times.add(ms(segment.from));
      if (segment.current) times.add(nowMs);
      else {
        times.add(ms(segment.to));
        // Just after the last list with this price: the line breaks here when nothing followed it.
        times.add(ms(segment.to) + 1);
      }
    })
  );
  const paidByTime = new Map<number, PaidPoint>();
  (history.paid || []).forEach((point) => {
    times.add(ms(point.date));
    paidByTime.set(ms(point.date), point);
  });
  return [...times]
    .filter((t) => from === undefined || t >= from)
    .sort((a, b) => a - b)
    .map((t) => {
      const row: TimelineRow = { t };
      history.series.forEach((series, i) => {
        row[`s${i}`] = priceAt(series.segments, t, nowMs);
      });
      const paid = paidByTime.get(t);
      if (paid) {
        row.paid = paid.price;
        row.paidText = [paid.vendorName, paid.invoice ? `invoice ${paid.invoice}` : null].filter(Boolean).join(", ");
      }
      return row;
    });
};

/** One line of the table under the graph: "$12.50 · Dec 1 to Dec 10", "$13.25 · since Dec 11 (current list)". */
export const segmentText = (segment: HistorySegment, now: Date = new Date()): string => {
  const from = shortDate(segment.from, now);
  const to = shortDate(segment.to, now);
  let when: string;
  if (segment.current) when = `since ${from} (current list)`;
  else when = from === to ? `on ${from}` : `${from} to ${to}`;
  return `${money(segment.price)} · ${when}${segment.followsGap ? " · back after missing from a list" : ""}`;
};

// ---- Price history graph: time ranges and the hover card (Dec 10, 2026) ----

export type HistoryRangeId = "3m" | "1y" | "all";
export const HISTORY_RANGES: { id: HistoryRangeId; label: string; months: number | null }[] = [
  { id: "3m", label: "3 months", months: 3 },
  { id: "1y", label: "1 year", months: 12 },
  { id: "all", label: "All", months: null },
];

/** Every moment something happened: each price's first and last list, today for current prices, each payment. */
const historyMoments = (history: HistoryResponse, nowMs: number): number[] => {
  const times: number[] = [];
  history.series.forEach((series) =>
    series.segments.forEach((segment) => times.push(ms(segment.from), segment.current ? nowMs : ms(segment.to)))
  );
  (history.paid || []).forEach((point) => times.push(ms(point.date)));
  return times;
};

/**
 * Where the graph starts for a time range: the range's own start when a vendor's price runs across it, otherwise
 * the first thing that happened inside the range, so the graph isn't mostly empty (with lists only since Dec 3 and a
 * payment on Oct 21, "3 months" runs from Oct 21). Null when nothing happened in the range.
 */
export const historyRangeStart = (history: HistoryResponse, months: number | null, now: Date = new Date()): number | null => {
  const nowMs = now.getTime();
  const times = historyMoments(history, nowMs);
  if (times.length === 0) return null;
  if (months === null) return Math.min(...times);
  const start = new Date(now);
  start.setMonth(start.getMonth() - months);
  const startMs = start.getTime();
  if (history.series.some((series) => priceAt(series.segments, startMs, nowMs) !== null)) return startMs;
  const inside = times.filter((t) => t >= startMs);
  return inside.length > 0 ? Math.min(...inside) : null;
};

/**
 * The time-range buttons worth showing, shortest first, each with where its graph starts: ranges with nothing in
 * them are left out, and so is a range that would show exactly what a longer one shows.
 */
export const historyRangeOptions = (history: HistoryResponse, now: Date = new Date()) => {
  const ranges = HISTORY_RANGES.map((range) => ({ ...range, start: historyRangeStart(history, range.months, now) })).filter(
    (range): range is (typeof HISTORY_RANGES)[number] & { start: number } => range.start !== null
  );
  return ranges.filter((range, i) => !ranges.slice(i + 1).some((longer) => longer.start === range.start));
};

export type TipLine = { key: string; name: string; price: number; cheapest: boolean };

/**
 * The hover card's vendor lines at one moment: cheapest first (by name when equal), the cheapest marked when there
 * are two or more to compare (each of them when tied), vendors without a price then and hidden lines left out.
 */
export const tipLines = (
  row: TimelineRow,
  series: { key: string; name: string }[],
  hidden: ReadonlySet<string> = new Set()
): TipLine[] => {
  const lines = series.flatMap((item) => {
    const value = row[item.key];
    return !hidden.has(item.key) && typeof value === "number" ? [{ key: item.key, name: item.name, price: value }] : [];
  });
  lines.sort((a, b) => a.price - b.price || a.name.localeCompare(b.name));
  const lowest = lines.length > 1 ? lines[0].price : null;
  return lines.map((line) => ({ ...line, cheapest: line.price === lowest }));
};

/**
 * Each line's colour slot (0 to size - 1), so a vendor has the same colour on every card: vendor number n gets slot
 * n mod size (the first vendor to send a list is always the first colour, the second the second, and so on). When
 * two vendors on one card want the same slot (or the same vendor has two items there), the vendor who sent a list
 * first keeps it and the other takes the next free one; a vendor without a number takes the first free slot.
 */
export const vendorColorSlots = (series: Pick<HistorySeries, "vendorName" | "vendorNumber">[], size: number): number[] => {
  const slots: number[] = new Array(series.length);
  const taken = new Set<number>();
  const free = (from: number) => {
    for (let step = 0; step < size; step += 1) {
      const slot = (from + step) % size;
      if (!taken.has(slot)) return slot;
    }
    return from % size; // more lines than colours: the caller shows at most `size`
  };
  series
    .map((item, i) => ({ number: typeof item.vendorNumber === "number" ? item.vendorNumber : null, name: item.vendorName, i }))
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || a.name.localeCompare(b.name) || a.i - b.i)
    .forEach(({ number, i }) => {
      const slot = free(number === null ? 0 : number % size);
      taken.add(slot);
      slots[i] = slot;
    });
  return slots;
};
