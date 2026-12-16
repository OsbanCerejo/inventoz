// Money on Purchasing screens is integer cents (ADR 002). The server sends cents; screens format them and
// never add up floating-point amounts. These helpers have no imports so they can be tested directly.

export type Cents = number;

const assertCents = (value: number): void => {
  if (!Number.isSafeInteger(value)) throw new Error(`Not a whole number of cents: ${value}`);
};

/**
 * Parses what a person typed ("1,234.5", "$12", "-3.25") into cents. Returns null for anything that isn't a
 * plain amount with at most two decimals. Works on the text, so 0.1 + 0.2 problems can't occur.
 */
export const toCents = (input: string): Cents | null => {
  const text = String(input ?? "").trim().replace(/[$,\s]/g, "");
  const m = /^(-)?(\d+)(?:\.(\d{0,2}))?$/.exec(text);
  if (!m) return null;
  const whole = Number(m[2]);
  const frac = Number((m[3] ?? "").padEnd(2, "0"));
  const cents = whole * 100 + frac;
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] && cents !== 0 ? -cents : cents;
};

/** $1,234.50; negatives with a true minus sign (−$5.00). */
export const formatCents = (cents: Cents, { showPlus = false }: { showPlus?: boolean } = {}): string => {
  assertCents(cents);
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const rest = String(abs % 100).padStart(2, "0");
  const sign = cents < 0 ? "−" : showPlus && cents > 0 ? "+" : "";
  return `${sign}$${dollars}.${rest}`;
};

/** A short amount for narrow spaces: $950, $63.2K, $1.2M. The exact amount must be shown or reachable beside it. */
export const compactCents = (cents: Cents): string => {
  assertCents(cents);
  const dollars = Math.abs(cents) / 100;
  const short = (n: number) => String(Math.round(n * 10) / 10);
  const text = dollars < 999.5 ? String(Math.round(dollars)) : dollars < 999950 ? `${short(dollars / 1000)}K` : `${short(dollars / 1000000)}M`;
  return `${cents < 0 ? "−" : ""}$${text}`;
};

export const sumCents = (values: readonly Cents[]): Cents =>
  values.reduce((total, v) => {
    assertCents(v);
    return total + v;
  }, 0);

/**
 * Splits `total` cents in proportion to `weights` using the largest-remainder method, so the parts always
 * add up to the total exactly. Ties go to the earlier part.
 */
export const splitCents = (total: Cents, weights: readonly number[]): Cents[] => {
  assertCents(total);
  const sum = weights.reduce((s, w) => s + w, 0);
  if (!weights.length || sum <= 0 || weights.some((w) => w < 0)) throw new Error("Weights must be non-negative and not all zero");
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const exact = weights.map((w) => (abs * w) / sum);
  const parts = exact.map(Math.floor);
  let left = abs - parts.reduce((s, p) => s + p, 0);
  const order = exact.map((e, i) => ({ i, r: e - Math.floor(e) })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (let k = 0; left > 0; k += 1, left -= 1) parts[order[k % order.length].i] += 1;
  return parts.map((p) => p * sign);
};
