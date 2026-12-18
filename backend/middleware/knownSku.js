"use strict";

// For writes that store something under a product's SKU: refuses a SKU that no product has. A page that was open while the
// SKU changed (modules/skuChange) would otherwise bring the old one back. Products that are switched off count.

const { Products } = require("../models");

const knownSku = async (req, res, next) => {
  try {
    const sku = req.body?.sku;
    const product = typeof sku === "string" && sku.trim() ? await Products.unscoped().findByPk(sku, { attributes: ["sku"], raw: true }) : null;
    if (!product) return res.status(409).json({ error: "No product has this SKU. Search for the product and open it again.", code: "unknown_sku" });
    return next();
  } catch (error) {
    console.error("Error looking up a SKU:", error.message);
    return res.status(500).json({ error: "Failed to look up the product" });
  }
};

module.exports = { knownSku };
