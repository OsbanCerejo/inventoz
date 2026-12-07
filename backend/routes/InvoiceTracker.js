const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { Op, Transaction } = require("sequelize");
const {
  InvoiceTrackerInvoice,
  InvoiceTrackerInvoiceItem,
  InvoiceTrackerPaymentProof,
  InvoiceTrackerPartialPayment,
  InvoiceTrackerVendor,
  InvoiceTrackerInboundBatch,
  InvoiceTrackerInboundRow,
  Products,
  User,
  sequelize,
} = require("../models");
const {
  sendReminderForInvoice,
} = require("../Services/InvoiceTrackerPaymentReminderService");
const { auth } = require("../middleware/auth");
const { checkPermission } = require("../middleware/permissions");

const router = express.Router();

// Release 2, the payment move: once payments are recorded in Purchasing's ledger, this file's payment writes go
// through the ledger (modules/purchasing, invoiceTrackerPayments) in the route's own transaction, and its invoice
// responses show the ledger's payments. Before the move every route behaves exactly as before.
let purchasingModule = null;
const ledgerPayments = () => {
  // eslint-disable-next-line global-require
  if (!purchasingModule) purchasingModule = require("../modules/purchasing");
  return purchasingModule.invoiceTrackerPayments;
};

/** The route's transaction; at READ COMMITTED once payments are in the ledger (the ledger's own level). */
const beginTransaction = async () => {
  const moved = await ledgerPayments().paymentsMoved();
  const transaction = moved
    ? await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
    : await sequelize.transaction();
  return { transaction, moved };
};

const rollbackIfOpen = async (transaction) => {
  if (transaction && !transaction.finished) await transaction.rollback();
};

/** The request id a payment button sends, so a retry never pays twice. */
const requestIdFrom = (req) => req.body?.requestId || req.get("Idempotency-Key") || null;

/** After the move: did the form change the payment fields? Fields left out, or sent unchanged, are not a change. */
const paymentFieldsChanged = (invoice, body) => {
  if (!["paymentStatus", "paymentDueBy", "paymentDate"].some((key) => body?.[key] !== undefined)) return false;
  const status = sanitizeString(body?.paymentStatus) || "unpaid";
  const dueBy = sanitizeString(body?.paymentDueBy) || null;
  const paidOn = sanitizeString(body?.paymentDate) || null;
  if (status !== invoice.paymentStatus) return true;
  if ((status === "credit" || status === "partial") && dueBy !== (invoice.paymentDueBy || null)) return true;
  if (status === "paid" && paidOn !== (invoice.paymentDate || null)) return true;
  return false;
};

/**
 * The invoice as the routes return it. After the move it also carries the ledger's payments: `partialPayments`
 * becomes the active ledger payments in the old shape, `ledgerPayments` lists every one (cancelled ones too),
 * `totalPaid` and `remainingBalance` come from the ledger, and `paymentFieldsEditable` is true only for an
 * invoice with no balance. Before the move it is serializeInvoice() unchanged.
 */
const withLedgerPayments = async (serialized, { transaction = null } = {}) => {
  if (!serialized) return serialized;
  const ledger = await ledgerPayments().forInvoice(serialized.id, { transaction });
  if (!ledger) return serialized;
  const toDollars = (c) => Number((c / 100).toFixed(2));
  return {
    ...serialized,
    paymentsInPurchasing: true,
    paymentFieldsEditable: ledger.noBalance,
    purchasingInvoiceUrl: ledger.purchasingInvoiceUrl,
    partialPayments: ledger.payments
      .filter((p) => p.status === "active")
      .map((p) => ({
        id: p.id,
        invoiceId: serialized.id,
        amount: toDollars(p.amountCents),
        paymentDate: p.paymentDate,
        notes: p.note,
        createdBy: p.createdBy || null,
        createdAt: p.createdAt || null,
        creatorDisplay: p.creatorName || (p.createdBy ? `User ${p.createdBy}` : null),
        purchasingUrl: p.purchasingUrl,
        // Decision R3-1 B: a vendor credit applied here counts as paid; the row says it is a credit.
        isVendorCredit: p.type === "credit_memo",
      })),
    ledgerPayments: ledger.payments.map((p) => ({ ...p, amount: toDollars(p.amountCents) })),
    totalPaid: toDollars(ledger.totalPaidCents),
    remainingBalance: toDollars(ledger.openCents),
    // Items added later (decision R2-5): the difference waiting for a decision in Purchasing, and any kept out of
    // what is owed.
    totalChangeAwaitingDecision: ledger.totalChangeCents === null ? null : toDollars(ledger.totalChangeCents),
    keptNotOwed: toDollars(ledger.keptCents),
    // Release 3, decision R3-1 B: how much of what counts as paid is vendor credit ("Includes a $500 vendor credit").
    vendorCreditApplied: toDollars(ledger.creditCents),
  };
};

/** Sends the invoice (after a commit: if the ledger's payments can't be read, says so rather than show old ones). */
const sendInvoice = async (res, invoice, status = 200) => {
  let body;
  try {
    body = await withLedgerPayments(serializeInvoice(invoice));
  } catch (error) {
    console.error("Error loading the invoice's payments from Purchasing:", error);
    return res.status(500).json({ error: "Saved, but the invoice's payments could not be loaded. Refresh the page." });
  }
  return res.status(status).json(body);
};

/** Errors as the routes send them. The database guard's refusal (after the move) and lock conflicts become 409s. */
const sendError = (res, error, fallback) => {
  const parent = error?.parent || error?.original || {};
  if (parent.sqlState === "45000") {
    return res.status(409).json({
      error: "Payments are recorded in Purchasing now. Refresh the page and try again.",
      code: "payments_in_purchasing",
    });
  }
  if (parent.code === "ER_LOCK_DEADLOCK" || parent.code === "ER_LOCK_WAIT_TIMEOUT") {
    return res.status(409).json({ error: "Someone else was saving this invoice at the same moment. Try again.", code: "busy" });
  }
  const body = { error: error.message || fallback };
  if (error.status && typeof error.code === "string") body.code = error.code;
  if (error.status && error.details) body.details = error.details;
  return res.status(error.status || 500).json(body);
};

const PAYMENT_PROOF_UPLOAD_DIR = path.join(__dirname, "../uploads/invoice-payment-proofs");
const PAYMENT_PROOF_MAX_FILE_SIZE = 5 * 1024 * 1024;
const VALID_PAYMENT_PROOF_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);
const INVOICE_ATTACHMENT_UPLOAD_DIR = path.join(__dirname, "../uploads/invoice-tracker-attachments");
const INVOICE_ATTACHMENT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const VALID_INVOICE_ATTACHMENT_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);

const paymentProofStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync(PAYMENT_PROOF_UPLOAD_DIR)) {
      fs.mkdirSync(PAYMENT_PROOF_UPLOAD_DIR, { recursive: true });
    }
    cb(null, PAYMENT_PROOF_UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".png";
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `invoice-${req.params.id}-${uniqueSuffix}${ext}`);
  },
});

const paymentProofUpload = multer({
  storage: paymentProofStorage,
  limits: { fileSize: PAYMENT_PROOF_MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!VALID_PAYMENT_PROOF_EXTENSIONS.has(ext)) {
      cb(new Error("Only PDF, PNG, JPG, JPEG, and WEBP files are allowed"));
      return;
    }
    cb(null, true);
  },
});

const invoiceAttachmentStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync(INVOICE_ATTACHMENT_UPLOAD_DIR)) {
      fs.mkdirSync(INVOICE_ATTACHMENT_UPLOAD_DIR, { recursive: true });
    }
    cb(null, INVOICE_ATTACHMENT_UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".pdf";
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `invoice-source-${req.params.id}-${uniqueSuffix}${ext}`);
  },
});

const invoiceAttachmentUpload = multer({
  storage: invoiceAttachmentStorage,
  limits: { fileSize: INVOICE_ATTACHMENT_MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!VALID_INVOICE_ATTACHMENT_EXTENSIONS.has(ext)) {
      cb(new Error("Only PDF, PNG, JPG, JPEG, and WEBP files are allowed"));
      return;
    }
    cb(null, true);
  },
});

const VALID_SHIPMENT_STATUSES = ["order_placed", "shipped", "received"];
const VALID_ITEM_CHECK_STATUSES = ["not_checked", "working_on_it", "verified", "missing_items"];
const VALID_INBOUND_STATUSES = ["pending", "partial", "done"];
const VALID_PAYMENT_STATUSES = ["paid", "unpaid", "credit", "partial"];
const VALID_MISMATCH_REASONS = [
  "short_shipped",
  "damaged",
  "backordered",
  "not_in_carton",
  "counting_error",
  "overage",
];
const MAX_VENDOR_NAME_LENGTH = 255;
const MAX_INVOICE_NUMBER_LENGTH = 255;
const MAX_NOTES_LENGTH = 5000;
const MAX_TRACKING_INFO_LENGTH = 4000;
const MAX_SKU_LENGTH = 255;
const MAX_ITEM_NAME_LENGTH = 255;
const MAX_QUANTITY = 100000;
const MAX_MONEY_AMOUNT = 1000000;

