"use strict";

// Price List: vendor price history (Dec 10, 2026).
// priceListPriceHistory: what each vendor charged for an item over time, from the lists they send. A row is added
// only when an item's price changes (or the item first appears, or comes back after missing from a list); a list
// with the same price moves the row's lastSeenAt forward instead. identityKey is the offer's (normalized vendor name
// plus the item's UPC, or its name when it has no UPC), so an item is followed across the vendor's lists.
//   firstSeenAt / lastSeenAt  the upload dates of the first and the latest list that showed this price.
//   firstUploadId / lastUploadId  those lists (uploads are deleted when replaced, so these may point nowhere later).
//   prevLastSeenAt / prevLastUploadId  lastSeen before the latest list confirmed the price, so removing that list
//                                       (only a vendor's current list can be removed) puts the row back.
//   followsGap  1 when the item was missing from the vendor's list just before this row started (the graph breaks).
// History starts when this ships: replaced lists were deleted before. The vendors' current lists are copied in as
// the first point by a separate one-off SQL the owner runs after this migration.

const TABLE = "priceListPriceHistory";

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `CREATE TABLE ${TABLE} (
         id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         identityKey VARCHAR(255) NOT NULL,
         vendorName VARCHAR(255) NOT NULL,
         upc VARCHAR(255) NULL,
         productName VARCHAR(255) NULL,
         price DECIMAL(10,2) NOT NULL,
         firstSeenAt DATETIME NOT NULL,
         lastSeenAt DATETIME NOT NULL,
         firstUploadId INT NULL,
         lastUploadId INT NULL,
         prevLastSeenAt DATETIME NULL,
         prevLastUploadId INT NULL,
         followsGap TINYINT(1) NOT NULL DEFAULT 0,
         createdAt DATETIME NOT NULL,
         updatedAt DATETIME NOT NULL,
         KEY price_list_price_history_item (identityKey, id),
         KEY price_list_price_history_upc (upc),
         KEY price_list_price_history_first_upload (firstUploadId),
         KEY price_list_price_history_last_upload (lastUploadId)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
  },

  async down(queryInterface) {
    // The history can't be rebuilt (old lists are deleted), so an undo never throws it away.
    const [[rows]] = await queryInterface.sequelize.query(`SELECT COUNT(*) AS n FROM ${TABLE}`);
    if (Number(rows.n) > 0) throw new Error(`${TABLE} holds vendor price history. Not removing it.`);
    await queryInterface.sequelize.query(`DROP TABLE ${TABLE}`);
  },
};
