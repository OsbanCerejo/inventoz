// Price List screen rules that don't need React: vendor-name matching, grouping search results by product, and the
// cart's notices. Tested by test/priceList/priceListLogic.test.ts (npm run test:pricelist).

export type VendorOption = {
  name: string;
  inPurchasing: boolean;
  priceList: { id: number; originalName: string; productCount: number; createdAt: string } | null;
  columnsSaved: boolean;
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

export type OfferGroup = { key: string; upc: string | null; offers: SearchOffer[]; bestPrice: number };

/**
 * Search results grouped by product. Offers inside a group are cheapest first; groups keep the order of their
 * cheapest offer (the server sends cheapest first).
 */
export const groupOffers = (offers: SearchOffer[]): OfferGroup[] => {
  const groups: OfferGroup[] = [];
  const byKey = new Map<string, OfferGroup>();
  offers.forEach((offer) => {
    const key = upcKey(offer.upc);
    const existing = key ? byKey.get(key) : undefined;
    if (existing) {
      existing.offers.push(offer);
      existing.bestPrice = Math.min(existing.bestPrice, Number(offer.price));
      return;
    }
    const group: OfferGroup = { key: key ? `upc:${key}` : `offer:${offer.id}`, upc: offer.upc || null, offers: [offer], bestPrice: Number(offer.price) };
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

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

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
