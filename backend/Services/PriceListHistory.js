"use strict";

// Price List: vendor price history (Dec 10, 2026). Table priceListPriceHistory (migration
// 20261210_pricelist_030_price_history.js explains each column).
//
// Recording: after a vendor's list is saved, each item's price is compared with the latest row for that item.
//   Same price, and the item was on the vendor's previous list -> that row's lastSeenAt moves to this list's date.
//   Otherwise (new item, new price, or back after missing from a list) -> a new row starts at this list's date.
//   Example: $12.50 on the Dec 1 and Dec 10 lists, $13.25 on Dec 11 -> two rows: $12.50 Dec 1-Dec 10, $13.25 Dec 11.
// An item listed twice in one file counts at its lowest price.
// Removing a vendor's current list removes the rows only it started and puts back the rows it only confirmed.
//
// Recording and reading never break an upload or a search: if the table is missing (the backend was deployed
// before `npm run migrate`), they log the problem and carry on without history.
//
// Tables are read with separate queries joined here (other Price List tables differ in collation).

const { QueryTypes } = require("sequelize");
const { upcVariants } = require("./PriceListStock");
const { normalizeName } = require("./PriceListFileParser");

const CHUNK = 1000;
const INSERT_CHUNK = 500;
/** The most vendor items one graph asks for (a card holds a few vendors). */
const MAX_KEYS = 50;
/** The most invoice prices shown as "what we paid" dots. */
const MAX_PAID = 200;

const chunks = (list, size = CHUNK) => {
  const parts = [];
  for (let i = 0; i < list.length; i += size) parts.push(list.slice(i, i + size));
  return parts;
};

const select = async (sequelize, sql, replacements, transaction) =>
  sequelize.query(sql, { type: QueryTypes.SELECT, replacements, transaction });

const selectInChunks = async (sequelize, sql, list, replacements = {}, transaction) => {
  const rows = [];
  for (const part of chunks(list)) {
    // eslint-disable-next-line no-await-in-loop
    rows.push(...(await select(sequelize, sql, { ...replacements, list: part }, transaction)));
  }
  return rows;
};

const money = (value) => Math.round(Number(value) * 100) / 100;

/** One price per vendor item in a list: { identityKey -> { identityKey, vendorName, upc, productName, price } }. */
const pricesByItem = (offers) => {
  const items = new Map();
  offers.forEach((offer) => {
    if (!offer.identityKey) return;
    const price = money(offer.price);
    const seen = items.get(offer.identityKey);
    if (seen && seen.price <= price) return;
    items.set(offer.identityKey, {
      identityKey: offer.identityKey,
      vendorName: offer.vendorName,
      upc: offer.upc || null,
      productName: offer.productName || null,
      price,
    });
  });
  return items;
};

/** The latest history row of each of these items. */
const latestRows = (sequelize, keys, transaction) =>
  selectInChunks(
    sequelize,
    `SELECT h.id, h.identityKey, h.price, h.lastUploadId
       FROM priceListPriceHistory h
       JOIN (SELECT MAX(id) AS id FROM priceListPriceHistory WHERE identityKey IN (:list) GROUP BY identityKey) latest
         ON latest.id = h.id`,
    keys,
    {},
    transaction
  );

/**
 * Records a vendor's newly saved list. previousUploadIds: the vendor's list(s) it replaced (none when the vendor had
 * no list). Returns { added, confirmed }, or null when the history could not be written (logged).
 */
