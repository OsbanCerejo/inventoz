"use strict";

// Price List step 2 (Dec 9, 2026): vendors' offers matched to our products, and the Reorder list.
//
// Matching: an offer linked by hand (priceListProductLinks, by the offer's identityKey) belongs to that product only.
// Otherwise it matches every active product with the same UPC, leading zeros ignored ("012345678905" and
// "12345678905" are the same UPC). UPCs shorter than 6 characters ("0", "N/A") never match.
//
// Sold per month: the average of the last 3 full months in skuSalesSummary (TikTok, Whatnot, eBay, Walmart, rebuilt
// nightly at 2 AM). HBA orders are not in it.
//
// Reorder: an active product is listed when it is below its minimum (only when "Track quantity" is on, as Low Stock
// does) or when it would run out within the chosen weeks at its sales rate (a month counts as 4 weeks). It suggests
// enough for those weeks of sales, never less than refilling to the minimum: 3 on hand, minimum 12, 30 sold a month,
// 4 weeks -> max(12 - 3, 30 - 3) = 27.
//
// Cost figures (last price paid, average cost) are added only when the caller passes withCost: the route passes it
// for users with the pricing permission.
//
// Tables are read with separate queries joined here: ProductVendorPrices uses a different collation from Products,
// so a SQL join between them can fail.

const { QueryTypes } = require("sequelize");

const SALES_MONTHS = 3;
const WEEKS_PER_MONTH = 4;
const DEFAULT_WEEKS = 4;
const MIN_WEEKS = 1;
const MAX_WEEKS = 26;
const REORDER_LIMIT = 2000;
const CHUNK = 1000;
const MIN_UPC_LENGTH = 6;

