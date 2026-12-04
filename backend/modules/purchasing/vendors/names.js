"use strict";

// Vendor names and codes.
// normalizeVendorName is a copy of routes/InvoiceTracker.js (the module may not require legacy routes):
// trim, collapse whitespace, lower case. A vendor created here is therefore found by the Invoice Tracker when an
// invoice is typed with the same name. test/purchasing/vendors/compat.test.js pins the two copies together.

const sanitizeString = (value) => (typeof value === "string" ? value.trim() : "");

/** Exactly the Invoice Tracker's rule. */
const normalizeVendorName = (value) => sanitizeString(value).replace(/\s+/g, " ").toLowerCase();

/** The display name the Invoice Tracker stores: trimmed, whitespace collapsed, case kept. */
const displayVendorName = (value) => sanitizeString(value).replace(/\s+/g, " ");

const LEGAL_SUFFIXES = new Set([
  "inc",
  "incorporated",
  "llc",
  "lc",
  "ltd",
  "limited",
  "co",
  "corp",
  "corporation",
  "company",
  "plc",
  "gmbh",
  "sa",
  "srl",
  "lp",
  "llp",
  "pllc",
]);

const fold = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();

/**
 * Keys for the "similar name" check: letters and digits only (accents folded), and the same with trailing legal
 * suffixes ("Inc", "LLC", "Co.") removed. Two names are similar when any key matches.
 */
const similarityKeys = (name) => {
  const folded = fold(name);
  const compact = folded.replace(/[^\p{L}\p{N}]/gu, "");
  const words = folded.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  const stripped = words.join("");
  const keys = new Set();
  if (compact) keys.add(compact);
  if (stripped && stripped.length >= 3) keys.add(stripped);
  return [...keys];
};

/** Derived code for a vendor without a custom one: "V" + id padded to 5 digits (V00042, V123456). */
const derivedCode = (vendorId) => `V${String(vendorId).padStart(5, "0")}`;

/** The code shown everywhere: the stored code, or the derived one. */
const vendorCodeFor = (row) => (row.vendorCode !== null && row.vendorCode !== undefined && row.vendorCode !== "" ? row.vendorCode : derivedCode(row.id));

/** SQL expression for the code shown, for search and sort. `alias` is the vendors table alias. */
const codeSql = (alias = "v") => `COALESCE(${alias}.vendorCode, CONCAT('V', IF(${alias}.id > 99999, ${alias}.id, LPAD(${alias}.id, 5, '0'))))`;

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const DERIVED_PATTERN = /^V\d+$/;

/**
 * Validates a custom code: 2–32 characters, capitals, digits, - and _. A code shaped like a derived code
 * ("V" + digits) is allowed only when it is this vendor's own derived code, so it can never collide with
 * another vendor's code. Returns the upper-cased code, or null to clear it.
 */
const checkCustomCode = (value, { vendorId = null } = {}) => {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const code = String(value).trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) {
    throw Object.assign(new Error("A vendor code has 2 to 32 letters, digits, - or _."), { status: 400, code: "invalid_vendor_code", field: "vendorCode" });
  }
  if (DERIVED_PATTERN.test(code) && (!vendorId || Number(code.slice(1)) !== Number(vendorId))) {
    throw Object.assign(new Error("Codes like V00042 are reserved: they are the automatic codes of other vendors."), {
      status: 400,
      code: "reserved_vendor_code",
      field: "vendorCode",
    });
  }
  return code;
};

module.exports = {
  normalizeVendorName,
  displayVendorName,
  similarityKeys,
  derivedCode,
  vendorCodeFor,
  codeSql,
  checkCustomCode,
};
