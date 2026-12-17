// How one shipping charge is divided over the invoices it is for (Dec 16): evenly in whole dollars, and every part can
// be typed. The parts always add up to the amount; the server checks it too.
import { centsOf } from "../../shared/parse.ts";
import { formatCents } from "../../ui/money.ts";

/** $125 over two invoices is $63 and $62: whole dollars, the first ones get the dollar left over, the first one the cents. */
export const splitEvenly = (totalCents: number, count: number): number[] => {
  if (count <= 0) return [];
  // Less than a dollar each: in cents, so that nobody gets nothing.
  const unit = totalCents >= count * 100 ? 100 : 1;
  const units = Math.floor(totalCents / unit);
  const each = Math.floor(units / count);
  const extra = units % count;
  const cents = totalCents - units * unit;
  return Array.from({ length: count }, (_, i) => (each + (i < extra ? 1 : 0)) * unit + (i === 0 ? cents : 0));
};

export interface Share {
  invoiceId: number;
  /** Null while the amount isn't known, or what is typed isn't an amount. */
  amountCents: number | null;
}

/**
 * Each invoice's part of `totalCents`: what is typed for it, and for the others an even split of the rest.
 * `problem` says what to fix before saving. No invoice at all is fine: it isn't linked.
 */
export const sharesOf = (totalCents: number | null, invoiceIds: number[], typed: Record<number, string>): { shares: Share[]; problem: string | null } => {
  if (!invoiceIds.length) return { shares: [], problem: null };
  if (totalCents === null || totalCents <= 0) return { shares: invoiceIds.map((invoiceId) => ({ invoiceId, amountCents: null })), problem: null };
  const own = new Map(invoiceIds.filter((id) => (typed[id] ?? "").trim() !== "").map((id) => [id, centsOf(typed[id]) ?? null] as const));
  const bad = [...own.values()].some((c) => c === null);
  const typedCents = [...own.values()].reduce<number>((s, c) => s + (c ?? 0), 0);
  const free = invoiceIds.filter((id) => !own.has(id));
  const rest = splitEvenly(Math.max(0, totalCents - typedCents), free.length);
  const shares = invoiceIds.map((invoiceId) => ({ invoiceId, amountCents: own.has(invoiceId) ? own.get(invoiceId) ?? null : rest[free.indexOf(invoiceId)] }));
  if (bad) return { shares, problem: "Enter each part as an amount." };
  const sum = shares.reduce((s, x) => s + (x.amountCents ?? 0), 0);
  if (sum !== totalCents) return { shares, problem: `The parts add up to ${formatCents(sum)}, not ${formatCents(totalCents)}.` };
  if (shares.some((s) => (s.amountCents ?? 0) <= 0)) return { shares, problem: "Every invoice needs a part of the amount." };
  return { shares, problem: null };
};