const listInvoiceIncludes = [
  {
    model: InvoiceTrackerInvoiceItem,
    as: "items",
    required: false,
    separate: true,
    order: [["createdAt", "ASC"]],
  },
  {
    model: User,
    as: "creator",
    attributes: ["id", "name", "username"],
    required: false,
  },
  {
    model: User,
    as: "updater",
    attributes: ["id", "name", "username"],
    required: false,
  },
];

const detailInvoiceIncludes = [
  ...listInvoiceIncludes,
  {
    model: InvoiceTrackerVendor,
    as: "vendor",
    attributes: ["id", "name", "normalizedName"],
    required: false,
  },
  {
    model: InvoiceTrackerInboundRow,
    as: "inboundRows",
    required: false,
    separate: true,
    order: [
      ["resolutionStatus", "ASC"],
      ["sku", "ASC"],
      ["unitPrice", "ASC"],
      ["createdAt", "ASC"],
    ],
    include: [
      {
        model: User,
        as: "resolver",
        attributes: ["id", "name", "username"],
        required: false,
      },
      {
        model: User,
        as: "inbounder",
        attributes: ["id", "name", "username"],
        required: false,
      },
    ],
  },
  {
    model: InvoiceTrackerInboundBatch,
    as: "inboundBatches",
    required: false,
    separate: true,
    order: [["submittedAt", "DESC"]],
    include: [
      {
        model: User,
        as: "submitter",
        attributes: ["id", "name", "username"],
        required: false,
      },
    ],
  },
  {
    model: User,
    as: "inboundCompleter",
    attributes: ["id", "name", "username"],
    required: false,
  },
  {
    model: User,
    as: "paymentProofUploader",
    attributes: ["id", "name", "username"],
    required: false,
  },
  {
    model: User,
    as: "invoiceAttachmentUploader",
    attributes: ["id", "name", "username"],
    required: false,
  },
  {
    model: InvoiceTrackerPaymentProof,
    as: "paymentProofs",
    required: false,
    separate: true,
    order: [["uploadedAt", "DESC"], ["id", "DESC"]],
    include: [
      {
        model: User,
        as: "uploader",
        attributes: ["id", "name", "username"],
        required: false,
      },
    ],
  },
  {
    model: InvoiceTrackerPartialPayment,
    as: "partialPayments",
    required: false,
    separate: true,
    where: { deletedAt: null },
    order: [["createdAt", "ASC"]],
    include: [
      {
        model: User,
        as: "creator",
        attributes: ["id", "name", "username"],
        required: false,
      },
    ],
  },
];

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

const getDisplayUser = (user) => {
  if (!user) return null;
  return user.name || user.username || `User ${user.id}`;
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

const serializeInboundRow = (row) => {
  const plain = row.get ? row.get({ plain: true }) : row;
  const expectedQty = Number(plain.expectedQty || 0);
  const actualQty = plain.actualQty === null || plain.actualQty === undefined ? null : Number(plain.actualQty);
  const deltaQty = plain.deltaQty === null || plain.deltaQty === undefined ? null : Number(plain.deltaQty);
  const unitPrice = Number(plain.unitPrice || 0);
  const inboundedQty =
    plain.inboundedQty === null || plain.inboundedQty === undefined ? null : Number(plain.inboundedQty);

  return {
    ...plain,
    unitPrice,
    expectedQty,
    actualQty,
    deltaQty,
    inboundedQty,
    lineValue: Number((unitPrice * expectedQty).toFixed(2)),
    actualValue:
      actualQty === null ? null : Number((unitPrice * Number(actualQty || 0)).toFixed(2)),
    resolverDisplay: getDisplayUser(plain.resolver),
    inbounderDisplay: getDisplayUser(plain.inbounder),
  };
};

const summarizeInboundRows = (rows) => {
  const serialized = rows.map(serializeInboundRow);
  return {
    totalRows: serialized.length,
    pendingRows: serialized.filter((row) => row.resolutionStatus === "pending").length,
    resolvedRows: serialized.filter((row) => row.resolutionStatus === "resolved").length,
    inboundedRows: serialized.filter((row) => row.resolutionStatus === "inbounded").length,
    mismatchRows: serialized.filter((row) => row.resolutionType === "mismatch").length,
    totalExpectedQty: serialized.reduce((sum, row) => sum + row.expectedQty, 0),
    totalResolvedQty: serialized.reduce(
      (sum, row) => sum + (row.actualQty === null || row.actualQty === undefined ? 0 : row.actualQty),
      0
    ),
    totalInboundedQty: serialized.reduce((sum, row) => sum + Number(row.inboundedQty || 0), 0),
  };
};

const serializeInvoice = (invoice) => {
  const plain = invoice.get ? invoice.get({ plain: true }) : invoice;
  const items = Array.isArray(plain.items) ? plain.items : [];
  const inboundRows = Array.isArray(plain.inboundRows) ? plain.inboundRows : [];
  const inboundBatches = Array.isArray(plain.inboundBatches) ? plain.inboundBatches : [];
  const paymentProofs = Array.isArray(plain.paymentProofs) ? plain.paymentProofs : [];
  const rawPartialPayments = Array.isArray(plain.partialPayments) ? plain.partialPayments : [];
  const miscellaneousAmount = Number(plain.miscellaneousAmount || 0);
  const shippingAmount = Number(plain.shippingAmount || 0);
  const partialPaymentAmount =
    plain.partialPaymentAmount === null || plain.partialPaymentAmount === undefined
      ? null
      : Number(plain.partialPaymentAmount);

  const serializedItems = items.map((item) => {
    const unitPrice = Number(item.unitPrice || 0);
    const quantity = Number(item.quantity || 0);
    return {
      ...item,
      unitPrice,
      quantity,
      lineTotal: Number((unitPrice * quantity).toFixed(2)),
    };
  });

  const itemsTotal = serializedItems.reduce((sum, item) => sum + item.lineTotal, 0);
  const totalAmount = itemsTotal + miscellaneousAmount + shippingAmount;
  const serializedInboundRows = inboundRows.map(serializeInboundRow);

  const serializedPartialPayments = rawPartialPayments.map((p) => {
    const pp = p.get ? p.get({ plain: true }) : p;
    return {
      id: pp.id,
      invoiceId: pp.invoiceId,
      amount: Number(pp.amount || 0),
      paymentDate: pp.paymentDate || null,
      notes: pp.notes || null,
      createdBy: pp.createdBy || null,
      createdAt: pp.createdAt || null,
      creatorDisplay: getDisplayUser(pp.creator),
    };
  });
  const totalPaid = Number(serializedPartialPayments.reduce((sum, p) => sum + p.amount, 0).toFixed(2));
  const remainingBalance = Number((Number(totalAmount.toFixed(2)) - totalPaid).toFixed(2));

  return {
    ...plain,
    vendorId: plain.vendorId || plain.vendor?.id || null,
    reopenedAt: plain.reopenedAt || null,
    reopenedBy: plain.reopenedBy || null,
    miscellaneousAmount,
    shippingAmount,
    partialPaymentAmount,
    items: serializedItems,
    itemsTotal: Number(itemsTotal.toFixed(2)),
    totalAmount: Number(totalAmount.toFixed(2)),
    itemCount: serializedItems.length,
    paymentProofImageAvailable: Boolean(plain.paymentProofImagePath),
    paymentProofOriginalName: plain.paymentProofOriginalName || null,
    paymentProofUploadedAt: plain.paymentProofUploadedAt || null,
    paymentProofUploaderDisplay: getDisplayUser(plain.paymentProofUploader),
    paymentProofs: paymentProofs.map((proof) => {
      const proofPlain = proof.get ? proof.get({ plain: true }) : proof;
      return {
        id: proofPlain.id,
        originalName: proofPlain.originalName || null,
        mimeType: proofPlain.mimeType || null,
        uploadedAt: proofPlain.uploadedAt || proofPlain.createdAt || null,
        uploaderDisplay: getDisplayUser(proofPlain.uploader),
      };
    }),
    skipQuantityOnInbound: Boolean(plain.skipQuantityOnInbound),
    partialPayments: serializedPartialPayments,
    totalPaid,
    remainingBalance,
    invoiceAttachmentAvailable: Boolean(plain.invoiceAttachmentPath),
    invoiceAttachmentOriginalName: plain.invoiceAttachmentOriginalName || null,
    invoiceAttachmentMimeType: plain.invoiceAttachmentMimeType || null,
    invoiceAttachmentUploadedAt: plain.invoiceAttachmentUploadedAt || null,
    invoiceAttachmentUploaderDisplay: getDisplayUser(plain.invoiceAttachmentUploader),
    inboundRows: serializedInboundRows,
    inboundSummary: summarizeInboundRows(serializedInboundRows),
    inboundCompleterDisplay: getDisplayUser(plain.inboundCompleter),
    inboundBatches: inboundBatches.map((batch) => {
      const batchPlain = batch.get ? batch.get({ plain: true }) : batch;
      return {
        ...batchPlain,
        submitterDisplay: getDisplayUser(batchPlain.submitter),
      };
    }),
  };
};

const removeFileIfExists = (filePath) => {
  const normalized = sanitizeString(filePath);
  if (!normalized) return;
  if (fs.existsSync(normalized)) {
    fs.unlinkSync(normalized);
  }
};

const loadInvoiceById = async (id, { transaction = null, include = detailInvoiceIncludes, lock = false } = {}) =>
  InvoiceTrackerInvoice.findOne({
    where: { id },
    include,
    transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}),
  });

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
    if (skuInput.length > MAX_SKU_LENGTH) {
      const error = new Error(`SKU is too long: ${skuInput}`);
      error.status = 400;
      throw error;
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
      const error = new Error(`Quantity must be greater than 0 for SKU ${skuInput}`);
      error.status = 400;
      throw error;
    }
    if (quantity > MAX_QUANTITY) {
      const error = new Error(`Quantity is too large for SKU ${skuInput}`);
      error.status = 400;
      throw error;
    }
    if (unitPrice === null) {
      const error = new Error(`Unit price is invalid for SKU ${skuInput}`);
      error.status = 400;
      throw error;
    }

    const product = await resolveProductBySku(skuInput);
    if (!product) {
      const error = new Error(`SKU not found: ${skuInput}`);
      error.status = 400;
      throw error;
    }
    const displayItemName = buildInvoiceItemDisplayName(product);

    if (displayItemName.length > MAX_ITEM_NAME_LENGTH) {
      const error = new Error(`Resolved item name is too long for SKU ${skuInput}`);
      error.status = 400;
      throw error;
    }

    builtItems.push({
      sku: product.sku,
      itemName: displayItemName,
      quantity,
      unitPrice,
    });
  }

  return builtItems;
};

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

