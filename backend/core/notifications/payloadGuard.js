"use strict";

// Notification payloads are stored, rendered and sent to people outside Inventoz, so they must never carry
// bank details, passwords or tokens (owner requirement §12). checkPayload refuses, rather than masks, any
// payload with a key or a value that looks like one; the caller should pass a reference (an id, the last 4
// digits) instead. The error names the offending paths, never the values.
//
// Keys: refused when the key (letters and digits only, lower case) contains bank, account, acct, routing,
//   iban, swift, sortcode, password, passwd, passcode, secret, token, apikey, privatekey, ssn, taxid,
//   cardnumber or cvv. "accountManager" is refused too: deliberate, a false refusal is loud and cheap.
// Values (strings and numbers, at any depth):
//   - an IBAN (two capital letters, two digits, then 11 to 30 capitals or digits, compact or in groups of 4);
//   - "account / routing / iban / swift / aba" followed within a few characters by 4+ digits;
//   - "password / token / secret / api key" followed by ":" or "=" and a value;
//   - a JWT or a "Bearer …" token;
//   - a run of 9 or more digits (account and routing numbers), except under reference keys where long
//     numbers are normal (tracking, invoice, order, PO, shipment, SKU, UPC/EAN/GTIN, phone) and except a
//     whole-value E.164 phone number.

const SENSITIVE_KEY_PARTS = [
  "bank",
  "account",
  "acct",
  "routing",
  "iban",
  "swift",
  "sortcode",
  "password",
  "passwd",
  "passcode",
  "secret",
  "token",
  "apikey",
  "privatekey",
  "ssn",
  "taxid",
  "cardnumber",
  "cvv",
];
const REFERENCE_KEY = /(tracking|invoice|order|po|shipment|sku|upc|ean|gtin|phone|mobile|whatsapp|reference|ref)(number|numbers|no|num|id|ids|code|codes)?s?$/;

const IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const IBAN_GROUPED = /\b[A-Z]{2}\d{2}(?: [A-Z0-9]{4}){3,7}(?: [A-Z0-9]{1,3})?\b/;
const LABELLED_NUMBER = /\b(account|acct|routing|aba|iban|swift)\b[^0-9\n]{0,15}\d{4,}/i;
const SECRET_ASSIGNMENT = /\b(password|passwd|pwd|token|secret|api[ _-]?key)\b\s*[:=]\s*\S+/i;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+/-]{10,}/i;
const LONG_DIGITS = /\d{9,}/;
const E164 = /^\+[1-9]\d{7,14}$/;

const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_DEPTH = 8;

const normalizeKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
const isSensitiveKey = (key) => {
  const k = normalizeKey(key);
  return SENSITIVE_KEY_PARTS.some((part) => k.includes(part));
};
const isReferenceKey = (key) => (key === null ? false : REFERENCE_KEY.test(normalizeKey(key)));

/** Why `value` (under `key`) looks sensitive, or null. */
const valueProblem = (value, key) => {
  const text = String(value);
  if (IBAN.test(text) || IBAN_GROUPED.test(text)) return "looks like an IBAN";
  if (LABELLED_NUMBER.test(text)) return "looks like an account or routing number";
  if (SECRET_ASSIGNMENT.test(text)) return "looks like a password or token";
  if (JWT.test(text) || BEARER.test(text)) return "looks like a token";
  if (LONG_DIGITS.test(text) && !isReferenceKey(key) && !E164.test(text.trim())) return "looks like an account or routing number";
  return null;
};

/**
 * Returns the list of problems ([{ path, reason }]); empty when the payload may be stored and sent.
 */
const findPayloadProblems = (payload) => {
  const problems = [];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return [{ path: "$", reason: "the payload must be an object" }];
  }
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(payload));
  } catch (error) {
    return [{ path: "$", reason: "the payload must be plain JSON" }];
  }
  if (size > MAX_PAYLOAD_BYTES) problems.push({ path: "$", reason: `the payload is larger than ${MAX_PAYLOAD_BYTES} bytes` });

  const walk = (value, path, key, depth) => {
    if (depth > MAX_DEPTH) {
      problems.push({ path, reason: "nested too deeply" });
      return;
    }
    if (value === null || value === undefined || typeof value === "boolean") return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`, key, depth + 1));
      return;
    }
    if (typeof value === "object") {
      Object.keys(value).forEach((k) => {
        const childPath = `${path}.${k}`;
        if (isSensitiveKey(k)) {
          problems.push({ path: childPath, reason: "bank, account, password and token fields are not allowed" });
          return;
        }
        walk(value[k], childPath, k, depth + 1);
      });
      return;
    }
    const reason = valueProblem(value, key);
    if (reason) problems.push({ path, reason });
  };
  walk(payload, "$", null, 0);
  return problems;
};

/** Throws a 400 `sensitive_payload` error listing the paths (never the values). */
const checkPayload = (payload) => {
  const problems = findPayloadProblems(payload);
  if (problems.length) {
    const list = problems.map((p) => `${p.path} (${p.reason})`).join("; ");
    throw Object.assign(new Error(`Notification payload refused: ${list}`), {
      status: 400,
      code: "sensitive_payload",
      details: problems,
    });
  }
};

module.exports = { checkPayload, findPayloadProblems, isSensitiveKey };
