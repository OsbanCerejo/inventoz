"use strict";

// CostService v0 (addendum §15, R1.2): the acquisition-cost writes of Services/PricingService.js, moved inside
// the caller's transaction.
//
// recordAcquisition(transaction, data) does exactly what PricingService.createPrice followed by
// recomputeAndPersistAveragePrice does today: same validation and messages, same ProductVendorPrices row,
// same weighted-average formula and rounding, same Products update. The only difference is that it runs in
// the caller's transaction with the product row lock held, so a receipt and its cost commit or roll back
// together. PricingService is unchanged; other callers move here later (C1).

const { QueryTypes } = require("sequelize");
const { toSqlDateTime } = require("./sqlTime");

const validationError = (message) => Object.assign(new Error(message), { status: 400, code: "invalid_acquisition" });

/**
 * The checks and defaults of PricingService.createPrice, in the same order and with the same messages.
 * Returns the row to insert.
 */
const normalizeAcquisition = (data = {}) => {
  const { sku, vendorInvoiceNumber, vendor, vendorName, price, quantity, inboundCompositeSku, notes, isActive } = data;
  const resolvedVendorInvoiceNumber = vendorInvoiceNumber || vendor;

  if (!sku || !resolvedVendorInvoiceNumber || price === undefined || price === null) {
    throw validationError("sku, vendorInvoiceNumber, and price are required");
  }
  const numericPrice = Number(price);
  if (Number.isNaN(numericPrice)) {
    throw validationError("price must be a valid number");
  }
  const numericQuantity = quantity !== undefined && quantity !== null ? parseInt(quantity, 10) : 1;
  if (Number.isNaN(numericQuantity) || numericQuantity < 1) {
    throw validationError("quantity must be a positive integer");
  }

  return {
    sku,
    vendorInvoiceNumber: resolvedVendorInvoiceNumber,
    vendorName: vendorName || vendor || null,
    price: numericPrice,
    quantity: numericQuantity,
    inboundCompositeSku: inboundCompositeSku || null,
    isActive: isActive !== undefined ? isActive : true,
    notes: notes || null,
  };
};

/** null when `data` would be accepted, otherwise the message PricingService.createPrice would throw. */
const validateAcquisition = (data) => {
  try {
    normalizeAcquisition(data);
    return null;
  } catch (error) {
    return error.message;
  }
};

/**
 * PricingService.getAveragePriceForSku, the formula itself: sum(price × quantity) / sum(quantity) over the
 * active rows, a quantity that doesn't parse (or is 0) counting as 1, then rounded with toFixed(2).
 * Floating point on purpose: it must give the same cent as today, ties included (1.005 → 1.00).
 * `records` must be in the order the database returns them (id ascending), like the old query.
 */
const weightedAverage = (records) => {
  if (!records.length) return null;
  let totalCost = 0;
  let totalQuantity = 0;
  for (const record of records) {
    const price = parseFloat(record.price);
    const qty = parseInt(record.quantity, 10) || 1;
    totalCost += price * qty;
    totalQuantity += qty;
  }
  if (totalQuantity === 0) return null;
  const avg = totalCost / totalQuantity;
  return Number(avg.toFixed(2));
};

const createCostService = ({ sequelize, now = () => new Date() }) => {
  if (!sequelize) throw new Error("createCostService needs sequelize");

  const requireTransaction = (transaction) => {
    if (!transaction) {
      throw new Error("CostService writes run inside the caller's transaction; none was given.");
    }
  };

  /** Takes (or re-takes, a no-op when already held) the product row lock. */
  const lockProduct = (transaction, sku) =>
    sequelize.query("SELECT sku FROM Products WHERE sku = :sku FOR UPDATE", {
      replacements: { sku },
      transaction,
      type: QueryTypes.SELECT,
    });

  /** The weighted average of the active vendor price rows, as PricingService.getAveragePriceForSku computes it. */
  const averageFor = async (transaction, sku) => {
    const rows = await sequelize.query(
      "SELECT price, quantity FROM ProductVendorPrices WHERE sku = :sku AND isActive = true ORDER BY id",
      { replacements: { sku }, transaction, type: QueryTypes.SELECT }
    );
    return weightedAverage(rows);
  };

  /**
   * PricingService.recomputeAndPersistAveragePrice. Products has a default scope (isActive = true) that
   * Products.update applies, so an inactive product's stored average is left alone, as today.
   */
  const recomputeAverage = async (transaction, sku) => {
    requireTransaction(transaction);
    const averagePrice = await averageFor(transaction, sku);
    await sequelize.query(
      "UPDATE Products SET averagePrice = :averagePrice, lastPriceUpdate = :lastPriceUpdate WHERE sku = :sku AND isActive = true",
      {
        replacements: {
          sku,
          averagePrice,
          lastPriceUpdate: averagePrice === null ? null : toSqlDateTime(sequelize, now()),
        },
        transaction,
        type: QueryTypes.UPDATE,
      }
    );
    return averagePrice;
  };

  /**
   * PricingService.createPrice inside `transaction`: one ProductVendorPrices row, then the product's average.
   * `userId` is createdBy (createPrice took it from the user). Pass `productLocked: true` when the caller
   * already holds the product row lock; otherwise it is taken here.
   */
  const recordAcquisition = async (transaction, data = {}) => {
    requireTransaction(transaction);
    const row = normalizeAcquisition(data);
    if (!data.productLocked) await lockProduct(transaction, row.sku);

    const at = toSqlDateTime(sequelize, now());
    const createdBy = data.userId || null;
    const [id] = await sequelize.query(
      `INSERT INTO ProductVendorPrices
         (sku, vendorInvoiceNumber, vendorName, price, quantity, inboundCompositeSku, isActive, createdBy, notes, createdAt, updatedAt)
       VALUES (:sku, :vendorInvoiceNumber, :vendorName, :price, :quantity, :inboundCompositeSku, :isActive, :createdBy, :notes, :at, :at)`,
      { replacements: { ...row, createdBy, at }, transaction, type: QueryTypes.INSERT }
    );
    const averagePrice = await recomputeAverage(transaction, row.sku);
    return { priceId: id, price: { id, ...row, createdBy }, averagePrice };
  };

  return { recordAcquisition, recomputeAverage, averageFor, validateAcquisition, lockProduct };
};

module.exports = { createCostService, weightedAverage, normalizeAcquisition, validateAcquisition };