const resolveInvoiceVendor = async ({ vendorId, vendorName, actorUserId = null, transaction = null }) => {
  const normalizedVendorName = normalizeVendorName(vendorName);

  if (vendorId) {
    const vendor = await InvoiceTrackerVendor.findByPk(vendorId, { transaction });
    if (!vendor) {
      const error = new Error("Selected vendor could not be found");
      error.status = 400;
      throw error;
    }
    return {
      vendorId: vendor.id,
      vendorName: vendor.name,
      normalizedVendorName: vendor.normalizedName,
    };
  }

  if (!normalizedVendorName) {
    const error = new Error("Vendor Name is required");
    error.status = 400;
    throw error;
  }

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

    await existing.update(updates, { transaction });
  }

  for (const row of rows) {
    const key = getInboundGroupingKey(row.sku, row.unitPrice);
    if (!seenKeys.has(key)) {
      await row.destroy({ transaction });
    }
  }

  return InvoiceTrackerInboundRow.findAll({
    where: { invoiceId: invoice.id },
    transaction,
    order: [["createdAt", "ASC"]],
  });
};

const ensureInboundEligibility = async (invoice, transaction) => {
  if (!invoice || invoice.isArchived) {
    const error = new Error("Invoice not found");
    error.status = 404;
    throw error;
  }
  if (invoice.shipmentStatus !== "received" || !invoice.receivedDate) {
    const error = new Error("Invoice is not eligible for inbound until shipment is marked Received and Received Date is set");
    error.status = 400;
    throw error;
  }
  if (invoice.itemCheckStatus !== "verified") {
    const error = new Error("Invoice is not eligible for inbound until Items Check status is marked Verified");
    error.status = 400;
    throw error;
  }

  const itemCount = await InvoiceTrackerInvoiceItem.count({
    where: { invoiceId: invoice.id },
    transaction,
  });
  if (itemCount === 0) {
    const error = new Error("Invoice must have at least one valid item before starting inbound");
    error.status = 400;
    throw error;
  }
};

const buildInboundReviewResponse = async (invoiceId, transaction = null) => {
  const invoice = await InvoiceTrackerInvoice.findOne({
    where: { id: invoiceId, isArchived: false },
    include: detailInvoiceIncludes,
    transaction,
  });
  if (!invoice) {
    const error = new Error("Invoice not found");
    error.status = 404;
    throw error;
  }

  const serialized = await withLedgerPayments(serializeInvoice(invoice), { transaction });
  return {
    invoice: serialized,
    rows: serialized.inboundRows,
    summary: serialized.inboundSummary,
  };
};

router.get("/lookup-product", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const sku = sanitizeString(req.query?.sku);
    if (!sku) {
      return res.status(400).json({ error: "SKU is required" });
    }

    const product = await resolveProductBySku(sku);
    if (!product) {
      return res.status(404).json({ error: "SKU not found" });
    }

    return res.json({
      sku: product.sku,
      alternativeSku: product.alternativeSku,
      itemName: buildInvoiceItemDisplayName(product),
      brand: product.brand,
      sizeOz: product.sizeOz,
    });
  } catch (error) {
    console.error("Error looking up invoice tracker SKU:", error);
    return res.status(500).json({ error: "Failed to look up SKU" });
  }
});

router.get("/", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const search = sanitizeString(req.query?.search);
    const shipmentStatus = sanitizeString(req.query?.shipmentStatus);
    const itemCheckStatus = sanitizeString(req.query?.itemCheckStatus);
    const inboundStatus = sanitizeString(req.query?.inboundStatus);
    const paymentStatus = sanitizeString(req.query?.paymentStatus);
    const dateFrom = sanitizeString(req.query?.dateFrom);
    const dateTo = sanitizeString(req.query?.dateTo);
    const archived = sanitizeString(req.query?.archived);

    const where = {};
    if (archived === "only") {
      where.isArchived = true;
    } else if (archived === "all") {
      // no-op
    } else {
      where.isArchived = false;
    }

    if (search) {
      const matchingItemRows = await InvoiceTrackerInvoiceItem.findAll({
        attributes: ["invoiceId"],
        where: {
          [Op.or]: [
            { sku: { [Op.like]: `%${search}%` } },
            { itemName: { [Op.like]: `%${search}%` } },
          ],
        },
        raw: true,
      });
      const matchingInvoiceIds = [...new Set(matchingItemRows.map((row) => row.invoiceId))];

      where[Op.or] = [
        { vendorName: { [Op.like]: `%${search}%` } },
        { invoiceNumber: { [Op.like]: `%${search}%` } },
        ...(matchingInvoiceIds.length ? [{ id: { [Op.in]: matchingInvoiceIds } }] : []),
      ];
    }
    if (VALID_SHIPMENT_STATUSES.includes(shipmentStatus)) where.shipmentStatus = shipmentStatus;
    if (VALID_ITEM_CHECK_STATUSES.includes(itemCheckStatus)) where.itemCheckStatus = itemCheckStatus;
    if (VALID_INBOUND_STATUSES.includes(inboundStatus)) where.inboundStatus = inboundStatus;
    if (VALID_PAYMENT_STATUSES.includes(paymentStatus)) where.paymentStatus = paymentStatus;
    if (dateFrom || dateTo) {
      where.orderDate = {};
      if (dateFrom) where.orderDate[Op.gte] = dateFrom;
      if (dateTo) where.orderDate[Op.lte] = dateTo;
    }

    const invoices = await InvoiceTrackerInvoice.findAll({
      where,
      include: listInvoiceIncludes,
      order: [["orderDate", "DESC"], ["createdAt", "DESC"]],
    });

    return res.json(invoices.map(serializeInvoice));
  } catch (error) {
    console.error("Error fetching invoice tracker invoices:", error);
    return res.status(500).json({ error: "Failed to fetch invoices" });
  }
});

// Whether payments are recorded in Purchasing yet (the payment move), so a new invoice's form can show its choices.
router.get("/payment-mode", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    return res.json({ paymentsInPurchasing: await ledgerPayments().paymentsMoved() });
  } catch (error) {
    console.error("Error reading the payment mode:", error);
    return res.status(500).json({ error: "Failed to read the payment mode" });
  }
});

router.get("/vendors", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const rows = await InvoiceTrackerVendor.findAll({
      attributes: ["id", "name", "normalizedName"],
      order: [["name", "ASC"]],
      raw: true,
    });

    return res.json(
      rows
        .map((row) => ({
          id: Number(row.id),
          name: sanitizeString(row.name),
          normalizedName: sanitizeString(row.normalizedName),
        }))
        .filter((row) => row.id && row.name)
    );
  } catch (error) {
    console.error("Error fetching invoice tracker vendors:", error);
    return res.status(500).json({ error: "Failed to fetch vendors" });
  }
});

