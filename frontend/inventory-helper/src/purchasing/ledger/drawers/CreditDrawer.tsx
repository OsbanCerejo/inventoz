// Record a credit memo from a vendor (rebate, damaged goods, pricing error...), optionally applied to open
// invoices. What isn't applied stays as unused credit with the vendor.
import { useState } from "react";
import { Alert, Box, Button, Divider, Typography } from "@mui/material";
import { SideDrawer, formatCents } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { CREDIT_CATEGORIES } from "../format";
import { useWrite } from "../useWrite";
import { checkAllocations, useOpenInvoices, type AllocationInputs } from "../allocations";
import { AllocationEditor } from "../AllocationEditor";
import { CreditRuleBox } from "../CreditRuleRouting";
import { editableInputs, editableInvoices, useCreditRule } from "../creditRule";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import { VendorPicker, type VendorOption } from "../VendorPicker";
import type { Transaction } from "../types";

export function CreditDrawer({ open, vendorPreset, onClose, onSaved }: { open: boolean; vendorPreset?: VendorOption | null; onClose: () => void; onSaved: (t: Transaction) => void }) {
  const form = useWrite(open, "credits.refunds_holds");
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso());
  const [category, setCategory] = useState("");
  const [memo, setMemo] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [inputs, setInputs] = useState<AllocationInputs>({});
  useOpenReset(open, () => {
    setVendor(vendorPreset ?? null);
    setAmount("");
    setDate(todayIso());
    setCategory("");
    setMemo("");
    setReference("");
    setNote("");
    setInputs({});
  });
  const openInv = useOpenInvoices(open ? vendor?.id ?? null : null);
  // Release 5.5 Part B (CB-3): for a vendor with a credit limit, a credit goes onto the oldest invoices unless "this invoice only".
  const rule = useCreditRule(open, vendor?.id ?? null);
  const invoices = editableInvoices(rule, openInv.data ?? []);
  const cents = centsOf(amount);
  const check = checkAllocations(editableInputs(rule, inputs), invoices, typeof cents === "number" ? cents : null);
  const restCents = typeof cents === "number" ? cents - check.appliedCents : null;
  const dirty = (vendor?.id ?? null) !== (vendorPreset?.id ?? null) || amount !== "" || category !== "" || memo !== "" || reference !== "" || note !== "" || Object.keys(inputs).length > 0;
  const problem = !vendor ? "Choose the vendor." : typeof cents !== "number" || cents <= 0 ? "Enter the credit amount." : !category ? "Choose the category." : check.problem ?? rule.problem;

  const save = async () => {
    if (!vendor || typeof cents !== "number") return;
    let saved: Transaction | null = null;
    const ok = await form.run(async (key) => {
      const res = await ledgerApi.recordCredit(key, {
        vendorId: vendor.id,
        amountCents: cents,
        date,
        categoryCode: category,
        ...(memo.trim() ? { memoNumber: memo.trim() } : {}),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(check.allocations.length ? { allocations: check.allocations } : {}),
        ...rule.pin,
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
      title="Record credit"
      subtitle="A credit memo from the vendor lowers what we owe."
      dirty={dirty && !form.busy && !form.locked}
      onClose={onClose}
      width={640}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || Boolean(problem)} onClick={save}>
          {form.busy ? "Saving…" : typeof cents === "number" && cents > 0 ? `Record ${formatCents(cents)} credit` : "Record credit"}
        </Button>
      }
    >
      <NotMovedBanner writeType="credits.refunds_holds" />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType="credits.refunds_holds" />}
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
              disabled={Boolean(vendorPreset)}
            />
          </Box>
          <MoneyInput label="Credit amount" required value={amount} onChange={setAmount} />
          <DateInput label="Credit date" required value={date} onChange={setDate} />
          <SelectField label="Category" required value={category} onChange={setCategory} emptyLabel="Choose a category" options={CREDIT_CATEGORIES} />
          <TextInput label="Vendor's memo number" value={memo} onChange={setMemo} helperText="Each memo number is recorded once per vendor." />
          <TextInput label="Reference" value={reference} onChange={setReference} />
          <Box />
          <Box className="span">
            <TextInput label="Note" value={note} onChange={setNote} multiline minRows={2} />
          </Box>
        </FormGrid>
        <Divider sx={{ my: 2 }} />
        {vendor && <CreditRuleBox rule={rule} vendorId={vendor.id} restCents={restCents} what="credit" />}
        {vendor && rule.oldestFirst && invoices.length > 0 && (
          <Typography variant="body2" sx={{ mb: 1 }}>
            Invoices entered before Dec 1 aren&apos;t part of the credit limit: what you put on them stays there.
          </Typography>
        )}
        {vendor && rule.oldestFirst && invoices.length === 0 ? null : vendor ? (
          <AllocationEditor
            invoices={invoices}
            loading={openInv.loading}
            error={openInv.error}
            reload={openInv.reload}
            inputs={inputs}
            onChange={setInputs}
            amountCents={typeof cents === "number" ? cents : null}
            leftoverLabel={rule.active ? "Goes onto the oldest invoices" : "Left as unused credit"}
          />
        ) : (
          <Alert severity="info">Choose the vendor to see its open invoices.</Alert>
        )}
      </ReadOnlyWhen>
    </SideDrawer>
  );
}
