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

/**
 * The New York business date of a DATETIME the app stored as wall-clock time at its connection offset
 * (Sequelize options.timezone, a fixed "-04:00" in this app). In winter New York is at -05:00, so a row written at
 * 11:30 PM on Dec 4 is stored as Dec 5 00:30; its business date is still Dec 4.
 */
const nyDateOfStored = (wall, offset = "+00:00") => {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(String(wall || ""));
  if (!m) return null;
  const off = /^[+-]\d{2}:\d{2}$/.test(String(offset)) ? offset : "+00:00";
  return todayNY(new Date(`${m[1]}T${m[2]}${off}`));
};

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

module.exports = { isDate, todayNY, nyDateOfStored, addDays, daysBetween, businessDate };