router.post("/vendors", auth, checkPermission("invoiceTracker", "create"), async (req, res) => {
  try {
    const name = sanitizeString(req.body?.name).replace(/\s+/g, " ");
    const normalizedName = normalizeVendorName(name);

    if (!name) {
      return res.status(400).json({ error: "Vendor name is required" });
    }
    if (name.length > MAX_VENDOR_NAME_LENGTH) {
      return res.status(400).json({ error: "Vendor name is too long" });
    }

    const existing = await InvoiceTrackerVendor.findOne({
      where: { normalizedName },
    });
    if (existing) {
      return res.json({
        id: existing.id,
        name: existing.name,
        normalizedName: existing.normalizedName,
      });
    }

    const vendor = await InvoiceTrackerVendor.create({
      name,
      normalizedName,
      createdBy: req.user?.id || null,
      lastUpdatedBy: req.user?.id || null,
    });

    return res.status(201).json({
      id: vendor.id,
      name: vendor.name,
      normalizedName: vendor.normalizedName,
    });
  } catch (error) {
    console.error("Error creating invoice tracker vendor:", error);
    return res.status(500).json({ error: "Failed to create vendor" });
  }
});

router.get("/:id", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      include: detailInvoiceIncludes,
    });
    if (!invoice) {
      return res.status(404).json({ error: "Invoice not found" });
    }

    return res.json(await withLedgerPayments(serializeInvoice(invoice)));
  } catch (error) {
    console.error("Error fetching invoice tracker invoice detail:", error);
    return res.status(500).json({ error: "Failed to fetch invoice details" });
  }
});

router.get("/:id/payment-proof", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await loadInvoiceById(id, { include: [] });
    if (!invoice) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!invoice.paymentProofImagePath || !fs.existsSync(invoice.paymentProofImagePath)) {
      return res.status(404).json({ error: "Payment proof image not found" });
    }

    const downloadName = sanitizeString(invoice.paymentProofOriginalName) || path.basename(invoice.paymentProofImagePath);
    return res.sendFile(path.resolve(invoice.paymentProofImagePath), {
      headers: {
        "Content-Disposition": `inline; filename="${downloadName.replace(/"/g, "")}"`,
      },
    });
  } catch (error) {
    console.error("Error serving payment proof image:", error);
    return res.status(500).json({ error: "Failed to load payment proof image" });
  }
});

router.post(
  "/:id/payment-proof",
  auth,
  checkPermission("invoiceTracker", "edit"),
  (req, res) => {
    paymentProofUpload.single("file")(req, res, async (uploadError) => {
      const uploadedPath = req.file?.path || null;
      if (uploadError) {
        console.error("Error uploading payment proof:", uploadError);
        return res.status(400).json({ error: uploadError.message || "Failed to upload payment proof image" });
      }

      const transaction = await sequelize.transaction();
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(400).json({ error: "Invalid invoice id" });
        }
        if (!req.file) {
          await transaction.rollback();
          return res.status(400).json({ error: "No image file uploaded" });
        }

        const invoice = await loadInvoiceById(id, {
          transaction,
          include: [],
          lock: true,
        });
        if (!invoice) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(404).json({ error: "Invoice not found" });
        }
        if (invoice.isArchived) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(400).json({ error: "Archived invoices cannot be updated" });
        }

        const previousPath = invoice.paymentProofImagePath;
        invoice.paymentProofImagePath = req.file.path;
        invoice.paymentProofOriginalName = req.file.originalname;
        invoice.paymentProofUploadedAt = new Date();
        invoice.paymentProofUploadedBy = req.user?.id || null;
        invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
        await invoice.save({ transaction });
        await transaction.commit();

        if (previousPath && previousPath !== req.file.path) {
          removeFileIfExists(previousPath);
        }

        const updated = await loadInvoiceById(id);
        return sendInvoice(res, updated);
      } catch (error) {
        if (uploadedPath) removeFileIfExists(uploadedPath);
        await transaction.rollback();
        console.error("Error saving payment proof image:", error);
        return res.status(error.status || 500).json({ error: error.message || "Failed to save payment proof image" });
      }
    });
  }
);

router.delete("/:id/payment-proof", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await loadInvoiceById(id, {
      transaction,
      include: [],
      lock: true,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!invoice.paymentProofImagePath) {
      await transaction.rollback();
      return res.status(404).json({ error: "Payment proof image not found" });
    }

    const previousPath = invoice.paymentProofImagePath;
    invoice.paymentProofImagePath = null;
    invoice.paymentProofOriginalName = null;
    invoice.paymentProofUploadedAt = null;
    invoice.paymentProofUploadedBy = null;
    invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
    await invoice.save({ transaction });
    await transaction.commit();

    removeFileIfExists(previousPath);

    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await transaction.rollback();
    console.error("Error deleting payment proof image:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to delete payment proof image" });
  }
});

router.get("/:id/payment-proofs/:proofId", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const proofId = Number(req.params.proofId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(proofId) || proofId <= 0) {
      return res.status(400).json({ error: "Invalid invoice or payment proof id" });
    }

    const proof = await InvoiceTrackerPaymentProof.findOne({
      where: { id: proofId, invoiceId: id },
      raw: true,
    });
    if (!proof) {
      return res.status(404).json({ error: "Payment proof not found" });
    }
    if (!proof.filePath || !fs.existsSync(proof.filePath)) {
      return res.status(404).json({ error: "Payment proof file not found" });
    }

    const downloadName = sanitizeString(proof.originalName) || path.basename(proof.filePath);
    return res.sendFile(path.resolve(proof.filePath), {
      headers: {
        "Content-Disposition": `inline; filename="${downloadName.replace(/"/g, "")}"`,
      },
    });
  } catch (error) {
    console.error("Error serving invoice tracker payment proof:", error);
    return res.status(500).json({ error: "Failed to load payment proof" });
  }
});

router.post("/:id/payment-proofs", auth, checkPermission("invoiceTracker", "edit"), (req, res) => {
  paymentProofUpload.array("files")(req, res, async (uploadError) => {
    const uploadedPaths = Array.isArray(req.files) ? req.files.map((file) => file.path).filter(Boolean) : [];
    if (uploadError) {
      console.error("Error uploading payment proofs:", uploadError);
      return res.status(400).json({ error: uploadError.message || "Failed to upload payment proofs" });
    }

    const transaction = await sequelize.transaction();
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        uploadedPaths.forEach(removeFileIfExists);
        await transaction.rollback();
        return res.status(400).json({ error: "Invalid invoice id" });
      }
      if (!Array.isArray(req.files) || req.files.length < 1) {
        await transaction.rollback();
        return res.status(400).json({ error: "No payment proof files uploaded" });
      }

      const invoice = await loadInvoiceById(id, {
        transaction,
        include: [],
        lock: true,
      });
      if (!invoice) {
        uploadedPaths.forEach(removeFileIfExists);
        await transaction.rollback();
        return res.status(404).json({ error: "Invoice not found" });
      }
      if (invoice.isArchived) {
        uploadedPaths.forEach(removeFileIfExists);
        await transaction.rollback();
        return res.status(400).json({ error: "Archived invoices cannot be updated" });
      }

      await InvoiceTrackerPaymentProof.bulkCreate(
        req.files.map((file) => ({
          invoiceId: invoice.id,
          filePath: file.path,
          originalName: file.originalname,
          mimeType: file.mimetype || null,
          uploadedAt: new Date(),
          uploadedBy: req.user?.id || null,
        })),
        { transaction }
      );

      invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
      await invoice.save({ transaction });
      await transaction.commit();

      const updated = await loadInvoiceById(id);
      return sendInvoice(res, updated);
    } catch (error) {
      uploadedPaths.forEach(removeFileIfExists);
      await transaction.rollback();
      console.error("Error saving invoice tracker payment proofs:", error);
      return res.status(error.status || 500).json({ error: error.message || "Failed to save payment proofs" });
    }
  });
});

router.delete("/:id/payment-proofs/:proofId", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    const proofId = Number(req.params.proofId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(proofId) || proofId <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice or payment proof id" });
    }

    const invoice = await loadInvoiceById(id, {
      transaction,
      include: [],
      lock: true,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    const proof = await InvoiceTrackerPaymentProof.findOne({
      where: { id: proofId, invoiceId: id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!proof) {
      await transaction.rollback();
      return res.status(404).json({ error: "Payment proof not found" });
    }

    const proofPath = proof.filePath;
    await proof.destroy({ transaction });
    invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
    await invoice.save({ transaction });
    await transaction.commit();

    removeFileIfExists(proofPath);

    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await transaction.rollback();
    console.error("Error deleting invoice tracker payment proof:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to delete payment proof" });
  }
});

router.get("/:id/invoice-attachment", auth, checkPermission("invoiceTracker", "view"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await loadInvoiceById(id, { include: [] });
    if (!invoice) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!invoice.invoiceAttachmentPath || !fs.existsSync(invoice.invoiceAttachmentPath)) {
      return res.status(404).json({ error: "Invoice attachment not found" });
    }

    const downloadName =
      sanitizeString(invoice.invoiceAttachmentOriginalName) || path.basename(invoice.invoiceAttachmentPath);
    return res.sendFile(path.resolve(invoice.invoiceAttachmentPath), {
      headers: {
        "Content-Disposition": `inline; filename="${downloadName.replace(/"/g, "")}"`,
      },
    });
  } catch (error) {
    console.error("Error serving invoice attachment:", error);
    return res.status(500).json({ error: "Failed to load invoice attachment" });
  }
});

