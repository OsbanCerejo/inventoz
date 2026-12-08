"use strict";

// The invoice rules the Invoice Tracker has always applied (Release 4, cutover B3). Moved here unchanged from
// routes/InvoiceTracker.js so that both screens use one copy: the Invoice Tracker's own routes (until invoice entry
// opens in Purchasing) and InvoiceService (after it). The behaviour is pinned by backend/test/invoiceTracker/
// (invoices, receiving, after-move, entry-before-r4).
//
// Pure helpers are exported as they are; the ones that read or write the database take the legacy models
// (models/), the same Sequelize instance the Invoice Tracker uses, so every write is exactly what it was.

const { Op } = require("sequelize");

const VALID_SHIPMENT_STATUSES = ["order_placed", "shipped", "received"];
const VALID_ITEM_CHECK_STATUSES = ["not_checked", "working_on_it", "verified", "missing_items"];
const VALID_INBOUND_STATUSES = ["pending", "partial", "done"];
const VALID_PAYMENT_STATUSES = ["paid", "unpaid", "credit", "partial"];
const MAX_VENDOR_NAME_LENGTH = 255;
const MAX_INVOICE_NUMBER_LENGTH = 255;
const MAX_NOTES_LENGTH = 5000;
const MAX_TRACKING_INFO_LENGTH = 4000;
const MAX_SKU_LENGTH = 255;
const MAX_ITEM_NAME_LENGTH = 255;
const MAX_QUANTITY = 100000;
const MAX_MONEY_AMOUNT = 1000000;

const sanitizeString = (value) => {
  if (typeof value !== "string") return "";
  return value.trim();
};

const normalizeVendorName = (value) => sanitizeString(value).replace(/\s+/g, " ").toLowerCase();

const parseOptionalInteger = (value) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseExpectedUpdatedAt = (value) => {
  const normalized = sanitizeString(value);
  if (!normalized) return null;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
};

const assertOptimisticLock = (invoice, expectedUpdatedAt) => {
  if (!expectedUpdatedAt) return null;
  const dbTime = new Date(invoice.updatedAt).getTime();
  const expectedTime = new Date(expectedUpdatedAt).getTime();
  if (dbTime !== expectedTime) {
    return {
      status: 409,
      body: {
        error: "This invoice was changed by another user. Refresh and try again.",
        code: "STALE_INVOICE",
      },
    };
  }
  return null;
};

const toMoneyNumber = (value) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_MONEY_AMOUNT) {
    return null;
  }
  return Number(parsed.toFixed(2));
};

const toPositiveInteger = (value, { allowZero = false } = {}) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return null;
  if (allowZero) {
    if (parsed < 0 || parsed > MAX_QUANTITY) return null;
    return parsed;
  }
  if (parsed <= 0 || parsed > MAX_QUANTITY) return null;
  return parsed;
};

const buildInvoiceItemDisplayName = (product) => {
  if (!product) return "";

  const parts = [];
  const brand = sanitizeString(product.brand);
  const itemName = sanitizeString(product.itemName);
  const sizeOz = Number(product.sizeOz || 0);

  if (brand) parts.push(brand);
  if (itemName) parts.push(itemName);
  if (Number.isFinite(sizeOz) && sizeOz > 0) {
    parts.push(`${sizeOz} oz`);
  }

  return parts.join(" ").trim();
};

const getInboundGroupingKey = (sku, unitPrice) => `${sku}__${Number(unitPrice || 0).toFixed(2)}`;

const computeInvoiceGrandTotal = ({ items = [], miscellaneousAmount = 0, shippingAmount = 0 }) => {
  const itemsTotal = (Array.isArray(items) ? items : []).reduce((sum, item) => {
    const unitPrice = Number(item?.unitPrice || 0);
    const quantity = Number(item?.quantity || 0);
    return sum + unitPrice * quantity;
  }, 0);

  return Number((itemsTotal + Number(miscellaneousAmount || 0) + Number(shippingAmount || 0)).toFixed(2));
};

