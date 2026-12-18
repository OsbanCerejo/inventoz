// Change SKU: the page's own thinking, without React or the server (tests: test/skuChange).

export interface Pair {
  from: string;
  to: string;
}

const HEADER = /^(old|from|current|sku)\b/i;

/**
 * A pasted list: one change per line, old SKU first. The two may be apart by a tab (from a spreadsheet), a comma, a
 * semicolon, an arrow or spaces. Empty lines and a header line are skipped. A line with one SKU keeps an empty new SKU;
 * extra words stay with the new SKU, so that the check says what is wrong.
 */
export const parseList = (text: string): Pair[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line, i) => line && !(i === 0 && HEADER.test(line) && !/\d/.test(line)))
    .map((line) => {
      const [from = "", ...rest] = line.split(/\s*(?:\t|,|;|→|->|=>)\s*|\s+/).filter(Boolean);
      return { from, to: rest.join(" ") };
    });

export interface ShipStationOrder {
  orderId?: number | string;
  orderNumber?: string;
  items?: { sku?: string | null }[];
}

const keyOf = (s: unknown) => String(s ?? "").trim().toUpperCase();

/** Orders waiting to be approved that name this SKU, also as a lot of it ("SKU_lot_of_3"). */
export const waitingOrders = (orders: ShipStationOrder[], sku: string): number => {
  const key = keyOf(sku);
  const names = (item: string) => item === key || item.startsWith(`${key}_LOT_OF_`) || item.startsWith(`${key}_QTY_`);
  return new Set(orders.filter((o) => (o.items || []).some((i) => names(keyOf(i?.sku)))).map((o) => o.orderId ?? o.orderNumber)).size;
};

export const LABELS_MAX = 300;
/** One label for each piece in stock, at least one. */
export const labelCopies = (stock: number): number => Math.min(LABELS_MAX, Math.max(1, Math.floor(stock) || 1));

/** The product as its new label shows it. */
export const withNewSku = <T extends { sku: string; itemName?: string | null }>(product: T, to: string): T => ({
  ...product,
  sku: to,
  itemName: product.itemName ? product.itemName.split(product.sku).join(to) : product.itemName,
});

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
