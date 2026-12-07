// "Mark paid" (FB-012): one payment, dated today, for everything open on the invoice. For another amount or date,
// "Pay this invoice" opens the full payment form.
import { useState } from "react";
import { formatCents } from "../../ui";
import { FormGrid, SelectField, TextInput } from "../../shared/fields";
import { formatDate, todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { METHODS } from "../format";
import { LedgerActionDrawer } from "./LedgerActionDrawer";

export function MarkPaidDrawer({
  open,
  invoice,
  onClose,
  onSaved,
}: {
  open: boolean;
  invoice: { invoiceId: number; invoiceNumber: string; openCents: number };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [method, setMethod] = useState("");
  const [reference, setReference] = useState("");
  useOpenReset(open, () => {
    setMethod("");
    setReference("");
  });
  return (
    <LedgerActionDrawer
      open={open}
      title="Mark paid"
      subtitle={`Invoice ${invoice.invoiceNumber}`}
      description={`Records one payment of ${formatCents(invoice.openCents)}, dated today (${formatDate(todayIso())}), for everything open on this invoice. For another amount or date, use "Pay this invoice".`}
      confirmLabel={`Mark paid: ${formatCents(invoice.openCents)}`}
      writeType="payments.record"
      dirty={method !== "" || reference.trim() !== ""}
      onClose={onClose}
      onConfirm={async (_, key) => {
        await ledgerApi.markPaid(invoice.invoiceId, key, { ...(method ? { method } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}) });
        onSaved();
      }}
    >
      <FormGrid>
        <SelectField label="Method" value={method} onChange={setMethod} options={METHODS} emptyLabel="Not given" />
        <TextInput label="Reference" value={reference} onChange={setReference} helperText="Check or wire number, if any." />
      </FormGrid>
    </LedgerActionDrawer>
  );
}