const recordUpload = async ({ sequelize, uploadId, uploadedAt, offers, previousUploadIds = [] }) => {
  try {
    const items = pricesByItem(offers);
    if (items.size === 0) return { added: 0, confirmed: 0 };
    const previous = new Set(previousUploadIds.map(Number));
    const at = new Date(uploadedAt);
    return await sequelize.transaction(async (transaction) => {
      const latest = new Map((await latestRows(sequelize, [...items.keys()], transaction)).map((row) => [row.identityKey, row]));
      const confirm = [];
      const add = [];
      items.forEach((item, key) => {
        const last = latest.get(key);
        const onPreviousList = Boolean(last) && previous.has(Number(last.lastUploadId));
        if (onPreviousList && money(last.price) === item.price) confirm.push(last.id);
        else add.push({ ...item, followsGap: last && !onPreviousList ? 1 : 0 });
      });

      for (const part of chunks(confirm)) {
        // Assignments run left to right: prev* keep the values from before this list.
        // eslint-disable-next-line no-await-in-loop
        await sequelize.query(
          `UPDATE priceListPriceHistory
              SET prevLastSeenAt = lastSeenAt, prevLastUploadId = lastUploadId, lastSeenAt = :at, lastUploadId = :uploadId,
                  updatedAt = NOW()
            WHERE id IN (:list)`,
          { replacements: { at, uploadId, list: part }, transaction }
        );
      }

      for (const part of chunks(add, INSERT_CHUNK)) {
        const values = [];
        const placeholders = part.map((row) => {
          values.push(row.identityKey, row.vendorName, row.upc, row.productName, row.price, at, at, uploadId, uploadId, row.followsGap);
          return "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())";
        });
        // eslint-disable-next-line no-await-in-loop
        await sequelize.query(
          `INSERT INTO priceListPriceHistory
             (identityKey, vendorName, upc, productName, price, firstSeenAt, lastSeenAt, firstUploadId, lastUploadId, followsGap,
              createdAt, updatedAt)
           VALUES ${placeholders.join(", ")}`,
          { replacements: values, transaction }
        );
      }
      return { added: add.length, confirmed: confirm.length };
    });
  } catch (error) {
    console.error(`Price history: list ${uploadId} was saved but its prices were not recorded:`, error.message);
    return null;
  }
};

/** A vendor's current list was removed: drop the rows it started, put back the rows it only confirmed. */
const forgetUpload = async ({ sequelize, uploadId }) => {
  try {
    return await sequelize.transaction(async (transaction) => {
      const [removed] = await sequelize.query("DELETE FROM priceListPriceHistory WHERE firstUploadId = :uploadId", {
        replacements: { uploadId },
        transaction,
      });
      await sequelize.query(
        `UPDATE priceListPriceHistory
            SET lastSeenAt = prevLastSeenAt, lastUploadId = prevLastUploadId, prevLastSeenAt = NULL, prevLastUploadId = NULL,
                updatedAt = NOW()
          WHERE lastUploadId = :uploadId AND prevLastUploadId IS NOT NULL`,
        { replacements: { uploadId }, transaction }
      );
      return { removed: removed?.affectedRows ?? null };
    });
  } catch (error) {
    console.error(`Price history: list ${uploadId} was removed but its prices were not taken out of the history:`, error.message);
    return null;
  }
};

/**
 * "Since last list" for search results: for each offer ({ id, identityKey, priceListUploadId }) whose current list
 * brought a new price, { previousPrice, previousSeenAt } (the price on the last list before, and that list's date).
 * Map keyed by offer id; offers without a change are left out. Empty when the history can't be read (logged).
 */
const priceChanges = async ({ sequelize, offers }) => {
  const result = new Map();
  if (offers.length === 0) return result;
  try {
    const keys = [...new Set(offers.map((offer) => offer.identityKey).filter(Boolean))];
    const rows = await selectInChunks(
      sequelize,
      `SELECT identityKey, price, firstUploadId, lastSeenAt, rn FROM (
         SELECT identityKey, price, firstUploadId, lastSeenAt, ROW_NUMBER() OVER (PARTITION BY identityKey ORDER BY id DESC) AS rn
           FROM priceListPriceHistory
          WHERE identityKey IN (:list)
       ) ranked
       WHERE rn <= 2`,
      keys
    );
    const byKey = new Map();
    rows.forEach((row) => {
      const entry = byKey.get(row.identityKey) || {};
      if (Number(row.rn) === 1) entry.latest = row;
      else entry.before = row;
      byKey.set(row.identityKey, entry);
    });
    offers.forEach((offer) => {
      const { latest, before } = byKey.get(offer.identityKey) || {};
      if (!latest || !before) return;
      if (Number(latest.firstUploadId) !== Number(offer.priceListUploadId)) return;
      if (money(latest.price) === money(before.price)) return;
      result.set(offer.id, { previousPrice: money(before.price), previousSeenAt: before.lastSeenAt });
    });
  } catch (error) {
    console.error("Price history: price changes could not be read:", error.message);
  }
  return result;
};

/**
 * The price history for one search card.
 *   keys  the card's vendor items (identityKeys), at most MAX_KEYS
 *   upc   the card's UPC: other vendors' items with the same UPC are included (even ones no longer listed)
 *   skus  our products on the card: items linked to them by hand are included, and (withCost only) what we paid
 * Items linked by hand to a different product of ours are left out. Returns
 *   { series: [{ identityKey, vendorName, vendorNumber, productName, segments: [{ price, from, to, current, followsGap }] }],
 *     paid: [{ sku, price, vendorName, invoice, date }] | undefined, since }
 * `current` marks the segment of a vendor's active list (its price still holds today). `vendorNumber` is the vendor's
 * place in the order vendors first sent a list (0 for the first; null for a vendor with no list since Dec 9, 2026),
 * so the graph can give each vendor the same colour on every card.
 */
