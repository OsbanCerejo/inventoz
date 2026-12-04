"use strict";

// Input checks shared by the vendor services. Every failure is a 400 with a code and the field name; no
// message ever echoes a sensitive value.

const { httpError } = require("../shared/db");
const { toCents } = require("../shared/money");

const bad = (field, message, code = "invalid_field") => {
  const error = httpError(400, message, code);
  error.field = field;
  return error;
};

const has = (body, key) => Object.prototype.hasOwnProperty.call(body || {}, key);

/** Trimmed text or null. Refuses non-strings and text longer than `max`. */
const text = (value, field, { max = 255, required = false, collapse = false } = {}) => {
  if (value === null || value === undefined) {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  if (typeof value !== "string" && typeof value !== "number") throw bad(field, `${field} must be text.`);
  let out = String(value).trim();
  if (collapse) out = out.replace(/\s+/g, " ");
  if (!out) {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  if (out.length > max) throw bad(field, `${field} is too long (${max} characters at most).`, "too_long");
  return out;
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** "YYYY-MM-DD" that is a real calendar date, or null. */
const date = (value, field, { required = false } = {}) => {
  if (value === null || value === undefined || value === "") {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  const m = ISO_DATE.exec(String(value).trim());
  if (!m) throw bad(field, `${field} must be a date like 2026-12-31.`, "invalid_date");
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw bad(field, `${field} is not a real date.`, "invalid_date");
  }
  if (Number(m[1]) < 1900 || Number(m[1]) > 2200) throw bad(field, `${field} is out of range.`, "invalid_date");
  return `${m[1]}-${m[2]}-${m[3]}`;
};

/** Adds `days` to a "YYYY-MM-DD" date. */
const addDays = (iso, days) => {
  const [y, mo, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, mo - 1, d + days)).toISOString().slice(0, 10);
};

/** Whole number in [min, max], or null. */
const integer = (value, field, { min = 0, max = 1e9, required = false } = {}) => {
  if (value === null || value === undefined || value === "") {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n)) throw bad(field, `${field} must be a whole number.`);
  if (n < min || n > max) throw bad(field, `${field} must be between ${min} and ${max}.`);
  return n;
};

/** API money is integer cents (`...Cents`). Refuses fractions and negative amounts unless allowed. */
const cents = (value, field, { required = false, allowNegative = false, max = 99999999999 } = {}) => {
  if (value === null || value === undefined || value === "") {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw bad(field, `${field} must be a whole number of cents.`, "bad_amount");
  if (!allowNegative && value < 0) throw bad(field, `${field} can't be negative.`, "bad_amount");
  if (Math.abs(value) > max) throw bad(field, `${field} is too large.`, "bad_amount");
  return value;
};

/** DECIMAL string from the database → integer cents. */
const centsFromDb = (value) => (value === null || value === undefined ? null : toCents(value));

const oneOf = (value, field, allowed, { required = false } = {}) => {
  if (value === null || value === undefined || value === "") {
    if (required) throw bad(field, `${field} is required.`, "required");
    return null;
  }
  if (!allowed.includes(value)) throw bad(field, `${field} must be one of: ${allowed.join(", ")}.`);
  return value;
};

const bool = (value, field, { defaultValue = false } = {}) => {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === "boolean") return value;
  if (value === 1 || value === 0) return Boolean(value);
  throw bad(field, `${field} must be true or false.`);
};

const id = (value, field = "id") => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(404, `${field} not found.`, "not_found");
  return n;
};

/** Reason for an audited action: 5 to 500 characters. */
const reason = (value, { field = "reason", min = 5 } = {}) => {
  const out = text(value, field, { max: 500 });
  if (!out || out.length < min) throw bad(field, `A reason of at least ${min} characters is required.`, "reason_required");
  return out;
};

/** "2026-12-04T10:00:00.000Z" (or anything Date parses) → Date, for optimistic concurrency. */
const timestamp = (value, field) => {
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw bad(field, `${field} is not a valid time.`);
  return d;
};

const escapeLike = (value) => String(value).replace(/[\\%_]/g, (c) => `\\${c}`);

module.exports = { bad, has, text, date, addDays, integer, cents, centsFromDb, oneOf, bool, id, reason, timestamp, escapeLike, ISO_DATE };
