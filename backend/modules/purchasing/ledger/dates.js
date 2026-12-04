"use strict";

// Business dates are DATE values in America/New_York (addendum §4, "Precision and rounding"). Everything here
// works on 'YYYY-MM-DD' strings with UTC arithmetic, so no time zone or daylight-saving shift can move a date.

const { httpError } = require("../shared/db");

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

const isDate = (value) => {
  const m = ISO.exec(String(value || ""));
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

/** Today's business date in New York. `now` is injectable for tests. */
const todayNY = (now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Whole days from a to b (b - a). */
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 864e5);

/** Validates an optional business date; returns the default when it is missing. */
const businessDate = (value, label = "date", fallback = todayNY()) => {
  if (value === undefined || value === null || value === "") return fallback;
  if (!isDate(value)) throw httpError(400, `${label} must be a date like 2026-12-04.`, "bad_date");
  return String(value);
};

module.exports = { isDate, todayNY, addDays, daysBetween, businessDate };
