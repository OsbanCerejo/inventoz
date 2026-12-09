"use strict";

// Price List step 1 (Dec 9, 2026).
// 1. priceListVendorSettings: one row per vendor (matched by normalized name: trimmed, spaces collapsed, lower case,
//    the Invoice Tracker's rule). It remembers the columns confirmed for that vendor's files, so the next upload
//    reads them without asking, and links the vendor to the Purchasing vendor list (invoiceTrackerVendors.id) when
//    the name matches one there.
// 2. priceListCartItems gains what a new list from the same vendor found for each cart line: the price before the
//    latest change ("was $18.50"), when it changed, and since when the item is missing from the vendor's latest list.
//    These replace the old whole-cart lock (priceListCartState), which the code no longer uses.

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(
      `CREATE TABLE priceListVendorSettings (
         id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         vendorName VARCHAR(255) NOT NULL,
         normalizedVendorName VARCHAR(255) NOT NULL,
         vendorId INT NULL,
         columnMapping JSON NULL,
         columnsSavedAt DATETIME NULL,
         columnsSavedBy INT NULL,
         createdAt DATETIME NOT NULL,
         updatedAt DATETIME NOT NULL,
         UNIQUE KEY price_list_vendor_settings_normalized_name (normalizedVendorName),
         KEY price_list_vendor_settings_vendor_id (vendorId)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    await q(
      `ALTER TABLE priceListCartItems
         ADD COLUMN previousPrice DECIMAL(10,2) NULL AFTER price,
         ADD COLUMN priceChangedAt DATETIME NULL AFTER previousPrice,
         ADD COLUMN missingFromListAt DATETIME NULL AFTER priceChangedAt`
    );
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(
      `ALTER TABLE priceListCartItems
         DROP COLUMN missingFromListAt,
         DROP COLUMN priceChangedAt,
         DROP COLUMN previousPrice`
    );
    await q("DROP TABLE priceListVendorSettings");
  },
};
