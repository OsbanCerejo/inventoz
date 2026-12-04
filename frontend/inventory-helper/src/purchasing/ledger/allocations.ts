// Splitting an amount over open invoices. Works in whole cents; the server spreads each invoice's share over its
// schedule lines (earliest due first, amounts on hold last) and checks everything again.
import { useCallback } from "react";
import { centsOf, centsToInput } from "../shared/parse";
import { useLoad } from "../shared/useLoad";
import { ledgerApi } from "./ledgerApi";
import type { Allocation, InvoiceListItem } from "./types";

/** The vendor's invoices with something open, earliest due first (nothing is loaded until a vendor is chosen). */
export function useOpenInvoices(vendorId: number | null) {
  const loader = useCallback(
    async () =>
      (await ledgerApi.invoices({ vendorId: vendorId ?? undefined, sort: "dueDate", direction: "asc", pageSize: 200 })).items.filter((i) => (i.openCents ?? 0) > 0),
    [vendorId]
  );
  return useLoad(vendorId ? loader : null);
}

export type AllocationInputs = Record<number, string>;

/** Fills the oldest-due invoices first with what is payable now (not on hold), up to `amountCents`. */
export const fillOldestFirst = (amountCents: number, invoices: InvoiceListItem[]): AllocationInputs => {
  let left = amountCents;
  const out: AllocationInputs = {};
  [...invoices]
    .sort((a, b) => (a.nextDueDate ?? "9999-12-31").localeCompare(b.nextDueDate ?? "9999-12-31") || a.invoiceId - b.invoiceId)
    .forEach((inv) => {
      const room = Math.max(0, inv.payableNowCents ?? 0);
      const take = Math.min(left, room);
      if (take > 0) {
        out[inv.invoiceId] = centsToInput(take);
        left -= take;
      }
    });
  return out;
};

export interface AllocationCheck {
  allocations: Allocation[];
  appliedCents: number;
  /** Invoice ids whose entry isn't a valid amount or is more than is open. */
  bad: number[];
  /** A message for the whole set, or null when it can be sent. */
  problem: string | null;
}

export const checkAllocations = (inputs: AllocationInputs, invoices: InvoiceListItem[], amountCents: number | null): AllocationCheck => {
  const allocations: Allocation[] = [];
  const bad: number[] = [];
  invoices.forEach((inv) => {
    const text = inputs[inv.invoiceId] ?? "";
    const c = centsOf(text);
    if (c === null || c === 0) return;
    if (c === undefined || c > (inv.openCents ?? 0)) {
      bad.push(inv.invoiceId);
      return;
    }
    allocations.push({ invoiceId: inv.invoiceId, amountCents: c });
  });
  // An amount typed for an invoice that isn't (or isn't yet) in the open list must not be dropped silently.
  const unknown = Object.entries(inputs).filter(([id, text]) => text.trim() !== "" && !invoices.some((inv) => inv.invoiceId === Number(id)));
  const appliedCents = allocations.reduce((s, a) => s + a.amountCents, 0);
  let problem: string | null = null;
  if (unknown.length) problem = invoices.length ? "An invoice to apply to has nothing open any more." : "Loading the open invoices…";
  else if (bad.length) problem = "An amount to apply is not valid or is more than is open on that invoice.";
  else if (amountCents !== null && appliedCents > amountCents) problem = "The amounts applied add up to more than the amount entered.";
  return { allocations, appliedCents, bad, problem };
};
