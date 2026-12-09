"use strict";

// Price List step 2 (Dec 9, 2026).
// priceListProductLinks: a vendor's item linked by hand to one of our products (Products.sku), for items whose UPC
// is missing or differs from ours. One row per vendor item, keyed by the offer's identityKey (normalized vendor name
// plus the item's UPC, or its name when it has no UPC), so the link still applies when the vendor sends a new list.
// A link replaces the UPC match for that item. vendorName, productName and upc keep what the item looked like when
// it was linked.

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `CREATE TABLE priceListProductLinks (
         id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         identityKey VARCHAR(255) NOT NULL,
         normalizedVendorName VARCHAR(255) NOT NULL,
         vendorName VARCHAR(255) NOT NULL,
         productName VARCHAR(255) NULL,
         upc VARCHAR(255) NULL,
         sku VARCHAR(255) NOT NULL,
         linkedBy INT NULL,
         createdAt DATETIME NOT NULL,
         updatedAt DATETIME NOT NULL,
         UNIQUE KEY price_list_product_links_identity_key (identityKey),
         KEY price_list_product_links_sku (sku),
         KEY price_list_product_links_vendor (normalizedVendorName)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query("DROP TABLE priceListProductLinks");
  },
};
