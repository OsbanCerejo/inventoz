"use strict";

// Slim summary tables for TikTok analytics (see Services/TikTokAnalyticsSummary.js).
// They are filled automatically by the backend: the first analytics request after deploy
// builds them from tiktokShipmentItems / tiktokShipmentScans, later requests update only the
// shipments that changed, and a nightly job rebuilds them.
//
// The two "updatedAt" indexes let the backend find changed shipments quickly. Adding the index
// to tiktokShipmentItems reads that whole table, so run this migration outside working hours.

const TABLE_OPTIONS = { charset: "utf8mb4", collate: "utf8mb4_unicode_ci" };

module.exports = {
  async up(queryInterface, Sequelize) {
    const { INTEGER, BIGINT, STRING, DATE, DECIMAL, TEXT, BOOLEAN } = Sequelize;
    const shipmentKey = {
      tiktokShowId: { type: INTEGER, allowNull: false },
      importId: { type: INTEGER, allowNull: false },
      shipmentId: { type: STRING(255), allowNull: false },
    };

    // One row per shipment (grouped from tiktokShipmentItems).
    await queryInterface.createTable("tiktokAnalyticsShipments", {
      tiktokShowId: { ...shipmentKey.tiktokShowId, primaryKey: true },
      importId: { ...shipmentKey.importId, primaryKey: true },
      shipmentId: { ...shipmentKey.shipmentId, primaryKey: true },
      firstPlacedAt: { type: DATE, allowNull: true },
      lastPlacedAt: { type: DATE, allowNull: true },
      importedAt: { type: DATE, allowNull: true },
      closedAt: { type: DATE, allowNull: true },
      closedBy: { type: STRING(255), allowNull: true },
      itemCategory: { type: STRING(255), allowNull: true },
      categories: { type: TEXT, allowNull: true },
      hasNonGiveaway: { type: BOOLEAN, allowNull: false, defaultValue: false },
      hasPendingReview: { type: BOOLEAN, allowNull: false, defaultValue: false },
      lineCount: { type: INTEGER, allowNull: false, defaultValue: 0 },
      totalUnits: { type: INTEGER, allowNull: false, defaultValue: 0 },
      state: { type: STRING(255), allowNull: true },
      city: { type: STRING(255), allowNull: true },
      paymentMethod: { type: STRING(255), allowNull: true },
      refreshedAt: { type: DATE, allowNull: false },
    }, TABLE_OPTIONS);
    await queryInterface.addIndex("tiktokAnalyticsShipments", ["closedAt"], { name: "idx_tas_closed_at" });
    await queryInterface.addIndex("tiktokAnalyticsShipments", ["refreshedAt"], { name: "idx_tas_refreshed_at" });

    // Line counts per shipment and item category (for Sorting analytics "item types").
    await queryInterface.createTable("tiktokAnalyticsShipmentCategories", {
      tiktokShowId: { ...shipmentKey.tiktokShowId, primaryKey: true },
      importId: { ...shipmentKey.importId, primaryKey: true },
      shipmentId: { ...shipmentKey.shipmentId, primaryKey: true },
      itemCategory: { type: STRING(255), allowNull: false, primaryKey: true },
      lineCount: { type: INTEGER, allowNull: false },
      totalUnits: { type: INTEGER, allowNull: true },
    }, TABLE_OPTIONS);

    // One row per fulfilled TikTok scan (one unit sold).
    await queryInterface.createTable("tiktokAnalyticsUnits", {
      scanId: { type: INTEGER, allowNull: false, primaryKey: true },
      ...shipmentKey,
      auctionStickerNumber: { type: STRING(255), allowNull: true },
      productSku: { type: STRING(255), allowNull: false },
      soldPrice: { type: DECIMAL(10, 2), allowNull: true },
      userId: { type: STRING(255), allowNull: true },
      tracking: { type: STRING(255), allowNull: true },
      scannedAt: { type: DATE, allowNull: true },
      stickerScanCount: { type: INTEGER, allowNull: true },
      shipmentScanCount: { type: INTEGER, allowNull: false },
      firstPlacedAt: { type: DATE, allowNull: true },
      lastPlacedAt: { type: DATE, allowNull: true },
      itemCategory: { type: STRING(255), allowNull: true },
    }, TABLE_OPTIONS);
    await queryInterface.addIndex("tiktokAnalyticsUnits", ["tiktokShowId", "importId", "shipmentId"], { name: "idx_tau_shipment" });
    await queryInterface.addIndex("tiktokAnalyticsUnits", ["lastPlacedAt"], { name: "idx_tau_last_placed_at" });
    await queryInterface.addIndex("tiktokAnalyticsUnits", ["firstPlacedAt"], { name: "idx_tau_first_placed_at" });
    await queryInterface.addIndex("tiktokAnalyticsUnits", ["productSku"], { name: "idx_tau_product_sku" });

    // Scan timing per shipment and sorter (all scans that have a shipment).
    await queryInterface.createTable("tiktokAnalyticsSorterTimes", {
      id: { type: BIGINT, allowNull: false, primaryKey: true, autoIncrement: true },
      ...shipmentKey,
      userId: { type: STRING(255), allowNull: true },
      totalScans: { type: INTEGER, allowNull: false },
      firstScanAt: { type: DATE, allowNull: true },
      lastScanAt: { type: DATE, allowNull: true },
    }, TABLE_OPTIONS);
    await queryInterface.addIndex("tiktokAnalyticsSorterTimes", ["tiktokShowId", "importId", "shipmentId", "userId"], { name: "idx_tast_shipment_user" });

    // Change tracking on the source tables.
    await queryInterface.addIndex("tiktokShipmentScans", ["updatedAt"], { name: "idx_tss_updated_at" });
    await queryInterface.addIndex("tiktokShipmentItems", ["updatedAt"], { name: "idx_tsi_updated_at" });
  },

  async down(queryInterface) {
    await queryInterface.removeIndex("tiktokShipmentItems", "idx_tsi_updated_at");
    await queryInterface.removeIndex("tiktokShipmentScans", "idx_tss_updated_at");
    await queryInterface.dropTable("tiktokAnalyticsSorterTimes");
    await queryInterface.dropTable("tiktokAnalyticsUnits");
    await queryInterface.dropTable("tiktokAnalyticsShipmentCategories");
    await queryInterface.dropTable("tiktokAnalyticsShipments");
  },
};
