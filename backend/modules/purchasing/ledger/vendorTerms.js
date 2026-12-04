"use strict";

// The vendor's effective terms, credit facility and last confirmed credit, from Package V (Vendor Master,
// vendors/public.js). V's rule: an agreement is in force on D when
//   status IN ('active','superseded') AND effectiveFrom <= D AND (effectiveTo IS NULL OR effectiveTo >= D),
// newest effectiveFrom first; a superseded row still governs the dates up to its effectiveTo; a facility past
// its expiresOn is none.
//
// The dashboard needs every vendor's facility and confirmation at once; getCreditFacilities and
// latestConfirmations read them in one query each with exactly V's rule (a test compares them with V's
// per-vendor answers), so the dashboard stays within its time budget.

const { createVendorQueries, validateTerms: validateAgreementTerms } = require("../vendors/public");
const { toCents } = require("../shared/money");
const { daysBetween } = require("./dates");

const byInstance = new WeakMap();
const vendorsOn = (sequelize) => {
  if (!byInstance.has(sequelize)) byInstance.set(sequelize, createVendorQueries({ sequelize }));
  return byInstance.get(sequelize);
};

/** { agreementId, terms, effectiveFrom, effectiveTo, status } in force on onDate, or null. */
const getEffectiveTerms = (sequelize, vendorId, onDate, { transaction } = {}) => vendorsOn(sequelize).getEffectiveTerms(vendorId, onDate, { transaction });

/** { agreementId, creditLimitCents, exposureBasis, creditLimitAction, reviewOn, expiresOn, reviewDue } or null. */
const getCreditFacility = async (sequelize, vendorId, onDate, { transaction } = {}) => {
  const f = await vendorsOn(sequelize).getCreditFacility(vendorId, onDate, { transaction });
  if (!f) return null;
  return {
    agreementId: f.agreementId,
    creditLimitCents: f.creditLimitCents ?? null,
    exposureBasis: f.exposureBasis || "net",
    creditLimitAction: f.creditLimitAction || "warn",
    reviewOn: f.reviewOn || null,
    expiresOn: f.expiresOn || null,
    reviewDue: Boolean(f.reviewDue),
  };
};

/** { availableCreditCents, confirmedOn, ageDays, source } on or before asOf, or null. */
const getLastCreditConfirmation = async (sequelize, vendorId, asOf, { transaction } = {}) => {
  const c = await vendorsOn(sequelize).getLastCreditConfirmation(vendorId, { asOf, transaction });
  return c ? { availableCreditCents: c.availableCreditCents, confirmedOn: c.confirmedOn, ageDays: c.ageDays, source: c.source || null } : null;
};

/** 404, or 409 vendor_inactive / vendor_merged, unless new purchasing records may use the vendor. */
const assertVendorUsable = (sequelize, vendorId, { transaction } = {}) => vendorsOn(sequelize).assertVendorUsable(vendorId, { transaction });

/** Every vendor's facility in force on onDate (V's rule), one query. Map vendorId → facility. */
const getCreditFacilities = async (sequelize, onDate, { transaction } = {}) => {
  const [rows] = await sequelize.query(
    `SELECT a.vendorId, a.id, a.creditLimit, a.exposureBasis, a.creditLimitAction,
            DATE_FORMAT(a.reviewOn, '%Y-%m-%d') AS reviewOn, DATE_FORMAT(a.expiresOn, '%Y-%m-%d') AS expiresOn
       FROM vendorAgreements a
      WHERE a.kind = 'credit_facility' AND a.status IN ('active', 'superseded')
        AND a.effectiveFrom <= :onDate AND (a.effectiveTo IS NULL OR a.effectiveTo >= :onDate)
      ORDER BY a.vendorId, a.effectiveFrom DESC, a.id DESC`,
    { replacements: { onDate }, transaction }
  );
  const map = new Map();
  const seen = new Set();
  rows.forEach((r) => {
    if (seen.has(r.vendorId)) return;
    seen.add(r.vendorId);
    if (r.expiresOn && r.expiresOn < onDate) return;
    map.set(r.vendorId, {
      agreementId: r.id,
      creditLimitCents: r.creditLimit === null ? null : toCents(r.creditLimit),
      exposureBasis: r.exposureBasis || "net",
      creditLimitAction: r.creditLimitAction || "warn",
      reviewOn: r.reviewOn,
      expiresOn: r.expiresOn,
      reviewDue: Boolean(r.reviewOn && r.reviewOn <= onDate),
    });
  });
  return map;
};

/** Latest confirmation on or before asOf for each vendor (V's rule), one query. Map vendorId → confirmation. */
const latestConfirmations = async (sequelize, vendorIds, asOf, { transaction } = {}) => {
  if (!vendorIds.length) return new Map();
  const [rows] = await sequelize.query(
    `SELECT c.vendorId, c.availableCredit, DATE_FORMAT(c.confirmedOn, '%Y-%m-%d') AS confirmedOn, c.source
       FROM vendorCreditConfirmations c
      WHERE c.vendorId IN (:ids) AND c.confirmedOn <= :asOf
      ORDER BY c.vendorId, c.confirmedOn DESC, c.id DESC`,
    { replacements: { ids: vendorIds, asOf }, transaction }
  );
  const m = new Map();
  rows.forEach((r) => {
    if (m.has(r.vendorId)) return;
    m.set(r.vendorId, { availableCreditCents: toCents(r.availableCredit), confirmedOn: r.confirmedOn, ageDays: daysBetween(r.confirmedOn, asOf), source: r.source || null });
  });
  return m;
};

/**
 * termsJson as Package V defines it (one definition for agreements and invoice overrides); 400 invalid_terms.
 * The ledger then normalizes it with its own defaults (terms.validateTerms).
 */
module.exports = { validateAgreementTerms, getEffectiveTerms, getCreditFacility, getLastCreditConfirmation, assertVendorUsable, getCreditFacilities, latestConfirmations };