router.post(
  "/:id/invoice-attachment",
  auth,
  checkPermission("invoiceTracker", "edit"),
  (req, res) => {
    invoiceAttachmentUpload.single("file")(req, res, async (uploadError) => {
      const uploadedPath = req.file?.path || null;
      if (uploadError) {
        console.error("Error uploading invoice attachment:", uploadError);
        return res.status(400).json({ error: uploadError.message || "Failed to upload invoice attachment" });
      }

      const transaction = await sequelize.transaction();
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(400).json({ error: "Invalid invoice id" });
        }
        if (!req.file) {
          await transaction.rollback();
          return res.status(400).json({ error: "No file uploaded" });
        }

        const invoice = await loadInvoiceById(id, {
          transaction,
          include: [],
          lock: true,
        });
        if (!invoice) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(404).json({ error: "Invoice not found" });
        }
        if (invoice.isArchived) {
          if (uploadedPath) removeFileIfExists(uploadedPath);
          await transaction.rollback();
          return res.status(400).json({ error: "Archived invoices cannot be updated" });
        }

        const previousPath = invoice.invoiceAttachmentPath;
        invoice.invoiceAttachmentPath = req.file.path;
        invoice.invoiceAttachmentOriginalName = req.file.originalname;
        invoice.invoiceAttachmentMimeType = req.file.mimetype || null;
        invoice.invoiceAttachmentUploadedAt = new Date();
        invoice.invoiceAttachmentUploadedBy = req.user?.id || null;
        invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
        await invoice.save({ transaction });
        await transaction.commit();

        if (previousPath && previousPath !== req.file.path) {
          removeFileIfExists(previousPath);
        }

        const updated = await loadInvoiceById(id);
        return sendInvoice(res, updated);
      } catch (error) {
        if (uploadedPath) removeFileIfExists(uploadedPath);
        await transaction.rollback();
        console.error("Error saving invoice attachment:", error);
        return res.status(error.status || 500).json({ error: error.message || "Failed to save invoice attachment" });
      }
    });
  }
);

router.delete("/:id/invoice-attachment", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await loadInvoiceById(id, {
      transaction,
      include: [],
      lock: true,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!invoice.invoiceAttachmentPath) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice attachment not found" });
    }

    const previousPath = invoice.invoiceAttachmentPath;
    invoice.invoiceAttachmentPath = null;
    invoice.invoiceAttachmentOriginalName = null;
    invoice.invoiceAttachmentMimeType = null;
    invoice.invoiceAttachmentUploadedAt = null;
    invoice.invoiceAttachmentUploadedBy = null;
    invoice.lastUpdatedBy = req.user?.id || invoice.lastUpdatedBy;
    await invoice.save({ transaction });
    await transaction.commit();

    removeFileIfExists(previousPath);

    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await transaction.rollback();
    console.error("Error deleting invoice attachment:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to delete invoice attachment" });
  }
});

router.post("/:id/send-payment-reminder", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      include: detailInvoiceIncludes,
    });
    if (!invoice) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!["credit", "partial"].includes(sanitizeString(invoice.paymentStatus))) {
      return res.status(400).json({ error: "Reminder emails can only be sent for credit or partial-payment invoices." });
    }
    if (!sanitizeString(invoice.paymentDueBy)) {
      return res.status(400).json({ error: "Payment due date is required before sending a reminder." });
    }

    const result = await sendReminderForInvoice(invoice, {
      triggerSource: "manual",
      initiatedBy: req.user?.id || null,
    });
    return res.json({
      success: true,
      recipientCount: result.sentCount,
      recipients: result.results.filter((entry) => entry.status === "sent").map((entry) => entry.recipientEmail),
      failedRecipients: result.results.filter((entry) => entry.status === "failed").map((entry) => entry.recipientEmail),
      message: `Reminder email sent to ${result.sentCount} recipient${result.sentCount === 1 ? "" : "s"}.`,
    });
  } catch (error) {
    console.error("Error sending invoice tracker payment reminder:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to send reminder email" });
  }
});

router.post("/:id/inbound-review", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    await ensureInboundEligibility(invoice, transaction);

    // Only set the flag when starting inbound for the first time (pending).
    // Once rows are being inbounded the flag is locked to prevent mid-process changes.
    if (invoice.inboundStatus === "pending") {
      const skipQty = req.body?.skipQuantityOnInbound === true;
      await invoice.update(
        { skipQuantityOnInbound: skipQty, lastUpdatedBy: req.user?.id || null },
        { transaction }
      );
    }

    await syncInvoiceInboundRows(invoice, transaction);
    await recomputeInvoiceInboundStatus(invoice.id, transaction, invoice.inboundCompletedBy || null);

    const payload = await buildInboundReviewResponse(invoice.id, transaction);
    await transaction.commit();
    return res.json(payload);
  } catch (error) {
    await transaction.rollback();
    console.error("Error preparing invoice inbound review:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to load inbound review" });
  }
});