const historyFor = async ({ sequelize, keys = [], upc = null, skus = [], withCost = false }) => {
  const wanted = new Set(keys.filter(Boolean));
  const ours = [...new Set(skus.filter(Boolean))];
  const variants = upc ? upcVariants(upc) : [];
  const [byUpc, linkedHere] = await Promise.all([
    variants.length
      ? select(sequelize, "SELECT DISTINCT identityKey FROM priceListPriceHistory WHERE upc IN (:variants)", { variants })
      : [],
    ours.length ? select(sequelize, "SELECT identityKey FROM priceListProductLinks WHERE sku IN (:ours)", { ours }) : [],
  ]);
  byUpc.forEach((row) => wanted.add(row.identityKey));
  linkedHere.forEach((row) => wanted.add(row.identityKey));

  let itemKeys = [...wanted];
  if (itemKeys.length > 0) {
    // An item linked by hand to another product of ours belongs on that product's card.
    const links = await selectInChunks(sequelize, "SELECT identityKey, sku FROM priceListProductLinks WHERE identityKey IN (:list)", itemKeys);
    const elsewhere = new Set(links.filter((link) => !ours.includes(link.sku)).map((link) => link.identityKey));
    itemKeys = itemKeys.filter((key) => !elsewhere.has(key));
  }

  const [rows, active, vendorOrder] = await Promise.all([
    itemKeys.length
      ? selectInChunks(
          sequelize,
          `SELECT identityKey, vendorName, productName, price, firstSeenAt, lastSeenAt, lastUploadId, followsGap
             FROM priceListPriceHistory WHERE identityKey IN (:list) ORDER BY identityKey, id`,
          itemKeys
        )
      : [],
    select(sequelize, "SELECT id FROM priceListUploads WHERE isActive = 1 AND status = 'completed'"),
    // One row per vendor, made on the vendor's first list (and kept), so its order never changes.
    select(sequelize, "SELECT normalizedVendorName FROM priceListVendorSettings ORDER BY id"),
  ]);
  const activeIds = new Set(active.map((row) => Number(row.id)));
  const vendorNumbers = new Map(vendorOrder.map((row, i) => [row.normalizedVendorName, i]));

  const series = new Map();
  rows.forEach((row) => {
    const entry = series.get(row.identityKey) || {
      identityKey: row.identityKey,
      vendorName: row.vendorName,
      vendorNumber: null,
      productName: row.productName,
      segments: [],
    };
    entry.vendorName = row.vendorName;
    entry.vendorNumber = vendorNumbers.has(normalizeName(row.vendorName)) ? vendorNumbers.get(normalizeName(row.vendorName)) : null;
    entry.productName = row.productName;
    entry.segments.push({
      price: money(row.price),
      from: row.firstSeenAt,
      to: row.lastSeenAt,
      current: activeIds.has(Number(row.lastUploadId)),
      followsGap: Boolean(Number(row.followsGap)),
    });
    series.set(row.identityKey, entry);
  });
  // Only the newest segment of an item can be current.
  series.forEach((entry) => entry.segments.forEach((segment, i) => {
    if (i < entry.segments.length - 1) segment.current = false;
  }));

  const result = {
    series: [...series.values()].sort((a, b) => a.vendorName.localeCompare(b.vendorName) || a.identityKey.localeCompare(b.identityKey)),
    since: rows.reduce((earliest, row) => (!earliest || row.firstSeenAt < earliest ? row.firstSeenAt : earliest), null),
  };
  if (withCost) {
    result.paid = ours.length
      ? (
          await select(
            sequelize,
            `SELECT sku, price, vendorName, vendorInvoiceNumber AS invoice, createdAt AS date
               FROM ProductVendorPrices WHERE isActive = 1 AND sku IN (:ours) ORDER BY createdAt DESC, id DESC LIMIT ${MAX_PAID}`,
            { ours }
          )
        )
          .map((row) => ({ ...row, price: money(row.price) }))
          .reverse()
      : [];
  }
  return result;
};

module.exports = { MAX_KEYS, pricesByItem, recordUpload, forgetUpload, priceChanges, historyFor };
