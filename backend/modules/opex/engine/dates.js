"use strict";
// Plain calendar dates ("YYYY-MM-DD") and months ("YYYY-MM"). A date is a day: no times and no time zones, so
// daylight-saving changes and server clocks can't move an expense into another month. ISO strings sort correctly
// as text, so dates are compared with < and >.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_RE = /^(\d{4})-(\d{2})$/;
const BUSINESS_TIME_ZONE = "America/New_York"; // "today" everywhere in Inventoz (crons, reminders) is Eastern

const pad = (n) => String(n).padStart(2, "0");
const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const isDate = (s) => {
  const m = DATE_RE.exec(typeof s === "string" ? s : "");
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return y >= 1900 && y <= 2999 && mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo);
};
const isMonth = (s) => {
  const m = MONTH_RE.exec(typeof s === "string" ? s : "");
  return !!m && Number(m[1]) >= 1900 && Number(m[1]) <= 2999 && Number(m[2]) >= 1 && Number(m[2]) <= 12;
};

const toDay = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};
const fromDay = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const addDays = (s, n) => fromDay(toDay(s) + n);
const daysBetween = (a, b) => toDay(b) - toDay(a);

const monthOf = (s) => s.slice(0, 7);
const monthIndex = (mk) => {
  const [y, m] = mk.split("-").map(Number);
  return y * 12 + (m - 1);
};
const fromMonthIndex = (i) => `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
const addMonths = (mk, k) => fromMonthIndex(monthIndex(mk) + k);
/** Whole months from a to b (b - a): ("2026-11", "2027-01") -> 2. */
const monthsBetween = (a, b) => monthIndex(b) - monthIndex(a);
const daysInMonthKey = (mk) => {
  const [y, m] = mk.split("-").map(Number);
  return daysInMonth(y, m);
};
const firstDay = (mk) => `${mk}-01`;
const lastDay = (mk) => `${mk}-${pad(daysInMonthKey(mk))}`;
const dayOfMonth = (s) => Number(s.slice(8, 10));

/**
 * The anchor date moved k months on, keeping its day of the month where that month has it and using the month's
 * last day where it doesn't: Jan 31 -> Feb 28 (Feb 29 in a leap year) -> Mar 31. Always counted from the anchor,
 * so a short month never drags later dates back.
 */
const shiftMonthsClamped = (anchor, k) => {
  const mk = addMonths(monthOf(anchor), k);
  return `${mk}-${pad(Math.min(dayOfMonth(anchor), daysInMonthKey(mk)))}`;
};

/** Every month from a to b inclusive (empty when b < a). */
const monthRange = (a, b) => {
  const out = [];
  for (let i = monthIndex(a); i <= monthIndex(b); i += 1) out.push(fromMonthIndex(i));
  return out;
};

const todayIn = (timeZone = BUSINESS_TIME_ZONE, now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

const maxDate = (a, b) => (a > b ? a : b);
const minDate = (a, b) => (a < b ? a : b);

module.exports = {
  BUSINESS_TIME_ZONE,
  isDate,
  isMonth,
  daysInMonth,
  daysInMonthKey,
  toDay,
  fromDay,
  addDays,
  daysBetween,
  monthOf,
  monthIndex,
  addMonths,
  monthsBetween,
  firstDay,
  lastDay,
  dayOfMonth,
  shiftMonthsClamped,
  monthRange,
  todayIn,
  maxDate,
  minDate,
};
