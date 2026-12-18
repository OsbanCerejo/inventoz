"use strict";

// Keeps the slim TikTok analytics tables up to date.
//
// TikTok analytics used to add up all shipment items and scans ever imported on every request.
// These four small tables hold the same numbers already grouped, one row per shipment / per unit
// sold / per shipment and sorter, so a chart only reads the rows for the dates it shows:
//
//   tiktokAnalyticsShipments           one row per shipment (from tiktokShipmentItems)
//   tiktokAnalyticsShipmentCategories  lines and units per shipment and item category
//   tiktokAnalyticsUnits               one row per fulfilled scan (one unit sold)
//   tiktokAnalyticsSorterTimes         scan count and first/last scan per shipment and sorter
//
// How they stay current (nothing in the fulfillment screens writes to them):
//   - ensureFresh() runs before each analytics request. It looks up the shipments whose items or
//     scans changed since the last update (by updatedAt) and recomputes only those, usually a few
//     dozen. Requests arriving while an update runs wait for that same update.
//   - If the tables are empty (first start after the migration) it builds them completely.
//   - rebuildNow() rebuilds everything; the nightly cron calls it as a safety net (for example
//     for deleted imports, which leave no updatedAt behind).
//
// All work runs on the reports lane (utils/reportsDb.js), never on the main connection pool.
// Reads are plain SELECTs, so they never lock the rows sorters are working on.

const reportsDb = require("../utils/reportsDb");
const summaryRuns = require("../core/summaryRuns");
const { TikTokShipmentItem, TikTokShipmentScan } = require("../models");

const quoted = (model) => {
  const t = model.getTableName();
  return `\`${typeof t === "string" ? t : t.tableName}\``;
};
const SOURCE = { items: quoted(TikTokShipmentItem), scans: quoted(TikTokShipmentScan) };
const SUMMARY = {
  shipments: "`tiktokAnalyticsShipments`",
  categories: "`tiktokAnalyticsShipmentCategories`",
  units: "`tiktokAnalyticsUnits`",
  sorters: "`tiktokAnalyticsSorterTimes`",
};

const FRESH_MS = 5 * 1000;            // an update finished this recently is reused
const OVERLAP_MS = 2 * 60 * 1000;     // also re-check changes from just before the last update
const BATCH_SHIPMENTS = 300;          // shipments recomputed per round
const FULL_REBUILD_ABOVE = 5000;      // more changed shipments than this: rebuild everything
const INSERT_CHUNK = 500;
// A full rebuild reads all history, which can take longer than the reports lane's normal limit.
const LONG_READ = "/*+ MAX_EXECUTION_TIME(600000) */";

// Same definition the analytics have always used for a fulfilled TikTok scan.
const fulfilled = (a) => `${a}.result = 'matched'
  AND ${a}.productSku IS NOT NULL AND ${a}.productSku <> ''
  AND ${a}.previousQuantity IS NOT NULL
  AND ${a}.newQuantity = ${a}.previousQuantity - 1`;

const esc = (v) => reportsDb.escape(v);

// SQL condition limiting rows to the given shipments (null = all shipments).
function forShipments(keys, alias = "") {
  if (!keys) return "1 = 1";
  const p = alias ? `${alias}.` : "";
  const ids = [...new Set(keys.map((k) => k.shipmentId))].map(esc).join(", ");
  const tuples = keys.map((k) => `(${esc(k.tiktokShowId)}, ${esc(k.importId)}, ${esc(k.shipmentId)})`).join(", ");
  return `${p}shipmentId IN (${ids}) AND (${p}tiktokShowId, ${p}importId, ${p}shipmentId) IN (${tuples})`;
}

async function select(sql, transaction) {
  return reportsDb.query(sql, { type: reportsDb.QueryTypes.SELECT, transaction });
}

// ─── Reading the source tables ───────────────────────────────────────────────

function readShipments(keys, t, hint) {
  return select(`
    SELECT ${hint}
      tsi.tiktokShowId, tsi.importId, tsi.shipmentId,
      MIN(tsi.placedAt)  AS firstPlacedAt,
      MAX(tsi.placedAt)  AS lastPlacedAt,
      MAX(tsi.createdAt) AS importedAt,
      MAX(tsi.closedAt)  AS closedAt,
      MAX(tsi.closedBy)  AS closedBy,
      MAX(tsi.itemCategory) AS itemCategory,
      GROUP_CONCAT(DISTINCT COALESCE(tsi.itemCategory,'others') ORDER BY COALESCE(tsi.itemCategory,'others') SEPARATOR ', ') AS categories,
      MAX(CASE WHEN COALESCE(tsi.itemCategory,'others') <> 'random_giveaway' THEN 1 ELSE 0 END) AS hasNonGiveaway,
      MAX(CASE WHEN tsi.status = 'pending_review' THEN 1 ELSE 0 END) AS hasPendingReview,
      COUNT(*) AS lineCount,
      COALESCE(SUM(tsi.expectedQty), 0) AS totalUnits,
      MAX(tsi.state) AS state,
      MAX(tsi.city) AS city,
      MAX(tsi.paymentMethod) AS paymentMethod
    FROM ${SOURCE.items} tsi
    WHERE ${forShipments(keys, "tsi")}
    GROUP BY tsi.tiktokShowId, tsi.importId, tsi.shipmentId
  `, t);
}

