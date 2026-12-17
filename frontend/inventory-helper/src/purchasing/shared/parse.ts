// Parsing what people type into Purchasing forms. No floating-point money: amounts become whole cents from the text.
import { toCents } from "../ui/money.ts";

/** A money field's value: null when empty, undefined when it isn't a valid amount. */
export const centsOf = (text: string, { allowNegative = false } = {}): number | null | undefined => {
  if (text.trim() === "") return null;
  const c = toCents(text);
  if (c === null || (!allowNegative && c < 0)) return undefined;
  return c;
};

/** A whole-number field: null when empty, undefined when not a whole number in range. */
export const intOf = (text: string, { min = 0, max = 1e9 } = {}): number | null | undefined => {
  const t = text.trim();
  if (t === "") return null;
  if (!/^-?\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n < min || n > max ? undefined : n;
};

/** Trimmed text, or null when empty. */
export const textOrNull = (text: string): string | null => {
  const t = text.trim();
  return t === "" ? null : t;
};

/** Cents → the text a money field starts with ("1234.50"), or "" for null. */
export const centsToInput = (cents: number | null | undefined): string =>
  cents === null || cents === undefined ? "" : `${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