const validateHeaderFields = ({
  vendorId,
  vendorName,
  invoiceNumber,
  notes,
  orderDate,
  shipmentStatus,
  itemCheckStatus,
  inboundStatus,
  paymentStatus,
  paymentDueBy,
  paymentDate,
  partialPaymentAmount,
  invoiceGrandTotal,
  receivedDate,
  trackingInfo,
  miscellaneousAmount,
  shippingAmount,
}) => {
  if ((!vendorId && !vendorName) || !invoiceNumber || !orderDate) {
    return "Vendor Name, Invoice Number, and Order Date are required";
  }
  if (vendorName.length > MAX_VENDOR_NAME_LENGTH) return "Vendor Name is too long";
  if (invoiceNumber.length > MAX_INVOICE_NUMBER_LENGTH) return "Invoice Number is too long";
  if (notes && notes.length > MAX_NOTES_LENGTH) return "Notes are too long";
  if (trackingInfo && trackingInfo.length > MAX_TRACKING_INFO_LENGTH) return "Tracking Info is too long";
  if (!VALID_SHIPMENT_STATUSES.includes(shipmentStatus)) return "Invalid shipment status";
  if (!VALID_ITEM_CHECK_STATUSES.includes(itemCheckStatus)) return "Invalid item check status";
  if (!VALID_INBOUND_STATUSES.includes(inboundStatus)) return "Invalid inbound status";
  if (!VALID_PAYMENT_STATUSES.includes(paymentStatus)) return "Invalid payment status";
  if (shipmentStatus === "received" && !receivedDate) {
    return "Received Date is required when shipment status is Received";
  }
  if (paymentStatus === "paid" && !paymentDate) {
    return "Payment Date is required when payment status is Paid";
  }
  if ((paymentStatus === "credit" || paymentStatus === "partial") && !paymentDueBy) {
    return "Payment Due By date is required for credit and partial-payment invoices";
  }
  if (paymentStatus === "partial" && partialPaymentAmount === null) {
    return "Partial payment amount is required when payment status is Partial";
  }
  if (paymentStatus === "partial" && partialPaymentAmount < 0) {
    return "Partial payment amount cannot be negative";
  }
  if (paymentStatus === "partial" && partialPaymentAmount > invoiceGrandTotal) {
    return "Partial payment amount cannot be more than the invoice total";
  }
  if (miscellaneousAmount === null || shippingAmount === null) {
    return "Miscellaneous and Shipping must be valid amounts";
  }
  return null;
};

const validatePaymentFields = ({ paymentStatus, paymentDueBy, paymentDate, partialPaymentAmount, invoiceGrandTotal }) => {
  if (!VALID_PAYMENT_STATUSES.includes(paymentStatus)) return "Invalid payment status";
  if (paymentStatus === "paid" && !paymentDate) {
    return "Payment Date is required when payment status is Paid";
  }
  if ((paymentStatus === "credit" || paymentStatus === "partial") && !paymentDueBy) {
    return "Payment Due By date is required for credit and partial-payment invoices";
  }
  if (paymentStatus === "partial" && partialPaymentAmount === null) {
    return "Partial payment amount is required when payment status is Partial";
  }
  if (paymentStatus === "partial" && partialPaymentAmount < 0) {
    return "Partial payment amount cannot be negative";
  }
  if (paymentStatus === "partial" && partialPaymentAmount > invoiceGrandTotal) {
    return "Partial payment amount cannot be more than the invoice total";
  }
  return null;
};

const groupInvoiceItems = (items) => {
  const grouped = new Map();

  for (const item of items) {
    const unitPrice = Number(item.unitPrice || 0);
    const quantity = Number(item.quantity || 0);
    const key = getInboundGroupingKey(item.sku, unitPrice);

    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
        sku: item.sku,
        itemName: item.itemName,
        unitPrice,
        expectedQty: quantity,
      });
    } else {
      grouped.get(key).expectedQty += quantity;
    }
  }

  return Array.from(grouped.values()).sort((a, b) => {
    if (a.sku !== b.sku) return a.sku.localeCompare(b.sku);
    return a.unitPrice - b.unitPrice;
  });
};

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

