"use strict";

// Pieces every vendor service uses: the vendor row lock, the safe column list (never the encrypted tax id),
// serialization, and the redaction pass applied to anything read back from the audit trail.

const { httpError } = require("../shared/db");
const { vendorCodeFor, derivedCode } = require("./names");

// Every column of invoiceTrackerVendors except taxIdEncrypted. Reads never select the ciphertext unless they
// are the audited reveal.
const VENDOR_COLUMNS = [
  "id",
  "vendorCode",
  "name",
  "normalizedName",
  "legalName",
  "status",
  "mergedIntoVendorId",
  "categoryCode",
  "businessType",
  "website",
  "ourAccountNumber",
  "relationshipStartDate",
  "notes",
  "registrationInfo",
  "taxClassification",
  "taxIdLast4",
  "invoiceEmail",
  "remittanceEmail",
  "billingContactId",
  "remittanceContactId",
  "preferredPaymentMethod",
  "currency",
  "billingInstructions",
  "deactivatedAt",
  "deactivatedBy",
  "deactivationReason",
  "createdBy",
  "lastUpdatedBy",
  "createdAt",
  "updatedAt",
];
const vendorColumns = (alias = "v") => VENDOR_COLUMNS.map((c) => `${alias}.${c}`).join(", ");

// The vendor row version moves forward on every write, even twice in one second (the column has second
// precision), so optimistic concurrency can't miss a change.
const BUMP_UPDATED_AT = "updatedAt = GREATEST(NOW(), updatedAt + INTERVAL 1 SECOND)";

const loadVendor = async (sequelize, vendorId, { transaction, lock = false } = {}) => {
  const [rows] = await sequelize.query(
    `SELECT ${vendorColumns("v")}, (v.taxIdEncrypted IS NOT NULL) AS hasTaxId FROM invoiceTrackerVendors v WHERE v.id = :vendorId${lock ? " FOR UPDATE" : ""}`,
    { replacements: { vendorId }, transaction }
  );
  return rows[0] || null;
};

/** Locks the vendor row (the first lock of every vendor write) and returns it; 404 when it doesn't exist. */
const lockVendor = async (sequelize, vendorId, transaction) => {
  const row = await loadVendor(sequelize, vendorId, { transaction, lock: true });
  if (!row) throw httpError(404, "Vendor not found.", "vendor_not_found");
  return row;
};

const requireVendor = async (sequelize, vendorId, options = {}) => {
  const row = await loadVendor(sequelize, vendorId, options);
  if (!row) throw httpError(404, "Vendor not found.", "vendor_not_found");
  return row;
};

/** Merged vendors are history: nothing new is attached to them. */
const assertNotMerged = (vendor) => {
  if (vendor.status === "merged") {
    const error = httpError(409, "This vendor was merged into another vendor. Make changes on that vendor.", "vendor_merged");
    error.details = { mergedIntoVendorId: vendor.mergedIntoVendorId };
    throw error;
  }
};

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

const serializeVendor = (row, extra = {}) => ({
  id: Number(row.id),
  vendorCode: vendorCodeFor(row),
  hasCustomCode: Boolean(row.vendorCode) && row.vendorCode !== derivedCode(row.id),
  name: row.name,
  normalizedName: row.normalizedName,
  legalName: row.legalName,
  status: row.status,
  mergedIntoVendorId: row.mergedIntoVendorId,
  categoryCode: row.categoryCode,
  businessType: row.businessType,
  website: row.website,
  ourAccountNumber: row.ourAccountNumber,
  relationshipStartDate: row.relationshipStartDate,
  notes: row.notes,
  registrationInfo: row.registrationInfo,
  taxClassification: row.taxClassification,
  hasTaxId: Boolean(Number(row.hasTaxId)) || Boolean(row.taxIdLast4),
  taxIdLast4: row.taxIdLast4,
  taxIdMasked: row.taxIdLast4 ? `*****${row.taxIdLast4}` : null,
  invoiceEmail: row.invoiceEmail,
  remittanceEmail: row.remittanceEmail,
  billingContactId: row.billingContactId,
  remittanceContactId: row.remittanceContactId,
  preferredPaymentMethod: row.preferredPaymentMethod,
  currency: row.currency,
  billingInstructions: row.billingInstructions,
  deactivatedAt: iso(row.deactivatedAt),
  deactivatedBy: row.deactivatedBy,
  deactivationReason: row.deactivationReason,
  createdBy: row.createdBy,
  lastUpdatedBy: row.lastUpdatedBy,
  createdAt: iso(row.createdAt),
  updatedAt: iso(row.updatedAt),
  ...extra,
});

// Defence in depth for anything read back from events: keys that could hold a full identifier are replaced.
// Last-four fields and booleans ("hasIntermediary") are kept.
const SENSITIVE_KEY = /(accountnumber|routingnumber|iban|taxid|intermediary|instructions|password|token|secret)(?!.*(last4|masked))/i;
const redact = (value) => {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    Object.keys(value).forEach((k) => {
      const v = value[k];
      if (SENSITIVE_KEY.test(k) && !/^our/i.test(k) && typeof v !== "boolean" && v !== null && typeof v !== "object") out[k] = "[redacted]";
      else out[k] = redact(v);
    });
    return out;
  }
  return value;
};

const parseJson = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch (error) {
      return null;
    }
  }
  return value;
};

/** The request id of an idempotent call: the Idempotency-Key header, else body.requestId. */
const requestIdOf = (req) => req.get("Idempotency-Key") || req.body?.requestId || null;

module.exports = {
  VENDOR_COLUMNS,
  vendorColumns,
  BUMP_UPDATED_AT,
  loadVendor,
  lockVendor,
  requireVendor,
  assertNotMerged,
  serializeVendor,
  redact,
  parseJson,
  iso,
  requestIdOf,
};
