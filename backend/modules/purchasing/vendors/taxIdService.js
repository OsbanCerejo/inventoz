"use strict";

// The vendor's tax identifier: stored encrypted (core/crypto), shown as the last four everywhere. The full value
// comes back only from the audited reveal (permission vendorTax.view and a reason); the audit row never holds it.

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const cipher = require("../../../core/crypto/fieldCipher");
const v = require("./validate");
const { lockVendor, assertNotMerged, BUMP_UPDATED_AT } = require("./common");

const CONTEXT = "invoiceTrackerVendors.taxId";

/** Strips spaces, dashes, dots and slashes; 4–20 letters or digits. */
const normalizeTaxId = (value) => {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  if (typeof value !== "string" && typeof value !== "number") throw v.bad("taxId", "taxId must be text.", "invalid_tax_id");
  const out = String(value).replace(/[\s.\-/]/g, "").toUpperCase();
  if (!/^[A-Z0-9]{4,20}$/.test(out)) throw v.bad("taxId", "taxId must have 4 to 20 letters or digits.", "invalid_tax_id");
  return out;
};

const createTaxIdService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  /** Sets (or clears, with null) the tax id. Needs the encryption key. */
  const setTaxId = (vendorId, body = {}, actor) => {
    cipher.assertAvailable();
    Object.keys(body).forEach((k) => {
      if (!["taxId", "taxClassification", "reason", "requestId"].includes(k)) throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    if (!v.has(body, "taxId")) throw v.bad("taxId", "taxId is required (null clears it).", "required");
    const taxId = normalizeTaxId(body.taxId);
    const classification = v.has(body, "taxClassification") ? v.text(body.taxClassification, "taxClassification", { max: 64 }) : undefined;
    const reasonText = v.text(body.reason, "reason", { max: 500 });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const { blob } = taxId ? cipher.encrypt(taxId, { context: CONTEXT }) : { blob: null };
      const last4 = taxId ? cipher.last4(taxId) : null;
      await q(
        `UPDATE invoiceTrackerVendors SET taxIdEncrypted = :blob, taxIdLast4 = :last4${classification !== undefined ? ", taxClassification = :classification" : ""},
                lastUpdatedBy = :userId, ${BUMP_UPDATED_AT} WHERE id = :vendorId`,
        { blob, last4, classification, userId: actor?.id || null, vendorId: vendor.id },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: taxId ? "vendor.tax_id_set" : "vendor.tax_id_cleared",
        entityType: "vendor",
        entityId: vendor.id,
        vendorId: vendor.id,
        before: { taxIdLast4: vendor.taxIdLast4 || null },
        after: { taxIdLast4: last4, ...(classification !== undefined ? { taxClassification: classification } : {}) },
        reason: reasonText,
      });
      return { vendorId: vendor.id, taxIdLast4: last4, taxIdMasked: last4 ? `*****${last4}` : null, hasTaxId: Boolean(taxId) };
    });
  };

  /** Returns the full tax id. Audited (who, when, why), never with the value. */
  const revealTaxId = (vendorId, body = {}, actor) => {
    cipher.assertAvailable();
    const reasonText = v.reason(body.reason);
    return withTransaction(sequelize, async (transaction) => {
      const [rows] = await q("SELECT id, taxIdEncrypted, taxIdLast4 FROM invoiceTrackerVendors WHERE id = :vendorId", { vendorId }, transaction);
      if (!rows.length) throw httpError(404, "Vendor not found.", "vendor_not_found");
      if (!rows[0].taxIdEncrypted) throw httpError(404, "This vendor has no tax id on file.", "no_tax_id");
      const taxId = cipher.decrypt(rows[0].taxIdEncrypted, { context: CONTEXT });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.tax_id_revealed",
        entityType: "vendor",
        entityId: rows[0].id,
        vendorId: rows[0].id,
        after: { taxIdLast4: rows[0].taxIdLast4 },
        reason: reasonText,
      });
      return { vendorId: rows[0].id, taxId };
    });
  };

  return { setTaxId, revealTaxId };
};

module.exports = { createTaxIdService, normalizeTaxId, TAX_ID_CONTEXT: CONTEXT };