router.post("/", auth, checkPermission("invoiceTracker", "create"), async (req, res) => {
  const { transaction, moved } = await beginTransaction();
  try {
    const vendorIdInput = parseOptionalInteger(req.body?.vendorId);
    const vendorName = sanitizeString(req.body?.vendorName);
    const invoiceNumber = sanitizeString(req.body?.invoiceNumber);
    const orderDate = sanitizeString(req.body?.orderDate);
    const shipmentStatus = sanitizeString(req.body?.shipmentStatus) || "order_placed";
    const itemCheckStatus = sanitizeString(req.body?.itemCheckStatus) || "not_checked";
    const paymentStatus = sanitizeString(req.body?.paymentStatus) || "unpaid";
    const paymentDueBy = sanitizeString(req.body?.paymentDueBy) || null;
    const paymentDate = sanitizeString(req.body?.paymentDate) || null;
    const partialPaymentAmount = toMoneyNumber(req.body?.partialPaymentAmount);
    const receivedDate = sanitizeString(req.body?.receivedDate) || null;
    const trackingInfo = sanitizeString(req.body?.trackingInfo) || null;
    const miscellaneousAmount = toMoneyNumber(req.body?.miscellaneousAmount);
    const shippingAmount = toMoneyNumber(req.body?.shippingAmount);
    const notes = sanitizeString(req.body?.notes) || null;
    const items = await buildItems(req.body?.items);
    const invoiceGrandTotal = computeInvoiceGrandTotal({
      items,
      miscellaneousAmount,
      shippingAmount,
    });

    const resolvedVendor = await resolveInvoiceVendor({
      vendorId: vendorIdInput,
      vendorName,
      actorUserId: req.user?.id || null,
      transaction,
    });

    const validationError = validateHeaderFields({
      vendorId: resolvedVendor.vendorId,
      vendorName: resolvedVendor.vendorName,
      invoiceNumber,
      notes,
      orderDate,
      shipmentStatus,
      itemCheckStatus,
      inboundStatus: "pending",
      paymentStatus,
      paymentDueBy,
      paymentDate,
      partialPaymentAmount,
      invoiceGrandTotal,
      receivedDate,
      trackingInfo,
      miscellaneousAmount,
      shippingAmount,
    });
    if (validationError) {
      await transaction.rollback();
      return res.status(400).json({ error: validationError });
    }

    const existingDuplicate = await findDuplicateInvoice({
      vendorId: resolvedVendor.vendorId,
      vendorName: resolvedVendor.vendorName,
      invoiceNumber,
      transaction,
    });
    if (existingDuplicate) {
      await transaction.rollback();
      return res.status(409).json({ error: "An invoice with this vendor and invoice number already exists" });
    }

    // After the move a new invoice is saved as "credit" (typed due date) or "unpaid", and the payment it was
    // entered with goes through the ledger below (the database guard refuses a new invoice that is already paid).
    const typedDueBy = paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null;
    const paymentFields = moved
      ? { paymentStatus: typedDueBy ? "credit" : "unpaid", paymentDueBy: typedDueBy, paymentDate: null, partialPaymentAmount: null }
      : {
          paymentStatus,
          paymentDueBy: typedDueBy,
          paymentDate: paymentStatus === "paid" ? paymentDate : null,
          partialPaymentAmount: paymentStatus === "partial" ? partialPaymentAmount : null,
        };

    const invoice = await InvoiceTrackerInvoice.create(
      {
        vendorId: resolvedVendor.vendorId,
        vendorName: resolvedVendor.vendorName,
        invoiceNumber,
        orderDate,
        shipmentStatus,
        itemCheckStatus,
        inboundStatus: "pending",
        ...paymentFields,
        receivedDate: shipmentStatus === "received" ? receivedDate : null,
        trackingInfo,
        miscellaneousAmount,
        shippingAmount,
        notes,
        createdBy: req.user?.id || null,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    if (items.length) {
      await InvoiceTrackerInvoiceItem.bulkCreate(
        items.map((item) => ({
          ...item,
          invoiceId: invoice.id,
        })),
        { transaction }
      );
    }

    if (moved) {
      // Its schedule, then the payment it was entered with: paid in full on its payment date, or a first part
      // dated with the payment date given for it, else today (before the move that row took the due date).
      await ledgerPayments().onCreated(
        {
          invoiceId: invoice.id,
          paymentStatus,
          paymentDate,
          paymentDueBy: typedDueBy,
          partialAmountCents: paymentStatus === "partial" && partialPaymentAmount !== null ? Math.round(partialPaymentAmount * 100) : null,
          // R2-4: "typed" or "terms", sent once the person has chosen (the first save is refused when they differ).
          dueDateChoice: sanitizeString(req.body?.dueDateChoice) || null,
        },
        req.user,
        transaction
      );
    } else if (paymentStatus === "partial" && partialPaymentAmount > 0) {
      // Seed payment log entry for initial partial payment amount
      await InvoiceTrackerPartialPayment.create(
        {
          invoiceId: invoice.id,
          amount: partialPaymentAmount,
          paymentDate: paymentDueBy || new Date().toISOString().slice(0, 10),
          notes: null,
          createdBy: req.user?.id || null,
        },
        { transaction }
      );
    }

    await transaction.commit();

    const created = await InvoiceTrackerInvoice.findOne({
      where: { id: invoice.id, isArchived: false },
      include: detailInvoiceIncludes,
    });
    return sendInvoice(res, created, 201);
  } catch (error) {
    await rollbackIfOpen(transaction);
    console.error("Error creating invoice tracker invoice:", error);
    return sendError(res, error, "Failed to create invoice");
  }
});

router.put("/:id", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const { transaction, moved } = await beginTransaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    // After the move: the vendor rows, then the invoice, in the ledger's lock order.
    if (moved) await ledgerPayments().lockForEdit({ invoiceId: id, vendorIds: [parseOptionalInteger(req.body?.vendorId)] }, transaction);

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    const expectedUpdatedAt = parseExpectedUpdatedAt(req.body?.expectedUpdatedAt);
    if (sanitizeString(req.body?.expectedUpdatedAt) && !expectedUpdatedAt) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid expectedUpdatedAt" });
    }
    const lockError = assertOptimisticLock(invoice, expectedUpdatedAt);
    if (lockError) {
      await transaction.rollback();
      return res.status(lockError.status).json(lockError.body);
    }

    const paymentStatus = sanitizeString(req.body?.paymentStatus) || "unpaid";
    const paymentDueBy = sanitizeString(req.body?.paymentDueBy) || null;
    const paymentDate = sanitizeString(req.body?.paymentDate) || null;
    const isPaymentOnlyEdit = invoice.inboundStatus !== "pending";
    const existingItemsForTotal = await InvoiceTrackerInvoiceItem.findAll({
      where: { invoiceId: invoice.id },
      attributes: ["unitPrice", "quantity"],
      raw: true,
      transaction,
    });
    const existingInvoiceGrandTotal = computeInvoiceGrandTotal({
      items: existingItemsForTotal,
      miscellaneousAmount: invoice.miscellaneousAmount,
      shippingAmount: invoice.shippingAmount,
    });

    // Compute partialPaymentAmount from the payment log (authoritative for existing invoices)
    const activePaymentRows = await InvoiceTrackerPartialPayment.findAll({
      where: { invoiceId: invoice.id, deletedAt: null },
      attributes: ["amount"],
      raw: true,
      transaction,
    });
    const computedPartialAmount = Number(
      activePaymentRows.reduce((sum, p) => sum + Number(p.amount || 0), 0).toFixed(2)
    );

    // After the move the payment fields follow the ledger: left out or unchanged, they are ignored; changed, they
    // are refused, except on an invoice with no balance ($0, nothing paid), which still sets them here as before.
    const paymentChange = moved && paymentFieldsChanged(invoice, req.body);
    const requestedPayment = { paymentStatus, paymentDueBy, paymentDate, partialAmountCents: 0 };

    if (isPaymentOnlyEdit) {
      if (!moved || paymentChange) {
        const paymentValidationError = validatePaymentFields({
          paymentStatus,
          paymentDueBy,
          paymentDate,
          partialPaymentAmount: moved ? 0 : computedPartialAmount,
          invoiceGrandTotal: existingInvoiceGrandTotal,
        });
        if (paymentValidationError) {
          await transaction.rollback();
          return res.status(400).json({ error: paymentValidationError });
        }
      }

      if (!moved) {
        await invoice.update(
          {
            paymentStatus,
            paymentDueBy: paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null,
            paymentDate: paymentStatus === "paid" ? paymentDate : null,
            partialPaymentAmount: paymentStatus === "partial" ? computedPartialAmount : null,
            lastUpdatedBy: req.user?.id || null,
          },
          { transaction }
        );
      } else if (paymentChange) {
        await invoice.update({ lastUpdatedBy: req.user?.id || null }, { transaction });
        await ledgerPayments().setNoBalanceStatus({ invoiceId: invoice.id, fields: requestedPayment }, transaction);
      }

      await transaction.commit();

      const updated = await InvoiceTrackerInvoice.findOne({
        where: { id: invoice.id, isArchived: false },
        include: detailInvoiceIncludes,
      });
      return sendInvoice(res, updated);
    }

    const vendorIdInput = parseOptionalInteger(req.body?.vendorId);
    const vendorName = sanitizeString(req.body?.vendorName);
    const invoiceNumber = sanitizeString(req.body?.invoiceNumber);
    const orderDate = sanitizeString(req.body?.orderDate);
    const shipmentStatus = sanitizeString(req.body?.shipmentStatus) || "order_placed";
    const itemCheckStatus = sanitizeString(req.body?.itemCheckStatus) || "not_checked";
    const receivedDate = sanitizeString(req.body?.receivedDate) || null;
    const trackingInfo = sanitizeString(req.body?.trackingInfo) || null;
    const miscellaneousAmount = toMoneyNumber(req.body?.miscellaneousAmount);
    const shippingAmount = toMoneyNumber(req.body?.shippingAmount);
    const notes = sanitizeString(req.body?.notes) || null;
    const items = await buildItems(req.body?.items);
    const updatedInvoiceGrandTotal = computeInvoiceGrandTotal({
      items,
      miscellaneousAmount,
      shippingAmount,
    });
    const resolvedVendor = await resolveInvoiceVendor({
      vendorId: vendorIdInput,
      vendorName,
      actorUserId: req.user?.id || null,
      transaction,
    });

    const validationError = validateHeaderFields({
      vendorId: resolvedVendor.vendorId,
      vendorName: resolvedVendor.vendorName,
      invoiceNumber,
      notes,
      orderDate,
      shipmentStatus,
      itemCheckStatus,
      inboundStatus: invoice.inboundStatus || "pending",
      // After the move, payment fields the form didn't change aren't checked: they are the ledger's.
      ...(moved && !paymentChange
        ? { paymentStatus: "unpaid", paymentDueBy: null, paymentDate: null, partialPaymentAmount: null }
        : { paymentStatus, paymentDueBy, paymentDate, partialPaymentAmount: moved ? 0 : computedPartialAmount }),
      invoiceGrandTotal: updatedInvoiceGrandTotal,
      receivedDate,
      trackingInfo,
      miscellaneousAmount,
      shippingAmount,
    });
    if (validationError) {
      await transaction.rollback();
      return res.status(400).json({ error: validationError });
    }

    const existingDuplicate = await findDuplicateInvoice({
      vendorId: resolvedVendor.vendorId,
      vendorName: resolvedVendor.vendorName,
      invoiceNumber,
      excludeId: invoice.id,
      transaction,
    });
    if (existingDuplicate) {
      await transaction.rollback();
      return res.status(409).json({ error: "An invoice with this vendor and invoice number already exists" });
    }

    if (moved) {
      // Refuses a vendor change once the invoice has payments, and changed payment fields unless it keeps no balance.
      await ledgerPayments().beforeEdit(
        { invoiceId: invoice.id, vendorId: resolvedVendor.vendorId, paymentChange, newTotalCents: Math.round(updatedInvoiceGrandTotal * 100) },
        transaction
      );
    }
    const previousReceivedDate = invoice.receivedDate || null;

    await invoice.update(
      {
        vendorId: resolvedVendor.vendorId,
        vendorName: resolvedVendor.vendorName,
        invoiceNumber,
        orderDate,
        shipmentStatus,
        itemCheckStatus,
        ...(moved
          ? {}
          : {
              paymentStatus,
              paymentDueBy: paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null,
              paymentDate: paymentStatus === "paid" ? paymentDate : null,
              partialPaymentAmount: paymentStatus === "partial" ? computedPartialAmount : null,
            }),
        receivedDate: shipmentStatus === "received" ? receivedDate : null,
        trackingInfo,
        miscellaneousAmount,
        shippingAmount,
        notes,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    await InvoiceTrackerInvoiceItem.destroy({
      where: { invoiceId: invoice.id },
      transaction,
    });
    if (items.length) {
      await InvoiceTrackerInvoiceItem.bulkCreate(
        items.map((item) => ({
          ...item,
          invoiceId: invoice.id,
        })),
        { transaction }
      );
    }

    await syncInvoiceInboundRows(invoice, transaction);
    await recomputeInvoiceInboundStatus(invoice.id, transaction, req.user?.id || null);

    if (moved) {
      // The schedule follows the total and the received date (the vendor it follows in the database); then a
      // no-balance invoice's fields.
      const receivedDateNow = shipmentStatus === "received" ? receivedDate : null;
      await ledgerPayments().afterEdit(
        {
          invoiceId: invoice.id,
          receivedDateChanged: previousReceivedDate !== (receivedDateNow || null),
          noBalance: paymentChange ? requestedPayment : null,
          dueDateChoice: sanitizeString(req.body?.dueDateChoice) || null,
        },
        req.user,
        transaction
      );
    }

    await transaction.commit();

    const updated = await InvoiceTrackerInvoice.findOne({
      where: { id: invoice.id, isArchived: false },
      include: detailInvoiceIncludes,
    });
    return sendInvoice(res, updated);
  } catch (error) {
    await rollbackIfOpen(transaction);
    console.error("Error updating invoice tracker invoice:", error);
    return sendError(res, error, "Failed to update invoice");
  }
});

router.post("/:id/inbound-rows/resolve", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    const rowId = Number(req.body?.rowId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(rowId) || rowId <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice or row id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    await ensureInboundEligibility(invoice, transaction);

    const row = await InvoiceTrackerInboundRow.findOne({
      where: { id: rowId, invoiceId: invoice.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({ error: "Inbound row not found" });
    }
    if (row.resolutionStatus === "inbounded") {
      await transaction.rollback();
      return res.status(409).json({ error: "This row has already been inbounded" });
    }

    const actualQty = toPositiveInteger(req.body?.actualQty, { allowZero: true });
    if (actualQty === null) {
      await transaction.rollback();
      return res.status(400).json({ error: "Actual quantity must be 0 or greater" });
    }
    const mismatchReason = sanitizeString(req.body?.mismatchReason);
    const isMatch = Number(actualQty) === Number(row.expectedQty || 0);

    if (!isMatch && !VALID_MISMATCH_REASONS.includes(mismatchReason)) {
      await transaction.rollback();
      return res.status(400).json({ error: "Mismatch reason is required when actual quantity differs from expected" });
    }

    await row.update(
      {
        actualQty,
        deltaQty: actualQty - Number(row.expectedQty || 0),
        resolutionStatus: "resolved",
        resolutionType: isMatch ? "match" : "mismatch",
        mismatchReason: isMatch ? null : mismatchReason,
        resolvedBy: req.user?.id || null,
        resolvedAt: new Date(),
      },
      { transaction }
    );

    await recomputeInvoiceInboundStatus(invoice.id, transaction, req.user?.id || null);
    const payload = await buildInboundReviewResponse(invoice.id, transaction);
    await transaction.commit();
    return res.json(payload);
  } catch (error) {
    await transaction.rollback();
    console.error("Error resolving invoice inbound row:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to resolve row" });
  }
});

router.post("/:id/inbound-rows/resolve-all", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    await ensureInboundEligibility(invoice, transaction);

    const rows = await InvoiceTrackerInboundRow.findAll({
      where: {
        invoiceId: invoice.id,
        resolutionStatus: {
          [Op.ne]: "inbounded",
        },
      },
      transaction,
    });

    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop
      await row.update(
        {
          actualQty: Number(row.expectedQty || 0),
          deltaQty: 0,
          resolutionStatus: "resolved",
          resolutionType: "match",
          mismatchReason: null,
          resolvedBy: req.user?.id || null,
          resolvedAt: new Date(),
        },
        { transaction }
      );
    }

    await recomputeInvoiceInboundStatus(invoice.id, transaction, req.user?.id || null);
    const payload = await buildInboundReviewResponse(invoice.id, transaction);
    await transaction.commit();
    return res.json(payload);
  } catch (error) {
    await transaction.rollback();
    console.error("Error resolving all invoice inbound rows:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to resolve rows" });
  }
});

