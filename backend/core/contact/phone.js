"use strict";

// Phone numbers in E.164 ("+13055550100"). No external library: North American numbers are checked against the
// numbering plan (area code and exchange can't start with 0 or 1); other countries are checked for a plausible
// length only. A number without "+" or an international prefix is read as a number in `defaultCountry` (US).
// Extensions go in their own field; letters are refused.

// Calling codes for the countries a national number may be typed in. International numbers ("+..." or "00...")
// work for every country.
const CALLING_CODES = Object.freeze({
  US: "1",
  CA: "1",
  PR: "1",
  DO: "1",
  MX: "52",
  GB: "44",
  IE: "353",
  FR: "33",
  DE: "49",
  ES: "34",
  IT: "39",
  NL: "31",
  BE: "32",
  CH: "41",
  AE: "971",
  IL: "972",
  TR: "90",
  IN: "91",
  CN: "86",
  HK: "852",
  JP: "81",
  KR: "82",
  SG: "65",
  AU: "61",
  BR: "55",
  CO: "57",
});

const invalid = (field, message) =>
  Object.assign(new Error(message || `${field} is not a valid phone number.`), { status: 400, code: "invalid_phone", field });

const ALLOWED = /^[+0-9 ().\-/]+$/;

const nanpValid = (ten) => /^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(ten);

/**
 * normalizePhone("(305) 555-0100") → "+13055550100". Empty input → null.
 * Throws a 400 `invalid_phone` error for anything that isn't a valid number.
 */
const normalizePhone = (input, { defaultCountry = "US", field = "phone" } = {}) => {
  if (input === null || input === undefined) return null;
  const text = String(input).trim();
  if (!text) return null;
  if (text.length > 40) throw invalid(field);
  if (!ALLOWED.test(text)) {
    throw invalid(field, `${field} may contain only digits, spaces, +, -, (, ) and dots. Put an extension in its own field.`);
  }
  if (text.indexOf("+") > 0 || (text.match(/\+/g) || []).length > 1) throw invalid(field);

  const digits = text.replace(/[^0-9]/g, "");
  const country = String(defaultCountry || "US").toUpperCase();
  const cc = CALLING_CODES[country];
  if (!cc) throw invalid(field, `Unknown default country ${country} for phone numbers.`);

  let international = null;
  if (text.startsWith("+")) international = digits;
  else if (digits.startsWith("00")) international = digits.slice(2);
  else if (cc === "1" && digits.startsWith("011")) international = digits.slice(3);

  let e164;
  if (international !== null) {
    if (international.startsWith("1")) {
      if (international.length !== 11 || !nanpValid(international.slice(1))) throw invalid(field);
    } else if (international.length < 8 || international.length > 15 || international.startsWith("0")) {
      throw invalid(field);
    }
    e164 = `+${international}`;
  } else if (cc === "1") {
    const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
    if (national.length !== 10 || !nanpValid(national)) throw invalid(field);
    e164 = `+1${national}`;
  } else {
    const national = digits.startsWith("0") ? digits.slice(1) : digits;
    if (national.length < 5 || cc.length + national.length > 15 || national.startsWith("0")) throw invalid(field);
    e164 = `+${cc}${national}`;
  }
  if (!/^\+[1-9][0-9]{6,14}$/.test(e164)) throw invalid(field);
  return e164;
};

/** True when `value` is already a valid E.164 string. */
const isE164 = (value) => typeof value === "string" && /^\+[1-9][0-9]{6,14}$/.test(value);

module.exports = { normalizePhone, isE164, CALLING_CODES };