function readCategories(keys, t, hint) {
  return select(`
    SELECT ${hint}
      tsi.tiktokShowId, tsi.importId, tsi.shipmentId,
      COALESCE(tsi.itemCategory, 'others') AS itemCategory,
      COUNT(*) AS lineCount,
      SUM(tsi.expectedQty) AS totalUnits
    FROM ${SOURCE.items} tsi
    WHERE ${forShipments(keys, "tsi")}
    GROUP BY tsi.tiktokShowId, tsi.importId, tsi.shipmentId, COALESCE(tsi.itemCategory, 'others')
  `, t);
}

// One row per fulfilled scan, with how many fulfilled scans share its sticker (bundles have more
// than one) and its shipment (the $0.30 TikTok fee is split across them), plus the shipment's
// first and last order time and category.
function readUnits(keys, t, hint) {
  return select(`
    SELECT ${hint}
      tss.id AS scanId, tss.tiktokShowId, tss.importId, tss.shipmentId,
      tss.auctionStickerNumber, tss.productSku, tss.soldPrice, tss.userId, tss.tracking,
      tss.createdAt AS scannedAt,
      sc.n AS stickerScanCount,
      sh.n AS shipmentScanCount,
      s.firstPlacedAt, s.lastPlacedAt, s.itemCategory
    FROM ${SOURCE.scans} tss
    JOIN (
      SELECT x.tiktokShowId, x.importId, x.shipmentId, COUNT(*) AS n
      FROM ${SOURCE.scans} x
      WHERE ${fulfilled("x")} AND ${forShipments(keys, "x")}
      GROUP BY x.tiktokShowId, x.importId, x.shipmentId
    ) sh ON sh.tiktokShowId = tss.tiktokShowId AND sh.importId = tss.importId AND sh.shipmentId = tss.shipmentId
    LEFT JOIN (
      SELECT x.tiktokShowId, x.importId, x.shipmentId, x.auctionStickerNumber, COUNT(*) AS n
      FROM ${SOURCE.scans} x
      WHERE ${fulfilled("x")} AND ${forShipments(keys, "x")}
      GROUP BY x.tiktokShowId, x.importId, x.shipmentId, x.auctionStickerNumber
    ) sc ON sc.tiktokShowId = tss.tiktokShowId AND sc.importId = tss.importId
        AND sc.shipmentId = tss.shipmentId AND sc.auctionStickerNumber = tss.auctionStickerNumber
    LEFT JOIN (
      SELECT tsi.tiktokShowId, tsi.importId, tsi.shipmentId,
        MIN(tsi.placedAt) AS firstPlacedAt, MAX(tsi.placedAt) AS lastPlacedAt, MAX(tsi.itemCategory) AS itemCategory
      FROM ${SOURCE.items} tsi
      WHERE ${forShipments(keys, "tsi")}
      GROUP BY tsi.tiktokShowId, tsi.importId, tsi.shipmentId
    ) s ON s.tiktokShowId = tss.tiktokShowId AND s.importId = tss.importId AND s.shipmentId = tss.shipmentId
    WHERE ${fulfilled("tss")}
      AND tss.importId IS NOT NULL
      AND ${forShipments(keys, "tss")}
  `, t);
}

function readSorterTimes(keys, t, hint) {
  return select(`
    SELECT ${hint}
      tss.tiktokShowId, tss.importId, tss.shipmentId, tss.userId,
      COUNT(*) AS totalScans,
      MIN(tss.createdAt) AS firstScanAt,
      MAX(tss.createdAt) AS lastScanAt
    FROM ${SOURCE.scans} tss
    WHERE tss.shipmentId IS NOT NULL AND tss.shipmentId <> ''
      AND tss.importId IS NOT NULL
      AND ${forShipments(keys, "tss")}
    GROUP BY tss.tiktokShowId, tss.importId, tss.shipmentId, tss.userId
  `, t);
}

// ─── Writing the summary tables ──────────────────────────────────────────────

const COLUMNS = {
  shipments: ["tiktokShowId", "importId", "shipmentId", "firstPlacedAt", "lastPlacedAt", "importedAt", "closedAt", "closedBy",
    "itemCategory", "categories", "hasNonGiveaway", "hasPendingReview", "lineCount", "totalUnits", "state", "city", "paymentMethod", "refreshedAt"],
  categories: ["tiktokShowId", "importId", "shipmentId", "itemCategory", "lineCount", "totalUnits"],
  units: ["scanId", "tiktokShowId", "importId", "shipmentId", "auctionStickerNumber", "productSku", "soldPrice", "userId", "tracking",
    "scannedAt", "stickerScanCount", "shipmentScanCount", "firstPlacedAt", "lastPlacedAt", "itemCategory"],
  sorters: ["tiktokShowId", "importId", "shipmentId", "userId", "totalScans", "firstScanAt", "lastScanAt"],
};

