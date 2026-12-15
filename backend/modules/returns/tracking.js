"use strict";

// Tracking numbers as scanned from a return label. The key is what two scans of the same label have in common, so a
// box can't be received twice: letters and digits only, upper case, and for a long all-digit scan (USPS labels add
// "420" and the ZIP code in front) the last 22 digits, as the Barcode Scan page does.

const MAX_LENGTH = 100;

const clean = (value) => String(value ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_LENGTH);

const keyOf = (value) => {
  const compact = String(value ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (!compact) return null;
  if (/^\d+$/.test(compact) && compact.length > 22) return compact.slice(-22);
  return compact.slice(0, MAX_LENGTH);
};

/** A best guess at the carrier from the key, for the screen only (nothing depends on it). */
const carrierOf = (key) => {
  if (!key) return null;
  if (/^1Z[0-9A-Z]{16}$/.test(key)) return "UPS";
  if (/^96\d{20}$/.test(key) || /^\d{12}$/.test(key) || /^\d{15}$/.test(key)) return "FedEx";
  if (/^9[1-5]\d{18,20}$/.test(key) || /^[A-Z]{2}\d{9}US$/.test(key)) return "USPS";
  if (/^\d{10}$/.test(key) || /^JD\d{16,18}$/.test(key)) return "DHL";
  return null;
};

// Two keys are the same label when they are equal, or when one ends with the other and the shorter one is long enough
// not to match by chance (FedEx labels carry routing digits in front of the 12-digit number staff might type).
const MIN_SUFFIX = 10;
const sameLabelSql = (column) =>
  `(${column} = :trackingKey OR (LENGTH(${column}) >= ${MIN_SUFFIX} AND :trackingKey LIKE CONCAT('%', ${column})) OR (LENGTH(:trackingKey) >= ${MIN_SUFFIX} AND ${column} LIKE CONCAT('%', :trackingKey)))`;

module.exports = { clean, keyOf, carrierOf, sameLabelSql, MAX_LENGTH, MIN_SUFFIX };