const cleanUpc = (value) =>
  String(value ?? "")
    .replace(/[\s\-.'"`]/g, "")
    .trim()
    .toUpperCase();

/** The comparable form of a UPC: digits without leading zeros, other codes upper case. "" when too short to trust. */
const upcKey = (value) => {
  const cleaned = cleanUpc(value);
  const key = /^\d+$/.test(cleaned) ? cleaned.replace(/^0+/, "") : cleaned;
  return key.length >= MIN_UPC_LENGTH ? key : "";
};

/** The spellings a UPC may be stored under (with and without leading zeros), for an indexed IN (...) lookup. */
const upcVariants = (value) => {
  const cleaned = cleanUpc(value);
  const key = upcKey(cleaned);
  if (!key) return [];
  const variants = new Set([cleaned, key]);
  if (/^\d+$/.test(key)) {
    [8, 11, 12, 13, 14].forEach((length) => {
      if (length > key.length) variants.add(key.padStart(length, "0"));
    });
  }
  return [...variants];
};

const clampWeeks = (value) => {
  const weeks = Math.round(Number(value));
  if (!Number.isFinite(weeks)) return DEFAULT_WEEKS;
  return Math.min(MAX_WEEKS, Math.max(MIN_WEEKS, weeks));
};

const toInt = (value) => {
  const number = parseInt(String(value ?? "").trim(), 10);
  return Number.isFinite(number) ? number : 0;
};

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * Whether a product needs buying, and how many. null when it does not.
 * minimum counts only when tracked (the product's "Track quantity" switch, as for Low Stock).
 */
const reorderNeed = ({ onHand, minimum, tracked = true, soldPerMonth, weeks }) => {
  const min = tracked && minimum > 0 ? minimum : 0;
  const rate = soldPerMonth > 0 ? soldPerMonth : 0;
  const belowMinimum = min > 0 && onHand < min;
  const coverTarget = Math.ceil((rate * weeks) / WEEKS_PER_MONTH - 1e-9);
  const runningOut = rate > 0 && onHand < coverTarget;
  if (!belowMinimum && !runningOut) return null;
  const suggested = Math.max(min - onHand, coverTarget - onHand, 1);
  const weeksLeft = rate > 0 ? round1(Math.max(onHand, 0) / (rate / WEEKS_PER_MONTH)) : null;
  return { belowMinimum, runningOut, suggested, weeksLeft };
};

/** The last SALES_MONTHS full months before `now`, as year * 12 + (month - 1). */
const salesWindow = (now = new Date()) => {
  const current = now.getFullYear() * 12 + now.getMonth();
  const label = (period) => `${Math.floor(period / 12)}-${String((period % 12) + 1).padStart(2, "0")}`;
  return { from: current - SALES_MONTHS, to: current - 1, fromLabel: label(current - SALES_MONTHS), toLabel: label(current - 1) };
};

const chunks = (list, size = CHUNK) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const queryInChunks = async (sequelize, sql, list, replacements = {}) => {
  const unique = [...new Set(list.filter((value) => value !== null && value !== undefined && value !== ""))];
  const rows = [];
  for (const part of chunks(unique)) {
    rows.push(...(await sequelize.query(sql, { type: QueryTypes.SELECT, replacements: { ...replacements, list: part } })));
  }
  return rows;
};

const PRODUCT_COLUMNS =
  "sku, brand, itemName, sizeOz, sizeMl, upc, quantity, trackQuantity, minimumQuantity, averagePrice";

const productsBySkus = (sequelize, skus) =>
  queryInChunks(sequelize, `SELECT ${PRODUCT_COLUMNS} FROM Products WHERE isActive = 1 AND sku IN (:list)`, skus);

const productsByUpcs = (sequelize, upcs) =>
  queryInChunks(
    sequelize,
    `SELECT ${PRODUCT_COLUMNS} FROM Products WHERE isActive = 1 AND upc IN (:list)`,
    upcs.flatMap(upcVariants)
  );

/** Map sku -> units sold per month (average of the sales window). Every selling SKU when skus is null. */
const soldPerMonth = async (sequelize, skus, now) => {
  const { from, to } = salesWindow(now);
  const sql = `SELECT sku, SUM(qty) AS qty FROM skuSalesSummary
    WHERE (year * 12 + month - 1) BETWEEN :from AND :to ${skus ? "AND sku IN (:list)" : ""}
    GROUP BY sku`;
  const rows = skus
    ? await queryInChunks(sequelize, sql, skus, { from, to })
    : await sequelize.query(sql, { type: QueryTypes.SELECT, replacements: { from, to } });
  const map = new Map();
  rows.forEach((row) => {
    const qty = Number(row.qty) || 0;
    if (qty > 0) map.set(row.sku, round1(qty / SALES_MONTHS));
  });
  return map;
};

/** Map sku -> the latest price paid (ProductVendorPrices, active rows, newest entry). */
const lastPaid = async (sequelize, skus) => {
  const rows = await queryInChunks(
    sequelize,
    `SELECT p.sku, p.price, p.vendorName, p.createdAt FROM ProductVendorPrices p
       JOIN (SELECT MAX(id) AS id FROM ProductVendorPrices WHERE isActive = 1 AND sku IN (:list) GROUP BY sku) latest
         ON latest.id = p.id`,
    skus
  );
  return new Map(
    rows.map((row) => [row.sku, { price: Number(row.price), vendorName: row.vendorName || null, date: row.createdAt }])
  );
};

const sizeText = (product) => {
  if (product.sizeMl) return `${product.sizeMl} ml`;
  if (product.sizeOz) return `${product.sizeOz} oz`;
  return null;
};

/** What the Price List shows about one of our products. */
const shapeProduct = (product, { sales, paid, withCost }) => {
  const tracked = Boolean(Number(product.trackQuantity));
  const minimum = tracked && Number(product.minimumQuantity) > 0 ? Number(product.minimumQuantity) : null;
  const shaped = {
    sku: product.sku,
    brand: product.brand || null,
    itemName: product.itemName || null,
    size: sizeText(product),
    upc: product.upc || null,
    onHand: toInt(product.quantity),
    minimum,
    soldPerMonth: sales.get(product.sku) || 0,
  };
  if (withCost) {
    shaped.lastPaid = paid.get(product.sku) || null;
    shaped.averageCost = product.averagePrice === null || product.averagePrice === undefined ? null : Number(product.averagePrice);
  }
  return shaped;
};

const indexByUpc = (products) => {
  const map = new Map();
  products.forEach((product) => {
    const key = upcKey(product.upc);
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    if (!map.get(key).some((p) => p.sku === product.sku)) map.get(key).push(product);
  });
  return map;
};

const linksByKeys = async (sequelize, identityKeys) => {
  const rows = await queryInChunks(
    sequelize,
    "SELECT id, identityKey, sku FROM priceListProductLinks WHERE identityKey IN (:list)",
    identityKeys
  );
  return new Map(rows.map((row) => [row.identityKey, row]));
};

/**
 * For each offer ({ id, upc, identityKey }): { linkId, ours: [product...] }.
 * A hand link wins over the UPC match. Returns a Map keyed by offer id.
 */
const matchOffers = async ({ sequelize, offers, withCost = false, now = new Date() }) => {
  const result = new Map();
  if (offers.length === 0) return result;

  const links = await linksByKeys(sequelize, offers.map((offer) => offer.identityKey));
  const unlinked = offers.filter((offer) => !links.has(offer.identityKey));
  const [byUpcRows, linkedRows] = await Promise.all([
    productsByUpcs(sequelize, unlinked.map((offer) => offer.upc)),
    productsBySkus(sequelize, [...links.values()].map((link) => link.sku)),
  ]);
  const byUpc = indexByUpc(byUpcRows);
  const bySku = new Map([...byUpcRows, ...linkedRows].map((product) => [product.sku, product]));

  const skus = [...bySku.keys()];
  const [sales, paid] = await Promise.all([
    soldPerMonth(sequelize, skus, now),
    withCost ? lastPaid(sequelize, skus) : Promise.resolve(new Map()),
  ]);
  const shape = (product) => shapeProduct(product, { sales, paid, withCost });

  offers.forEach((offer) => {
    const link = links.get(offer.identityKey);
    if (link) {
      const product = bySku.get(link.sku);
      result.set(offer.id, { linkId: link.id, ours: product ? [shape(product)] : [] });
      return;
    }
    const matches = byUpc.get(upcKey(offer.upc)) || [];
    result.set(offer.id, { linkId: null, ours: matches.map(shape) });
  });
  return result;
};

const ACTIVE_OFFERS = `SELECT o.id, o.vendorName, o.upc, o.brand, o.productName, o.price, o.availableQty, o.identityKey
  FROM priceListOffers o
  JOIN priceListUploads u ON u.id = o.priceListUploadId AND u.isActive = 1 AND u.status = 'completed'`;

/**
 * The Reorder list: { weeks, sales: { from, to }, total, limit, rows }.
 * Each row is one of our products with what to buy and the vendor offers for it, cheapest first.
 */
const buildReorder = async ({ sequelize, weeks: requestedWeeks, withCost = false, now = new Date() }) => {
  const weeks = clampWeeks(requestedWeeks ?? DEFAULT_WEEKS);
  const window = salesWindow(now);

  // 1. Candidates: products with a minimum, and products that sold in the window.
  const sales = await soldPerMonth(sequelize, null, now);
  const [tracked, selling] = await Promise.all([
    sequelize.query(
      `SELECT ${PRODUCT_COLUMNS} FROM Products WHERE isActive = 1 AND trackQuantity = 1 AND minimumQuantity > 0`,
      { type: QueryTypes.SELECT }
    ),
    productsBySkus(sequelize, [...sales.keys()]),
  ]);
  const candidates = new Map([...tracked, ...selling].map((product) => [product.sku, product]));

  // 2. Which of them need buying.
  const needed = [];
  candidates.forEach((product) => {
    const shapedBase = shapeProduct(product, { sales, paid: new Map(), withCost: false });
    const need = reorderNeed({
      onHand: shapedBase.onHand,
      minimum: shapedBase.minimum || 0,
      tracked: true,
      soldPerMonth: shapedBase.soldPerMonth,
      weeks,
    });
    if (need) needed.push({ product, need });
  });

  // 3. Vendor offers for them: by hand link, else by UPC. An offer linked to another product is not theirs.
  const neededSkus = needed.map(({ product }) => product.sku);
  const linkRows = await queryInChunks(
    sequelize,
    "SELECT identityKey, sku FROM priceListProductLinks WHERE sku IN (:list)",
    neededSkus
  );
  const [upcOffers, linkedOffers] = await Promise.all([
    queryInChunks(
      sequelize,
      `${ACTIVE_OFFERS} WHERE o.upc IN (:list)`,
      needed.flatMap(({ product }) => upcVariants(product.upc))
    ),
    queryInChunks(sequelize, `${ACTIVE_OFFERS} WHERE o.identityKey IN (:list)`, linkRows.map((row) => row.identityKey)),
  ]);
  const offers = new Map([...upcOffers, ...linkedOffers].map((offer) => [offer.id, offer]));
  const offerLinks = await linksByKeys(sequelize, [...offers.values()].map((offer) => offer.identityKey));

  const neededByUpc = indexByUpc(needed.map(({ product }) => product));
  const neededBySku = new Map(needed.map(({ product }) => [product.sku, product]));
  const skusFor = ({ identityKey, upc }) => {
    const link = offerLinks.get(identityKey);
    if (link) return neededBySku.has(link.sku) ? [link.sku] : [];
    return (neededByUpc.get(upcKey(upc)) || []).map((product) => product.sku);
  };

  const offersBySku = new Map();
  offers.forEach((offer) => {
    skusFor(offer).forEach((sku) => {
      if (!offersBySku.has(sku)) offersBySku.set(sku, []);
      offersBySku.get(sku).push({
        offerId: offer.id,
        vendorName: offer.vendorName,
        productName: offer.productName,
        upc: offer.upc,
        price: Number(offer.price),
        availableQty: offer.availableQty === null || offer.availableQty === undefined ? null : Number(offer.availableQty),
      });
    });
  });

  // 4. What the cart already holds for each product (any vendor).
  const cartLines = await sequelize.query("SELECT identityKey, upc, quantity FROM priceListCartItems", {
    type: QueryTypes.SELECT,
  });
  const cartLinks = await linksByKeys(sequelize, cartLines.map((line) => line.identityKey));
  const inCart = new Map();
  cartLines.forEach((line) => {
    const link = cartLinks.get(line.identityKey);
    const skus = link
      ? (neededBySku.has(link.sku) ? [link.sku] : [])
      : (neededByUpc.get(upcKey(line.upc)) || []).map((product) => product.sku);
    skus.forEach((sku) => inCart.set(sku, (inCart.get(sku) || 0) + (Number(line.quantity) || 0)));
  });

  // 5. Rows, most urgent first: fewest weeks of stock left, then below minimum, then by name.
  const paid = withCost ? await lastPaid(sequelize, neededSkus) : new Map();
  const rows = needed.map(({ product, need }) => {
    const shaped = shapeProduct(product, { sales, paid, withCost });
    const productOffers = (offersBySku.get(product.sku) || []).sort(
      (a, b) => a.price - b.price || a.vendorName.localeCompare(b.vendorName)
    );
    const cart = inCart.get(product.sku) || 0;
    return {
      ...shaped,
      ...need,
      inCart: cart,
      toBuy: Math.max(need.suggested - cart, 0),
      offers: productOffers,
    };
  });
  const urgency = (row) => (row.weeksLeft === null ? (row.onHand <= 0 ? 0 : Number.POSITIVE_INFINITY) : row.weeksLeft);
  rows.sort(
    (a, b) =>
      urgency(a) - urgency(b) ||
      Number(b.belowMinimum) - Number(a.belowMinimum) ||
      String(a.brand || "").localeCompare(String(b.brand || "")) ||
      String(a.itemName || "").localeCompare(String(b.itemName || ""))
  );

  return {
    weeks,
    sales: { from: window.fromLabel, to: window.toLabel, months: SALES_MONTHS },
    total: rows.length,
    limit: REORDER_LIMIT,
    rows: rows.slice(0, REORDER_LIMIT),
  };
};

/** Our active products for the "Link to our product" picker: by SKU, UPC, brand or name. */
const findProducts = async ({ sequelize, query, limit = 20 }) => {
  const text = String(query || "").trim();
  if (!text) return [];
  const tokens = text.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const escapeLike = (value) => value.replace(/[\\%_]/g, (c) => `\\${c}`);
  const replacements = { exact: text, variants: upcVariants(text).length ? upcVariants(text) : [text], limit };
  const tokenSql = tokens
    .map((token, index) => {
      replacements[`t${index}`] = `%${escapeLike(token)}%`;
      return `LOWER(CONCAT_WS(' ', sku, alternativeSku, brand, itemName, upc)) LIKE :t${index}`;
    })
    .join(" AND ");
  return sequelize.query(
    `SELECT ${PRODUCT_COLUMNS} FROM Products
      WHERE isActive = 1 AND (sku = :exact OR upc IN (:variants) OR (${tokenSql}))
      ORDER BY (sku = :exact) DESC, brand, itemName
      LIMIT :limit`,
    { type: QueryTypes.SELECT, replacements }
  );
};

module.exports = {
  DEFAULT_WEEKS,
  MIN_WEEKS,
  MAX_WEEKS,
  SALES_MONTHS,
  upcKey,
  upcVariants,
  clampWeeks,
  reorderNeed,
  salesWindow,
  matchOffers,
  buildReorder,
  findProducts,
  shapeProduct,
};