// R1.2 (addendum §15): the receipt is one transaction in the Purchasing receiving service: batch, Inbound
// records, stock, row status, vendor price and average, activity log and inbound status commit together.
// A failure anywhere rolls everything back and the employee gets an error; before R1.2 the price, average
// and log were written after the commit and could be lost behind a success message (invoice 288).
// Request, response and eligibility rules are unchanged. An Idempotency-Key header (or body.requestId)
// makes a retried submit return the first result instead of running twice.
router.post("/:id/inbound-submit", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rowIds = Array.isArray(req.body?.rowIds)
      ? req.body.rowIds.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
      : [];

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }
    if (!rowIds.length) {
      return res.status(400).json({ error: "Select at least one resolved row to inbound" });
    }

    // eslint-disable-next-line global-require
    const { receiving } = require("../modules/purchasing");
    const requestId = String(req.get("Idempotency-Key") || req.body?.requestId || "").trim() || undefined;
    const result = await receiving.submitInboundRows({ invoiceId: id, rowIds, actor: req.user, requestId });

    const payload = await buildInboundReviewResponse(id);
    return res.json({
      ...payload,
      message: result.rowCount === 1 ? "Row inbounded successfully" : "Selected rows inbounded successfully",
    });
  } catch (error) {
    console.error("Error inbounding invoice rows:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to inbound selected rows" });
  }
});

router.post("/:id/reopen", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await loadInvoiceById(id, { transaction, include: [], lock: true });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (invoice.isArchived) {
      await transaction.rollback();
      return res.status(400).json({ error: "Archived invoices cannot be reopened" });
    }
    if (invoice.inboundStatus === "pending") {
      await transaction.rollback();
      return res.status(400).json({ error: "Invoice is still in pending inbound state — no need to reopen" });
    }

    await invoice.update(
      {
        reopenedAt: new Date(),
        reopenedBy: req.user?.id || null,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    await transaction.commit();
    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await transaction.rollback();
    console.error("Error reopening invoice:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to reopen invoice" });
  }
});

router.post("/:id/items/retroactive", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }
    if (!invoice.reopenedAt) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invoice must be reopened before adding retroactive items" });
    }
    if (invoice.inboundStatus === "pending") {
      await transaction.rollback();
      return res.status(400).json({ error: "Invoice is still pending — use the normal edit flow to add items" });
    }

    const items = await buildItems(req.body?.items);
    if (!items.length) {
      await transaction.rollback();
      return res.status(400).json({ error: "At least one valid item is required" });
    }

    const now = new Date();
    await InvoiceTrackerInvoiceItem.bulkCreate(
      items.map((item) => ({
        ...item,
        invoiceId: invoice.id,
        addedRetroactively: true,
        retroactivelyAddedAt: now,
        retroactivelyAddedBy: req.user?.id || null,
      })),
      { transaction }
    );

    // Create inbound rows directly from only the newly-added items.
    // We do NOT call syncInvoiceInboundRows here because it merges all invoice items
    // by sku+price key, which would collide with existing inbounded rows for the same
    // sku+price and silently skip creating a new row for the retroactive quantity.
    const retroGroups = groupInvoiceItems(items);
    const retroRowIds = [];
    for (const group of retroGroups) {
      // eslint-disable-next-line no-await-in-loop
      const retroRow = await InvoiceTrackerInboundRow.create(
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
      retroRowIds.push(retroRow.id);
    }
    // Marks the rows for Purchasing's "Items added later", where their stock can be added once received (decision
    // R2-5). The column comes with migration 070 and isn't in the model, so this route keeps working on a database
    // without it; the migration marks such rows itself (it matches them to their retroactive items).
    try {
      await sequelize.query("UPDATE invoiceTrackerInboundRows SET addedRetroactively = 1 WHERE id IN (:ids)", {
        replacements: { ids: retroRowIds },
        transaction,
      });
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) !== "ER_BAD_FIELD_ERROR") throw error;
    }
    await recomputeInvoiceInboundStatus(invoice.id, transaction, req.user?.id || null);

    // Retroactive items are always record-only — force the flag so inbounding these
    // rows never adds to product quantity. Once received, someone with Purchasing access can add their stock
    // if they were never counted (decision R2-5).
    // They don't change what is owed either: the invoice's payment schedule in Purchasing stays as it was and the
    // invoice shows there as "total changed" until someone decides: keep it as it is, or add the difference to
    // what is owed (decision R2-5).
    await invoice.update(
      { skipQuantityOnInbound: true, lastUpdatedBy: req.user?.id || null },
      { transaction }
    );
    await transaction.commit();

    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await transaction.rollback();
    console.error("Error adding retroactive items:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to add retroactive items" });
  }
});