async function insertRows(table, columns, rows, transaction) {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const values = rows.slice(i, i + INSERT_CHUNK)
      .map((r) => `(${columns.map((c) => esc(r[c] === undefined ? null : r[c])).join(", ")})`)
      .join(",\n");
    await reportsDb.query(`INSERT INTO ${table} (${columns.map((c) => `\`${c}\``).join(", ")}) VALUES ${values}`, { transaction });
  }
}

// Reads the given shipments (null = all) from one consistent snapshot, then replaces their rows
// in the summary tables in one transaction, so a chart never sees a half-updated shipment.
async function rebuild(keys, refreshedAt) {
  const hint = keys ? "" : LONG_READ;
  const data = await reportsDb.transaction(async (t) => ({
    shipments: await readShipments(keys, t, hint),
    categories: await readCategories(keys, t, hint),
    units: await readUnits(keys, t, hint),
    sorters: await readSorterTimes(keys, t, hint),
  }));
  data.shipments.forEach((r) => { r.refreshedAt = refreshedAt; });

  await reportsDb.transaction(async (t) => {
    for (const name of ["units", "categories", "sorters", "shipments"]) {
      await reportsDb.query(`DELETE FROM ${SUMMARY[name]} WHERE ${forShipments(keys)}`, { transaction: t });
    }
    for (const name of ["shipments", "categories", "units", "sorters"]) {
      await insertRows(SUMMARY[name], COLUMNS[name], data[name], t);
    }
  });
  return data;
}

// ─── Keeping it fresh ────────────────────────────────────────────────────────

const state = {
  watermark: undefined, // undefined = not loaded yet; null = tables empty; Date = last update start
  lastDoneAt: 0,
  running: null,
};

async function loadWatermark() {
  const [row] = await select(`SELECT MAX(refreshedAt) AS w FROM ${SUMMARY.shipments}`);
  return row && row.w ? new Date(row.w) : null;
}

async function changedShipments(since) {
  const rows = await reportsDb.query(`
    SELECT tiktokShowId, importId, shipmentId FROM ${SOURCE.items}
    WHERE updatedAt >= :since
    UNION
    SELECT tiktokShowId, importId, shipmentId FROM ${SOURCE.scans}
    WHERE updatedAt >= :since AND shipmentId IS NOT NULL AND shipmentId <> '' AND importId IS NOT NULL
  `, { replacements: { since }, type: reportsDb.QueryTypes.SELECT });
  return rows;
}

async function rebuildAll(reason) {
  const startedAt = new Date();
  const t0 = Date.now();
  const data = await rebuild(null, startedAt);
  state.watermark = startedAt;
  console.log(`[TikTok analytics summary] ${reason}: ${data.shipments.length} shipments, ${data.units.length} units sold, `
    + `${data.sorters.length} sorter timings in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

async function updateChanged() {
  if (state.watermark === undefined) state.watermark = await loadWatermark();
  if (state.watermark === null) return rebuildAll("first build");

  const startedAt = new Date();
  const keys = await changedShipments(new Date(state.watermark.getTime() - OVERLAP_MS));
  if (keys.length > FULL_REBUILD_ABOVE) return rebuildAll(`full rebuild (${keys.length} shipments changed)`);
  for (let i = 0; i < keys.length; i += BATCH_SHIPMENTS) {
    await rebuild(keys.slice(i, i + BATCH_SHIPMENTS), startedAt);
  }
  state.watermark = startedAt;
  return undefined;
}

function explain(err) {
  const code = err && (err.original ? err.original.code : err.code);
  if (code === "ER_NO_SUCH_TABLE") {
    return "summary tables are missing; run the migration 20261129_create_tiktok_analytics_summary_tables";
  }
  return (err && err.message) || String(err);
}

function run(job, label) {
  const previous = state.running || Promise.resolve();
  const next = previous.then(job).catch((err) => {
    console.error(`[TikTok analytics summary] ${label} failed: ${explain(err)}`);
  }).finally(() => {
    state.lastDoneAt = Date.now();
    if (state.running === next) state.running = null;
  });
  state.running = next;
  summaryRuns.track("TikTok summary", next); // a SKU change waits while this runs
  return next;
}

// Call before reading the summary tables. Never throws: if an update fails, the charts use the
// last good data and the error is logged.
function ensureFresh() {
  if (state.running) return state.running;
  if (Date.now() - state.lastDoneAt < FRESH_MS) return Promise.resolve();
  return run(updateChanged, "update");
}

function rebuildNow(reason = "rebuild") {
  return run(() => rebuildAll(reason), reason);
}

module.exports = { ensureFresh, rebuildNow, SUMMARY };