/** The helpers that read or write the database, on the legacy models (models/). */
const createInvoiceRules = ({ models }) => {
  const { InvoiceTrackerInvoice, InvoiceTrackerInvoiceItem, InvoiceTrackerVendor, InvoiceTrackerInboundRow, Products } = models;

  const resolveProductBySku = async (rawSku) => {
    const sku = sanitizeString(rawSku);
    if (!sku) return null;

    return Products.findOne({
      where: {
        [Op.or]: [{ sku }, { alternativeSku: sku }],
      },
      attributes: ["sku", "alternativeSku", "itemName", "brand", "sizeOz"],
    });
  };

  const buildItems = async (items) => {
    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }

    const builtItems = [];
    for (const item of items) {
      const skuInput = sanitizeString(item?.sku);
      const quantity = Number(item?.quantity);
      const unitPrice = toMoneyNumber(item?.unitPrice);

      if (!skuInput) continue;
      if (skuInput.length > MAX_SKU_LENGTH) throw badRequest(`SKU is too long: ${skuInput}`);
      if (!Number.isInteger(quantity) || quantity <= 0) throw badRequest(`Quantity must be greater than 0 for SKU ${skuInput}`);
      if (quantity > MAX_QUANTITY) throw badRequest(`Quantity is too large for SKU ${skuInput}`);
      if (unitPrice === null) throw badRequest(`Unit price is invalid for SKU ${skuInput}`);

      // eslint-disable-next-line no-await-in-loop
      const product = await resolveProductBySku(skuInput);
      if (!product) throw badRequest(`SKU not found: ${skuInput}`);
      const displayItemName = buildInvoiceItemDisplayName(product);

      if (displayItemName.length > MAX_ITEM_NAME_LENGTH) throw badRequest(`Resolved item name is too long for SKU ${skuInput}`);

      builtItems.push({
        sku: product.sku,
        itemName: displayItemName,
        quantity,
        unitPrice,
      });
    }

    return builtItems;
  };

  /** The Invoice Tracker's vendor resolution: by id, else by exact normalized name, else a new vendor by that name. */
  const resolveInvoiceVendor = async ({ vendorId, vendorName, actorUserId = null, transaction = null }) => {
    const normalizedVendorName = normalizeVendorName(vendorName);

    if (vendorId) {
      const vendor = await InvoiceTrackerVendor.findByPk(vendorId, { transaction });
      if (!vendor) throw badRequest("Selected vendor could not be found");
      return {
        vendorId: vendor.id,
        vendorName: vendor.name,
        normalizedVendorName: vendor.normalizedName,
      };
    }

    if (!normalizedVendorName) throw badRequest("Vendor Name is required");

    const existingVendor = await InvoiceTrackerVendor.findOne({
      where: { normalizedName: normalizedVendorName },
      transaction,
    });

    if (existingVendor) {
      return {
        vendorId: existingVendor.id,
        vendorName: existingVendor.name,
        normalizedVendorName: existingVendor.normalizedName,
      };
    }

    const createdVendor = await InvoiceTrackerVendor.create(
      {
        name: sanitizeString(vendorName).replace(/\s+/g, " "),
        normalizedName: normalizedVendorName,
        createdBy: actorUserId || null,
        lastUpdatedBy: actorUserId || null,
      },
      { transaction }
    );

    return {
      vendorId: createdVendor.id,
      vendorName: createdVendor.name,
      normalizedVendorName: createdVendor.normalizedName,
    };
  };

  const findDuplicateInvoice = async ({ vendorId, vendorName, invoiceNumber, excludeId = null, transaction = null }) => {
    const where = {
      invoiceNumber,
      isArchived: false,
    };
    if (vendorId) {
      where.vendorId = vendorId;
    } else {
      where.vendorName = vendorName;
    }
    if (excludeId) {
      where.id = { [Op.ne]: excludeId };
    }

    return InvoiceTrackerInvoice.findOne({
      where,
      transaction,
      attributes: ["id"],
    });
  };

  const recomputeInvoiceInboundStatus = async (invoiceId, transaction, actorUserId = null) => {
    const rows = await InvoiceTrackerInboundRow.findAll({
      where: { invoiceId },
      transaction,
    });

    let inboundStatus = "pending";
    let inboundCompletedAt = null;
    let inboundCompletedBy = null;

    if (rows.length > 0) {
      const inboundedCount = rows.filter((row) => row.resolutionStatus === "inbounded").length;
      if (inboundedCount === rows.length) {
        inboundStatus = "done";
        inboundCompletedAt = new Date();
        inboundCompletedBy = actorUserId || null;
      } else if (inboundedCount > 0) {
        inboundStatus = "partial";
      }
    }

    await InvoiceTrackerInvoice.update(
      {
        inboundStatus,
        inboundCompletedAt,
        inboundCompletedBy,
      },
      {
        where: { id: invoiceId },
        transaction,
      }
    );

    return inboundStatus;
  };

  const syncInvoiceInboundRows = async (invoice, transaction) => {
    const rows = await InvoiceTrackerInboundRow.findAll({
      where: { invoiceId: invoice.id },
      transaction,
      order: [["createdAt", "ASC"]],
    });

    const hasAnyInbounded = rows.some((row) => row.resolutionStatus === "inbounded");
    if (hasAnyInbounded) {
      return rows;
    }

    const items = await InvoiceTrackerInvoiceItem.findAll({
      where: { invoiceId: invoice.id },
      transaction,
      order: [["createdAt", "ASC"]],
    });
    const groups = groupInvoiceItems(items);
    const existingByKey = new Map(rows.map((row) => [getInboundGroupingKey(row.sku, row.unitPrice), row]));
    const seenKeys = new Set();

    for (const group of groups) {
      const existing = existingByKey.get(group.key);
      seenKeys.add(group.key);

      if (!existing) {
        // eslint-disable-next-line no-await-in-loop
        await InvoiceTrackerInboundRow.create(
          {
            invoiceId: invoice.id,
            sku: group.sku,
            itemName: group.itemName,
            unitPrice: group.unitPrice,
            expectedQty: group.expectedQty,
            actualQty: null,
            deltaQty: null,
            resolutionStatus: "pending",
            resolutionType: null,
            mismatchReason: null,
            inboundedQty: null,
            inboundCompositeSku: null,
            resolvedBy: null,
            resolvedAt: null,
            inboundedBy: null,
            inboundedAt: null,
          },
          { transaction }
        );
        continue;
      }

      const shouldReset =
        Number(existing.expectedQty || 0) !== Number(group.expectedQty || 0) ||
        sanitizeString(existing.itemName) !== sanitizeString(group.itemName);

      const updates = {
        itemName: group.itemName,
        expectedQty: group.expectedQty,
        unitPrice: group.unitPrice,
      };

      if (shouldReset) {
        updates.actualQty = null;
        updates.deltaQty = null;
        updates.resolutionStatus = "pending";
        updates.resolutionType = null;
        updates.mismatchReason = null;
        updates.resolvedBy = null;
        updates.resolvedAt = null;
        updates.inboundedQty = null;
        updates.inboundCompositeSku = null;
        updates.inboundedBy = null;
        updates.inboundedAt = null;
        updates.batchId = null;
      }

      // eslint-disable-next-line no-await-in-loop
      await existing.update(updates, { transaction });
    }

    for (const row of rows) {
      const key = getInboundGroupingKey(row.sku, row.unitPrice);
      if (!seenKeys.has(key)) {
        // eslint-disable-next-line no-await-in-loop
        await row.destroy({ transaction });
      }
    }

    return InvoiceTrackerInboundRow.findAll({
      where: { invoiceId: invoice.id },
      transaction,
      order: [["createdAt", "ASC"]],
    });
  };

  return {
    resolveProductBySku,
    buildItems,
    resolveInvoiceVendor,
    findDuplicateInvoice,
    recomputeInvoiceInboundStatus,
    syncInvoiceInboundRows,
  };
};

module.exports = {
  VALID_SHIPMENT_STATUSES,
  VALID_ITEM_CHECK_STATUSES,
  VALID_INBOUND_STATUSES,
  VALID_PAYMENT_STATUSES,
  MAX_VENDOR_NAME_LENGTH,
  MAX_INVOICE_NUMBER_LENGTH,
  MAX_NOTES_LENGTH,
  MAX_TRACKING_INFO_LENGTH,
  MAX_SKU_LENGTH,
  MAX_ITEM_NAME_LENGTH,
  MAX_QUANTITY,
  MAX_MONEY_AMOUNT,
  sanitizeString,
  normalizeVendorName,
  parseOptionalInteger,
  parseExpectedUpdatedAt,
  assertOptimisticLock,
  toMoneyNumber,
  toPositiveInteger,
  buildInvoiceItemDisplayName,
  getInboundGroupingKey,
  computeInvoiceGrandTotal,
  validateHeaderFields,
  validatePaymentFields,
  groupInvoiceItems,
  createInvoiceRules,
};
