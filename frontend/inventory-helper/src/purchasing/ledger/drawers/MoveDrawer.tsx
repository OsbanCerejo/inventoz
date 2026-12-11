// "Move to another invoice" (FB-013): what a payment or credit has on one invoice goes to another invoice of the same
// vendor in one step, all of it or an amount. Nothing is deleted: on the first invoice the moved part is undone (the
// history keeps it, with the reason), and it is applied to the other invoice, earliest due line first.
import { useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer, formatCents } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { useWrite } from "../useWrite";
import { useOpenInvoices } from "../allocations";
import { useCreditRule } from "../creditRule";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import { writeTypeOf } from "../authority";
import type { TransactionType } from "../types";

export interface MoveSource {
  transactionId: number;
  transactionNumber: string;
  transactionType: TransactionType;
  vendorId: number;
  fromInvoiceId: number;
  fromInvoiceNumber: string;
  /** What the payment has on that invoice now (all its active applications there). */
  appliedCents: number;
}

export function MoveDrawer({ open, source, isAdmin, onClose, onSaved }: { open: boolean; source: MoveSource | null; isAdmin: boolean; onClose: () => void; onSaved: () => void }) {
  const wt = writeTypeOf({ type: source?.transactionType ?? "payment" });
  const form = useWrite(open, wt);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso());
  const [reason, setReason] = useState("");
  useOpenReset(open, () => {
    setTo("");
    setAmount(source ? centsToInput(source.appliedCents) : "");
    setDate(todayIso());
    setReason("");
  });
  const openInv = useOpenInvoices(open && source ? source.vendorId : null);
  // Release 5.5 Part B (plan rule 8): for a vendor with a credit limit, moved money stays on the invoice it is moved to.
  const rule = useCreditRule(open, source ? source.vendorId : null);
  if (!source) return null;
  const targets = (openInv.data ?? []).filter((i) => i.invoiceId !== source.fromInvoiceId);
  const target = targets.find((i) => String(i.invoiceId) === to) ?? null;
  const cents = centsOf(amount);
  const what = source.transactionType === "credit_memo" ? "credit" : "payment";
  let problem: string | null = null;
  if (cents === undefined || cents === 0) problem = "Enter an amount greater than zero.";
  else if (cents !== null && cents > source.appliedCents) problem = `${source.transactionNumber} has only ${formatCents(source.appliedCents)} on ${source.fromInvoiceNumber}.`;
  else if (cents !== null && target && cents > (target.openCents ?? 0)) problem = `${target.invoiceNumber} has only ${formatCents(target.openCents ?? 0)} open.`;
  const ready = target !== null && typeof cents === "number" && cents > 0 && !problem && reason.trim().length >= 3;
  const save = async () => {
    if (!target || typeof cents !== "number") return;
    const body = { fromInvoiceId: source.fromInvoiceId, toInvoiceId: target.invoiceId, amountCents: cents, reason: reason.trim(), ...(isAdmin && date !== todayIso() ? { date } : {}) };
    if (await form.run((key) => ledgerApi.moveToInvoice(source.transactionId, key, body))) {
      onSaved();
      onClose();
    }
  };
  return (
    <SideDrawer
      open={open}
      title="Move to another invoice"
      subtitle={`${source.transactionNumber}: ${formatCents(source.appliedCents)} on ${source.fromInvoiceNumber}`}
      dirty={(to !== "" || reason.trim() !== "") && !form.busy && !form.locked}
      onClose={onClose}
      width={520}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || !ready} onClick={save}>
          {form.busy ? "Working…" : typeof cents === "number" && cents > 0 ? `Move ${formatCents(cents)}` : "Move"}
        </Button>
      }
    >
      <NotMovedBanner writeType={wt} />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType={wt} />}
      <Typography variant="body2" sx={{ mb: 2 }}>
        The amount comes off {source.fromInvoiceNumber} (its latest due lines first) and goes on the invoice you choose (its earliest due lines first), in
        one step. Nothing is deleted: {source.fromInvoiceNumber} keeps it in its history as moved, with your reason. The {what} itself doesn&apos;t change.
      </Typography>
      <ReadOnlyWhen locked={form.locked}>
        <FormGrid>
          <Box className="span">
            <SelectField
              label="Move to invoice"
              required
              value={to}
              onChange={setTo}
              emptyLabel={openInv.loading ? "Loading…" : "Choose an invoice"}
              options={targets.map((i) => ({ value: String(i.invoiceId), label: `${i.invoiceNumber} · ${formatCents(i.openCents ?? 0)} open` }))}
            />
            {!openInv.loading && openInv.data && targets.length === 0 && (
              <Alert severity="info" sx={{ mt: 1 }}>
                This vendor has no other invoice with something open.
              </Alert>
            )}
          </Box>
          <MoneyInput label="Amount" required value={amount} onChange={setAmount} helperText={`Up to ${formatCents(source.appliedCents)}, all of it on ${source.fromInvoiceNumber}`} />
          {isAdmin ? <DateInput label="Moved on" value={date} onChange={setDate} helperText="Earlier than today only for the owner." /> : <Box />}
          <Box className="span">
            <TextInput label="Reason" required value={reason} onChange={setReason} multiline minRows={2} helperText={
              rule.active
                ? "At least 3 characters. Kept in the history. This vendor has a credit limit: the moved money stays on the new invoice, and the reason is kept as why."
                : "At least 3 characters. Kept in the history."
            } />
          </Box>
        </FormGrid>
      </ReadOnlyWhen>
      {problem && cents !== null && (
        <Typography variant="caption" color="error" role="alert">
          {problem}
        </Typography>
      )}
    </SideDrawer>
  );
}
