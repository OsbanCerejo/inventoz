// "Pay shipping" (Dec 16): a payment for the shipping on the vendor's own bill. It always stays on this invoice.
import { useState } from "react";
import { Box } from "@mui/material";
import { formatCents } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { METHODS } from "../format";
import { LedgerActionDrawer } from "../drawers/LedgerActionDrawer";

export function PayShippingDrawer({
  open,
  invoice,
  openCents,
  onClose,
  onSaved,
}: {
  open: boolean;
  invoice: { invoiceId: number; invoiceNumber: string };
  /** What is open of the shipping. */
  openCents: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState("ach");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  useOpenReset(open, () => {
    setAmount(centsToInput(openCents));
    setDate(todayIso());
    setMethod("ach");
    setReference("");
    setNote("");
  });
  const cents = centsOf(amount);
  const tooMuch = typeof cents === "number" && cents > openCents;
  const ready = typeof cents === "number" && cents > 0 && !tooMuch && date !== "";
  return (
    <LedgerActionDrawer
      open={open}
      title="Pay shipping"
      subtitle={`Invoice ${invoice.invoiceNumber}`}
      confirmLabel={ready ? `Record ${formatCents(cents)}` : "Record payment"}
      writeType="payments.record"
      dirty={amount !== centsToInput(openCents) || reference !== "" || note !== "" || method !== "ach"}
      canConfirm={ready}
      onClose={onClose}
      onConfirm={async (_, key) => {
        await ledgerApi.payShipping(invoice.invoiceId, key, {
          amountCents: cents ?? 0,
          date,
          method,
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        });
        onSaved();
      }}
    >
      <FormGrid>
        <MoneyInput label={tooMuch ? `Amount paid (at most ${formatCents(openCents)})` : "Amount paid"} required error={tooMuch} value={amount} onChange={setAmount} />
        <DateInput label="Paid on" required value={date} onChange={setDate} inputProps={{ max: todayIso() }} />
        <SelectField label="Method" value={method} onChange={setMethod} options={METHODS} />
        <TextInput label="Reference (optional)" value={reference} onChange={setReference} inputProps={{ maxLength: 120 }} />
        <Box className="span">
          <TextInput label="Note (optional)" value={note} onChange={setNote} inputProps={{ maxLength: 500 }} />
        </Box>
      </FormGrid>
    </LedgerActionDrawer>
  );
}
