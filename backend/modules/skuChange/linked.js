"use strict";

// Products that Listing Management knows (decision SK-6: refused until the release that changes both apps at once).
// Listing Management keeps its own copy of each linked SKU in its own database on the same server. If a linked SKU
// disappeared from Inventoz, it would take the product for missing and set the live TikTok or Walmart listing to 0.
//
// So a change needs to read one table there: managed_products. When it can't be read, the change is refused, never
// assumed to be fine. LISTING_MGMT_DB names the database (listing_mgmt); "off" is only for an Inventoz that has no
// Listing Management at all.

const { QueryTypes } = require("sequelize");

const NAME = /^[A-Za-z0-9_]{1,64}$/;

const createLinkedProducts = ({ sequelize, database = process.env.LISTING_MGMT_DB || "listing_mgmt", log = console }) => {
  const off = String(database).trim().toLowerCase() === "off";

  /** Which of these SKUs Listing Management knows (upper case). Throws when it can't be told. */
  const knownOf = async (skus, transaction = null) => {
    if (off || !skus.length) return new Set();
    try {
      if (!NAME.test(database)) throw new Error("LISTING_MGMT_DB is not a database name");
      const rows = await sequelize.query(`SELECT sku FROM \`${database}\`.managed_products WHERE sku IN (:skus)`, {
        replacements: { skus },
        type: QueryTypes.SELECT,
        transaction,
      });
      return new Set(rows.map((r) => String(r.sku).toUpperCase()));
    } catch (error) {
      log.error("SKU change: can't read Listing Management's products:", error.message);
      throw Object.assign(
        new Error("Inventoz can't see which products are linked in Listing Management, so no SKU can be changed. Its database permission is missing (docs/sku-change/GO-LIVE.md)."),
        { status: 409, code: "linked_unreadable" }
      );
    }
  };

  return { knownOf, off };
};

module.exports = { createLinkedProducts };
