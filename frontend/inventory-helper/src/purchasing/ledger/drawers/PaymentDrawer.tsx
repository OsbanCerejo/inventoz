// Record a payment sent to a vendor, applied to one or more of its open invoices. What isn't applied stays with
// the vendor as an advance. There is no "mark paid": paying an invoice is a payment applied to it.
import { useState } from "react";
import { Alert, Box, Button, Divider } from "@mui/material";
import { SideDrawer, formatCents } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { METHODS } from "../format";
import { useWrite } from "../useWrite";
import { checkAllocations, useOpenInvoices, type AllocationInputs } from "../allocations";
import { AllocationEditor } from "../AllocationEditor";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import { VendorPicker, type VendorOption } from "../VendorPicker";
import type { Transaction } from "../types";

export interface PaymentPreset {
  vendor: VendorOption;
  invoice?: { invoiceId: number; invoiceNumber: string; payableNowCents: number };
}

export function PaymentDrawer({ open, preset, onClose, onSaved }: { open: boolean; preset?: PaymentPreset | null; onClose: () => void; onSaved: (t: Transaction) => void }) {
  const form = useWrite(open, "payments.record");
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState("ach");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [inputs, setInputs] = useState<AllocationInputs>({});
  const [initial, setInitial] = useState({ amount: "", inputs: {} as AllocationInputs });
  useOpenReset(open, () => {
    const startAmount = preset?.invoice ? centsToInput(preset.invoice.payableNowCents) : "";
    const startInputs = preset?.invoice ? { [preset.invoice.invoiceId]: startAmount } : {};
    setVendor(preset?.vendor ?? null);
    setAmount(startAmount);
    setDate(todayIso());
    setMethod("ach");
    setReference("");
    setNote("");
    setInputs(startInputs);
    setInitial({ amount: startAmount, inputs: startInputs });
  });
  const openInv = useOpenInvoices(open ? vendor?.id ?? null : null);
  const invoices = openInv.data ?? [];
  const cents = centsOf(amount);
  const check = checkAllocations(inputs, invoices, typeof cents === "number" ? cents : null);
  const dirty =
    (vendor?.id ?? null) !== (preset?.vendor.id ?? null) ||
    amount !== initial.amount ||
    reference !== "" ||
    note !== "" ||
    method !== "ach" ||
    JSON.stringify(inputs) !== JSON.stringify(initial.inputs);

  const problem = !vendor
    ? "Choose the vendor."
    : typeof cents !== "number" || cents <= 0
      ? "Enter the amount paid."
      : check.problem;

  const save = async () => {
    if (!vendor || typeof cents !== "number") return;
    let saved: Transaction | null = null;
    const ok = await form.run(async (key) => {
      const res = await ledgerApi.recordPayment(key, {
        vendorId: vendor.id,
        amountCents: cents,
        date,
        method,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(check.allocations.length ? { allocations: check.allocations } : {}),
      });
      saved = res.transaction;
    });
    if (ok && saved) {
      onSaved(saved);
      onClose();
    }
  };

  return (
    <SideDrawer
      open={open}
      title={preset?.invoice ? `Pay invoice ${preset.invoice.invoiceNumber}` : "Record payment"}
      subtitle="Money we sent to the vendor."
      dirty={dirty && !form.busy && !form.locked}
      onClose={onClose}
      width={640}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || Boolean(problem)} onClick={save}>
          {form.busy ? "Saving…" : typeof cents === "number" && cents > 0 ? `Record ${formatCents(cents)}` : "Record payment"}
        </Button>
      }
    >
      <NotMovedBanner writeType="payments.record" />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType="payments.record" />}
      <ReadOnlyWhen locked={form.locked}>
        <FormGrid>
          <Box className="span">
            <VendorPicker
              value={vendor}
              onChange={(v) => {
                setVendor(v);
                setInputs({});
              }}
              required
              disabled={Boolean(preset)}
            />
          </Box>
          <MoneyInput label="Amount paid" required value={amount} onChange={setAmount} />
          <DateInput label="Paid on" required value={date} onChange={setDate} />
          <SelectField label="Method" value={method} onChange={setMethod} options={METHODS} />
          <TextInput label="Reference" value={reference} onChange={setReference} helperText="Check number, or the wire, ACH or bank transfer reference." />
          <Box className="span">
            <TextInput label="Note" value={note} onChange={setNote} multiline minRows={2} />
          </Box>
        </FormGrid>
        <Divider sx={{ my: 2 }} />
        {vendor ? (
          <AllocationEditor
            invoices={invoices}
            loading={openInv.loading}
            error={openInv.error}
            reload={openInv.reload}
            inputs={inputs}
            onChange={setInputs}
            amountCents={typeof cents === "number" ? cents : null}
            leftoverLabel="Kept as an advance"
          />
        ) : (
          <Alert severity="info">Choose the vendor to see its open invoices.</Alert>
        )}
      </ReadOnlyWhen>
    </SideDrawer>
  );
}
