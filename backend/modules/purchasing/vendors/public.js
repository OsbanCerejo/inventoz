"use strict";

// What other packages may use from the vendors package (exported through modules/purchasing/index.js as
// `vendors`). Stable surface; everything else in this folder is internal.
//
// Each function takes an optional { transaction } so callers can read inside their own transaction (the ledger
// captures terms under its vendor lock). The default instance uses the application's Sequelize (models/);
// createVendorQueries({ sequelize }) builds one on another instance.
//
// Effective-dating rule (getEffectiveTerms, getCreditFacility): an agreement is in force on D when
//   status IN ('active','superseded') AND effectiveFrom <= D AND (effectiveTo IS NULL OR effectiveTo >= D).
// "superseded" rows still govern the dates up to their effectiveTo; cancelled rows never count.

const { createVendorServices } = require("./services");
const { normalizeVendorName, vendorCodeFor, derivedCode } = require("./names");
const { validateTerms, TERM_TYPES, BASES } = require("./terms");

const createVendorQueries = ({ sequelize }) => {
  const s = createVendorServices({ sequelize });
  return {
    /** Refuses (404 / 409 vendor_inactive / 409 vendor_merged) unless new purchasing records may use the vendor. */
    assertVendorUsable: (vendorId, options) => s.vendors.assertVendorUsable(vendorId, options),
    /** { agreementId, vendorId, effectiveFrom, effectiveTo, status, terms } in force on onDate ("YYYY-MM-DD"), or null. */
    getEffectiveTerms: (vendorId, onDate, options) => s.agreements.getEffectiveTerms(vendorId, onDate, options),
    /** { agreementId, creditLimitCents, exposureBasis, creditLimitAction, ... } in force on onDate, or null (none or expired). */
    getCreditFacility: (vendorId, onDate, options) => s.agreements.getCreditFacility(vendorId, onDate, options),
    /** Latest vendor-confirmed available credit on or before asOf: { availableCreditCents, confirmedOn, ageDays, ... } or null. */
    getLastCreditConfirmation: (vendorId, options) => s.agreements.getLastCreditConfirmation(vendorId, options),
    /** Active contacts subscribed to topic on channel (email | whatsapp | sms), not opted out: [{ contactId, name, channel, address, ... }]. */
    getRecipients: (vendorId, topic, channel, options) => s.contacts.getRecipients(vendorId, topic, channel, options),
  };
};

/**
 * Dec 14 and 15: edits an agreement in place or deletes it, inside the caller's transaction when one is given (the
 * ledger's agreement edit moves the invoices that follow it in the same transaction). See agreementService.update, remove.
 */
const createAgreementWriter = ({ sequelize }) => {
  const s = createVendorServices({ sequelize });
  return { update: (...args) => s.agreements.update(...args), remove: (...args) => s.agreements.remove(...args) };
};

let defaultQueries = null;
const queries = () => {
  if (!defaultQueries) {
    // eslint-disable-next-line global-require
    defaultQueries = createVendorQueries({ sequelize: require("../../../models").sequelize });
  }
  return defaultQueries;
};

module.exports = {
  createVendorQueries,
  createAgreementWriter,
  assertVendorUsable: (...args) => queries().assertVendorUsable(...args),
  getEffectiveTerms: (...args) => queries().getEffectiveTerms(...args),
  getCreditFacility: (...args) => queries().getCreditFacility(...args),
  getLastCreditConfirmation: (...args) => queries().getLastCreditConfirmation(...args),
  getRecipients: (...args) => queries().getRecipients(...args),
  normalizeVendorName,
  vendorCodeFor,
  derivedCode,
  validateTerms,
  TERM_TYPES,
  BASES,
};
