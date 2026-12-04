"use strict";

// The payment terms document stored in vendorAgreements.termsJson (and later snapshotted per invoice by the
// ledger). Version 1:
//   { schemaVersion: 1, type, netDays, basis, fixedDate, installments: { count, intervalDays, firstDueDays }, depositPercent }
// Only the keys a type uses are allowed (null is accepted and dropped); anything else is refused, so a stored
// document always means exactly one thing.

const { bad, date: checkDate } = require("./validate");

const TERM_TYPES = Object.freeze(["net", "prepaid", "due_on_receipt", "fixed_date", "installments", "deposit_balance"]);
const BASES = Object.freeze(["invoice_date", "order_date", "ship_date", "received_date"]);

const KEYS = {
  net: { required: ["netDays", "basis"], optional: [] },
  prepaid: { required: [], optional: [] },
  due_on_receipt: { required: [], optional: ["basis"] },
  fixed_date: { required: ["fixedDate"], optional: [] },
  installments: { required: ["installments", "basis"], optional: [] },
  deposit_balance: { required: ["depositPercent", "netDays", "basis"], optional: [] },
};
const ALL_KEYS = new Set(["schemaVersion", "type", "netDays", "basis", "fixedDate", "installments", "depositPercent"]);

const int = (value, field, min, max) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw bad(`termsJson.${field}`, `termsJson.${field} must be a whole number from ${min} to ${max}.`, "invalid_terms");
  }
  return value;
};

/** Validates and returns the canonical terms object. Throws 400 `invalid_terms`. */
const validateTerms = (input) => {
  let terms = input;
  if (typeof terms === "string") {
    try {
      terms = JSON.parse(terms);
    } catch (error) {
      throw bad("termsJson", "termsJson is not valid JSON.", "invalid_terms");
    }
  }
  if (!terms || typeof terms !== "object" || Array.isArray(terms)) throw bad("termsJson", "termsJson must be an object.", "invalid_terms");
  Object.keys(terms).forEach((k) => {
    if (!ALL_KEYS.has(k)) throw bad(`termsJson.${k}`, `termsJson has an unknown key: ${k}.`, "invalid_terms");
  });
  if (terms.schemaVersion !== 1) throw bad("termsJson.schemaVersion", "termsJson.schemaVersion must be 1.", "invalid_terms");
  if (!TERM_TYPES.includes(terms.type)) {
    throw bad("termsJson.type", `termsJson.type must be one of: ${TERM_TYPES.join(", ")}.`, "invalid_terms");
  }
  const spec = KEYS[terms.type];
  const used = new Set([...spec.required, ...spec.optional]);
  Object.keys(terms).forEach((k) => {
    if (k === "schemaVersion" || k === "type" || terms[k] === null || terms[k] === undefined) return;
    if (!used.has(k)) throw bad(`termsJson.${k}`, `termsJson.${k} is not used by ${terms.type} terms.`, "invalid_terms");
  });
  spec.required.forEach((k) => {
    if (terms[k] === null || terms[k] === undefined) throw bad(`termsJson.${k}`, `termsJson.${k} is required for ${terms.type} terms.`, "invalid_terms");
  });

  const out = { schemaVersion: 1, type: terms.type };
  const present = (k) => used.has(k) && terms[k] !== null && terms[k] !== undefined;
  if (present("netDays")) out.netDays = int(terms.netDays, "netDays", 0, 730);
  if (present("basis")) {
    if (!BASES.includes(terms.basis)) throw bad("termsJson.basis", `termsJson.basis must be one of: ${BASES.join(", ")}.`, "invalid_terms");
    out.basis = terms.basis;
  }
  if (present("fixedDate")) {
    try {
      out.fixedDate = checkDate(terms.fixedDate, "termsJson.fixedDate", { required: true });
    } catch (error) {
      throw bad("termsJson.fixedDate", "termsJson.fixedDate must be a date like 2026-12-31.", "invalid_terms");
    }
  }
  if (present("installments")) {
    const ins = terms.installments;
    if (!ins || typeof ins !== "object" || Array.isArray(ins)) throw bad("termsJson.installments", "termsJson.installments must be an object.", "invalid_terms");
    Object.keys(ins).forEach((k) => {
      if (!["count", "intervalDays", "firstDueDays"].includes(k)) throw bad(`termsJson.installments.${k}`, `termsJson.installments has an unknown key: ${k}.`, "invalid_terms");
    });
    out.installments = {
      count: int(ins.count, "installments.count", 2, 60),
      intervalDays: int(ins.intervalDays, "installments.intervalDays", 1, 365),
      firstDueDays: int(ins.firstDueDays, "installments.firstDueDays", 0, 730),
    };
  }
  if (present("depositPercent")) {
    const p = terms.depositPercent;
    if (typeof p !== "number" || !Number.isFinite(p) || p <= 0 || p >= 100 || Math.round(p * 100) !== Number((p * 100).toFixed(6))) {
      throw bad("termsJson.depositPercent", "termsJson.depositPercent must be more than 0 and less than 100, with at most 2 decimals.", "invalid_terms");
    }
    out.depositPercent = p;
  }
  return out;
};

module.exports = { validateTerms, TERM_TYPES, BASES };
