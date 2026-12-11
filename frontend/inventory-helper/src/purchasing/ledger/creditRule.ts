// The rule "the credit limit decides what is due" on the payment, credit and "apply to invoices" forms (Release 5.5
// Part B): whether it covers the vendor, the "this invoice only" choice (CB-7) and which typed amounts are sent. The
// screen part is CreditRuleRouting.tsx.
import { useCallback, useEffect, useState } from "react";
import { useLoad } from "../shared/useLoad";
import { ledgerApi, type PinChoice, type WhereMoneyGoes } from "./ledgerApi";
import type { AllocationInputs } from "./allocations";
import type { InvoiceListItem } from "./types";

export const PIN_REASON_MIN = 3;
export const PIN_REASON_MAX = 500;

export interface CreditRule {
  /** The rule covers this vendor. */
  active: boolean;
  /** Money goes oldest first: the rule covers the vendor and "this invoice only" isn't ticked. */
  oldestFirst: boolean;
  limitCents: number | null;
  counted: Set<number>;
  onlyThis: boolean;
  setOnlyThis: (v: boolean) => void;
  reason: string;
  setReason: (v: string) => void;
  /** Why the form can't be sent yet, or null. */
  problem: string | null;
  /** What to add to the request. */
  pin: PinChoice;
  loading: boolean;
}

/** Whether the rule covers the vendor (loaded when the form opens or the vendor changes). */
export function useCreditRule(open: boolean, vendorId: number | null): CreditRule {
  const loader = useCallback(() => ledgerApi.whereMoneyGoes(vendorId as number, 0), [vendorId]);
  const state = useLoad<WhereMoneyGoes>(open && vendorId ? loader : null);
  const [onlyThis, setOnlyThis] = useState(false);
  const [reason, setReason] = useState("");
  useEffect(() => {
    setOnlyThis(false);
    setReason("");
  }, [open, vendorId]);
  const data = state.data && state.data.active ? state.data : null;
  const active = Boolean(data);
  const text = reason.trim();
  const problem =
    active && onlyThis && text.length < PIN_REASON_MIN
      ? "Give the reason the vendor asked for this invoice to be paid."
      : active && onlyThis && text.length > PIN_REASON_MAX
        ? `The reason is too long (${PIN_REASON_MAX} characters at most).`
        : null;
  return {
    active,
    oldestFirst: active && !onlyThis,
    limitCents: data ? data.limitCents : null,
    counted: new Set(data ? data.countedInvoiceIds : []),
    onlyThis,
    setOnlyThis,
    reason,
    setReason,
    problem,
    pin: active && onlyThis ? { thisInvoiceOnly: true, pinReason: text } : {},
    loading: state.loading,
  };
}

/** The invoices the amounts can be typed for: while money goes oldest first, only the ones the rule doesn't cover. */
export const editableInvoices = (rule: CreditRule, invoices: InvoiceListItem[]): InvoiceListItem[] =>
  rule.oldestFirst ? invoices.filter((i) => !rule.counted.has(i.invoiceId)) : invoices;

/** The typed amounts that are sent: while money goes oldest first, only those for invoices the rule doesn't cover. */
export const editableInputs = (rule: CreditRule, inputs: AllocationInputs): AllocationInputs =>
  rule.oldestFirst ? Object.fromEntries(Object.entries(inputs).filter(([id]) => !rule.counted.has(Number(id)))) : inputs;