router.post("/:id/partial-payments", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const { transaction, moved } = await beginTransaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    if (moved) await ledgerPayments().lockForEdit({ invoiceId: id }, transaction);
    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    if (moved) {
      // "Add Payment" after the move: one ledger payment for this invoice; a retry with the same request id
      // (body.requestId or the Idempotency-Key header) returns the first answer instead of paying twice.
      const movedAmount = toMoneyNumber(req.body?.amount);
      if (movedAmount === null || movedAmount <= 0) {
        await transaction.rollback();
        return res.status(400).json({ error: "Payment amount must be greater than 0" });
      }
      await ledgerPayments().recordPayment(
        {
          invoiceId: id,
          amountCents: Math.round(movedAmount * 100),
          date: sanitizeString(req.body?.paymentDate),
          note: sanitizeString(req.body?.notes) || null,
          requestId: requestIdFrom(req),
        },
        req.user,
        transaction
      );
      await transaction.commit();
      return sendInvoice(res, await loadInvoiceById(id));
    }

    if (invoice.paymentStatus === "paid") {
      await transaction.rollback();
      return res.status(400).json({ error: "Cannot add payments to an already paid invoice" });
    }

    const amount = toMoneyNumber(req.body?.amount);
    if (amount === null || amount <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Payment amount must be greater than 0" });
    }

    const paymentDate = sanitizeString(req.body?.paymentDate);
    if (!paymentDate || !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
      await transaction.rollback();
      return res.status(400).json({ error: "Payment date is required and must be in YYYY-MM-DD format" });
    }

    const rawNotes = sanitizeString(req.body?.notes) || null;
    const notes = rawNotes && rawNotes.length > 2000 ? rawNotes.slice(0, 2000) : rawNotes;

    const existingPayments = await InvoiceTrackerPartialPayment.findAll({
      where: { invoiceId: id, deletedAt: null },
      attributes: ["amount"],
      raw: true,
      transaction,
    });
    const currentTotal = Number(
      existingPayments.reduce((sum, p) => sum + Number(p.amount || 0), 0).toFixed(2)
    );

    const invoiceItems = await InvoiceTrackerInvoiceItem.findAll({
      where: { invoiceId: id },
      attributes: ["unitPrice", "quantity"],
      raw: true,
      transaction,
    });
    const invoiceGrandTotal = computeInvoiceGrandTotal({
      items: invoiceItems,
      miscellaneousAmount: invoice.miscellaneousAmount,
      shippingAmount: invoice.shippingAmount,
    });

    if (currentTotal + amount > invoiceGrandTotal + 0.001) {
      await transaction.rollback();
      return res.status(400).json({
        error: `Payment would exceed invoice total. Paid so far: $${currentTotal.toFixed(2)}, invoice total: $${invoiceGrandTotal.toFixed(2)}`,
      });
    }

    await InvoiceTrackerPartialPayment.create(
      { invoiceId: id, amount, paymentDate, notes, createdBy: req.user?.id || null },
      { transaction }
    );

    const newTotal = Number((currentTotal + amount).toFixed(2));
    // "credit" status is user-controlled — don't override it.
    // "unpaid" → "partial" only when paymentDueBy is already set (required for "partial" validation).
    // Any other status (e.g. already "partial") stays as-is.
    let newPaymentStatus = invoice.paymentStatus;
    if (invoice.paymentStatus === "unpaid" && invoice.paymentDueBy) {
      newPaymentStatus = "partial";
    }

    await invoice.update(
      {
        partialPaymentAmount: newTotal,
        paymentStatus: newPaymentStatus,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    await transaction.commit();
    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await rollbackIfOpen(transaction);
    console.error("Error adding partial payment:", error);
    return sendError(res, error, "Failed to add payment");
  }
});

// "Mark paid" after the move: pays what is open on the invoice, on the date given, through the ledger. Before the
// move the form's payment status does this, as it always has.
router.post("/:id/mark-paid", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const { transaction, moved } = await beginTransaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }
    if (!moved) {
      await transaction.rollback();
      return res.status(409).json({ error: "Set the payment status in the invoice form.", code: "payments_not_moved" });
    }
    await ledgerPayments().lockForEdit({ invoiceId: id }, transaction);
    const invoice = await InvoiceTrackerInvoice.findOne({ where: { id, isArchived: false }, transaction });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }
    await ledgerPayments().markPaid(
      { invoiceId: id, date: sanitizeString(req.body?.paymentDate), requestId: requestIdFrom(req) },
      req.user,
      transaction
    );
    await transaction.commit();
    return sendInvoice(res, await loadInvoiceById(id));
  } catch (error) {
    await rollbackIfOpen(transaction);
    console.error("Error marking invoice paid:", error);
    return sendError(res, error, "Failed to mark the invoice paid");
  }
});

router.delete("/:id/partial-payments/:paymentId", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const { transaction, moved } = await beginTransaction();
  try {
    const id = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(paymentId) || paymentId <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice or payment id" });
    }

    if (moved) {
      // Decision R2-1 (B): after the move a payment is cancelled in Purchasing, with a reason, by someone with
      // permission to reverse payments. It stays in the history as cancelled.
      await transaction.rollback();
      return res.status(409).json({
        error: "Payments are cancelled in Purchasing now, with a reason, by someone allowed to reverse payments. Open the invoice there.",
        code: "cancel_in_purchasing",
        details: { purchasingInvoiceUrl: `/purchasing/invoices/${id}` },
      });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    const payment = await InvoiceTrackerPartialPayment.findOne({
      where: { id: paymentId, invoiceId: id, deletedAt: null },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!payment) {
      await transaction.rollback();
      return res.status(404).json({ error: "Payment not found" });
    }

    await payment.update(
      { deletedAt: new Date(), deletedBy: req.user?.id || null },
      { transaction }
    );

    const remaining = await InvoiceTrackerPartialPayment.findAll({
      where: { invoiceId: id, deletedAt: null },
      attributes: ["amount"],
      raw: true,
      transaction,
    });
    const newTotal = Number(remaining.reduce((sum, p) => sum + Number(p.amount || 0), 0).toFixed(2));

    // "credit" status is user-controlled — preserve it even when all payments are removed.
    // Only reset "partial" → "unpaid" when the total hits zero.
    let newPaymentStatus = invoice.paymentStatus;
    if (invoice.paymentStatus === "partial" && newTotal === 0) {
      newPaymentStatus = "unpaid";
    }

    await invoice.update(
      { partialPaymentAmount: newTotal, paymentStatus: newPaymentStatus, lastUpdatedBy: req.user?.id || null },
      { transaction }
    );

    await transaction.commit();
    const updated = await loadInvoiceById(id);
    return sendInvoice(res, updated);
  } catch (error) {
    await rollbackIfOpen(transaction);
    console.error("Error removing partial payment:", error);
    return sendError(res, error, "Failed to remove payment");
  }
});

router.delete("/:id", auth, checkPermission("invoiceTracker", "delete"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: false },
      transaction,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Invoice not found" });
    }

    const expectedUpdatedAt = parseExpectedUpdatedAt(req.body?.expectedUpdatedAt);
    if (sanitizeString(req.body?.expectedUpdatedAt) && !expectedUpdatedAt) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid expectedUpdatedAt" });
    }
    const lockError = assertOptimisticLock(invoice, expectedUpdatedAt);
    if (lockError) {
      await transaction.rollback();
      return res.status(lockError.status).json(lockError.body);
    }

    await invoice.update(
      {
        isArchived: true,
        archivedAt: new Date(),
        archivedBy: req.user?.id || null,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    await transaction.commit();
    return res.json({ message: "Invoice archived successfully" });
  } catch (error) {
    await transaction.rollback();
    console.error("Error deleting invoice:", error);
    return res.status(500).json({ error: "Failed to archive invoice" });
  }
});

router.patch("/:id/restore", auth, checkPermission("invoiceTracker", "edit"), async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid invoice id" });
    }

    const invoice = await InvoiceTrackerInvoice.findOne({
      where: { id, isArchived: true },
      transaction,
    });
    if (!invoice) {
      await transaction.rollback();
      return res.status(404).json({ error: "Archived invoice not found" });
    }

    const expectedUpdatedAt = parseExpectedUpdatedAt(req.body?.expectedUpdatedAt);
    if (sanitizeString(req.body?.expectedUpdatedAt) && !expectedUpdatedAt) {
      await transaction.rollback();
      return res.status(400).json({ error: "Invalid expectedUpdatedAt" });
    }
    const lockError = assertOptimisticLock(invoice, expectedUpdatedAt);
    if (lockError) {
      await transaction.rollback();
      return res.status(lockError.status).json(lockError.body);
    }

    const existingDuplicate = await findDuplicateInvoice({
      vendorId: invoice.vendorId || null,
      vendorName: invoice.vendorName,
      invoiceNumber: invoice.invoiceNumber,
      excludeId: invoice.id,
      transaction,
    });
    if (existingDuplicate) {
      await transaction.rollback();
      return res.status(409).json({
        error: "Cannot restore because an active invoice with this vendor and invoice number already exists",
      });
    }

    await invoice.update(
      {
        isArchived: false,
        archivedAt: null,
        archivedBy: null,
        lastUpdatedBy: req.user?.id || null,
      },
      { transaction }
    );

    await transaction.commit();
    return res.json({ message: "Invoice restored successfully" });
  } catch (error) {
    await transaction.rollback();
    console.error("Error restoring invoice:", error);
    return res.status(500).json({ error: "Failed to restore invoice" });
  }
});

module.exports = router;
