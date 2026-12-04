"use strict";

// Money is integer cents in JavaScript and DECIMAL(13,2) in the database (ADR 002). Every conversion goes
// through here. Parsing works on the text, so floating-point error can't creep in.

const DEC = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

const assertCents = (value, label = "amount") => {
  if (!Number.isSafeInteger(value)) {
    throw Object.assign(new Error(`${label} must be a whole number of cents`), { status: 400, code: "bad_amount" });
  }
  return value;
};

/** "123.45" | "123.4" | "123" | 123.45 (from the database driver) → 12345. Refuses more than 2 decimals. */
const toCents = (value, label = "amount") => {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw Object.assign(new Error(`${label} is not a number`), { status: 400, code: "bad_amount" });
    const cents = Math.round(value * 100);
    if (Math.abs(cents / 100 - value) > 1e-9) {
      throw Object.assign(new Error(`${label} has more than 2 decimals`), { status: 400, code: "bad_amount" });
    }
    return cents;
  }
  const m = DEC.exec(String(value).trim());
  if (!m) throw Object.assign(new Error(`${label} must be an amount like 1234.56`), { status: 400, code: "bad_amount" });
  const cents = Number(m[2]) * 100 + Number((m[3] || "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw Object.assign(new Error(`${label} is too large`), { status: 400, code: "bad_amount" });
  return m[1] && cents !== 0 ? -cents : cents;
};

/** 12345 → "123.45" for a DECIMAL column. */
const toDecimal = (cents) => {
  assertCents(cents);
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};

const sumCents = (values) => values.reduce((s, v) => s + assertCents(v), 0);

/** Splits `total` in proportion to `weights` (largest remainder); the parts always add up to the total. */
const splitCents = (total, weights) => {
  assertCents(total);
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!weights.length || sum <= 0 || weights.some((w) => w < 0)) throw new Error("weights must be non-negative and not all zero");
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const exact = weights.map((w) => (abs * w) / sum);
  const parts = exact.map(Math.floor);
  let left = abs - parts.reduce((s, p) => s + p, 0);
  const order = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k += 1, left -= 1) parts[order[k % order.length].i] += 1;
  return parts.map((p) => p * sign);
};

module.exports = { toCents, toDecimal, sumCents, splitCents, assertCents };
