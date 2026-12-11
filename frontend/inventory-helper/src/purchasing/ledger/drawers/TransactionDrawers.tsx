// Actions on one recorded payment or credit: apply what is unapplied, record a refund of it, undo one
// application, or reverse the whole transaction (two steps: describe, then confirm).
import { useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer, formatCents, tokens } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { formatDate, todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { METHODS, TYPE_LABELS } from "../format";
import { useWrite } from "../useWrite";
import { checkAllocations, useOpenInvoices, type AllocationInputs } from "../allocations";
import { AllocationEditor } from "../AllocationEditor";
import { CreditRuleBox } from "../CreditRuleRouting";
import { editableInputs, editableInvoices, useCreditRule } from "../creditRule";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import { writeTypeOf } from "../authority";
import type { TransactionDetail } from "../types";



export function AllocateDrawer({ open, txn, onClose, onSaved }: { open: boolean; txn: TransactionDetail; onClose: () => void; onSaved: () => void }) {
  const wt = writeTypeOf(txn);
  const form = useWrite(open, wt);
  const [inputs, setInputs] = useState<AllocationInputs>({});
  const [date, setDate] = useState(todayIso());
  useOpenReset(open, () => {
    setInputs({});
    setDate(todayIso());
  });
  const openInv = useOpenInvoices(open ? txn.vendorId : null);
  // Release 5.5 Part B: for a vendor with a credit limit, money goes onto the oldest invoices unless "this invoice only".
  const rule = useCreditRule(open, txn.vendorId);
  const invoices = editableInvoices(rule, openInv.data ?? []);
  const check = checkAllocations(editableInputs(rule, inputs), invoices, txn.unappliedCents);
  const save = async () => {
    if (await form.run((key) => ledgerApi.allocate(txn.id, key, { date, allocations: check.allocations, ...rule.pin }))) {
      onSaved();
      onClose();
    }
  };
  return (
    <SideDrawer
      open={open}
      title={`Apply ${txn.number}`}
      subtitle={`${formatCents(txn.unappliedCents)} not applied yet.`}
      dirty={Object.keys(inputs).length > 0 && !form.busy && !form.locked}
      onClose={onClose}
      width={600}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || Boolean(check.problem ?? rule.problem) || check.allocations.length === 0} onClick={save}>
          {form.busy ? "Saving…" : `Apply ${formatCents(check.appliedCents)}`}
        </Button>
      }
    >
      <NotMovedBanner writeType={wt} />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType={wt} />}
      <ReadOnlyWhen locked={form.locked}>
        <Box sx={{ mb: 2, maxWidth: 240 }}>
          <DateInput label="Applied on" value={date} onChange={setDate} />
        </Box>
        <CreditRuleBox rule={rule} vendorId={txn.vendorId} restCents={txn.unappliedCents - check.appliedCents} what={txn.type === "credit_memo" ? "credit" : "payment"} />
        {rule.oldestFirst && invoices.length > 0 && (
          <Typography variant="body2" sx={{ mb: 1 }}>
            Invoices entered before Dec 1 aren&apos;t part of the credit limit: what you put on them stays there.
          </Typography>
        )}
        {rule.oldestFirst && invoices.length === 0 ? null : (
          <AllocationEditor
            invoices={invoices}
            loading={openInv.loading}
            error={openInv.error}
            reload={openInv.reload}
            inputs={inputs}
            onChange={setInputs}
            amountCents={txn.unappliedCents}
            leftoverLabel={rule.active ? "Goes onto the oldest invoices" : "Still unapplied"}
          />
        )}
      </ReadOnlyWhen>
    </SideDrawer>
  );
}

export function RefundDrawer({ open, txn, onClose, onSaved }: { open: boolean; txn: TransactionDetail; onClose: () => void; onSaved: () => void }) {
  const form = useWrite(open, "credits.refunds_holds");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso());
  const [method, setMethod] = useState("ach");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  useOpenReset(open, () => {
    setAmount(centsToInput(txn.unappliedCents));
    setDate(todayIso());
    setMethod("ach");
    setReference("");
    setNote("");
  });
  const cents = centsOf(amount);
  const problem = typeof cents !== "number" || cents <= 0 ? "Enter the amount received." : cents > txn.unappliedCents ? `At most ${formatCents(txn.unappliedCents)} is unapplied.` : null;
  const save = async () => {
    if (typeof cents !== "number") return;
    const ok = await form.run((key) =>
      ledgerApi.recordRefund(key, {
        refundOfId: txn.id,
        amountCents: cents,
        date,
        method,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      })
    );
    if (ok) {
      onSaved();
      onClose();
    }
  };
  return (
    <SideDrawer
      open={open}
      title="Record refund received"
      subtitle={`Money the vendor sent back from ${txn.number}.`}
      dirty={(reference !== "" || note !== "") && !form.busy && !form.locked}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || Boolean(problem)} onClick={save}>
          {form.busy ? "Saving…" : "Record refund"}
        </Button>
      }
    >
      <NotMovedBanner writeType="credits.refunds_holds" />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType="credits.refunds_holds" />}
      <ReadOnlyWhen locked={form.locked}>
        <FormGrid>
          <MoneyInput label="Amount received" required value={amount} onChange={setAmount} helperText={`Up to ${formatCents(txn.unappliedCents)}`} />
          <DateInput label="Received on" value={date} onChange={setDate} />
          <SelectField label="Method" value={method} onChange={setMethod} options={METHODS} />
          <TextInput label="Reference" value={reference} onChange={setReference} />
          <Box className="span">
            <TextInput label="Note" value={note} onChange={setNote} multiline minRows={2} />
          </Box>
        </FormGrid>
        {problem && typeof cents === "number" && (
          <Typography variant="body2" sx={{ color: tokens.tone.bad.fg, mt: 1 }}>
            {problem}
          </Typography>
        )}
      </ReadOnlyWhen>
    </SideDrawer>
  );
}

/** Reversal in two steps: say what happened and why, then confirm with the consequences in view. */
export function ReverseDrawer({ open, txn, isAdmin, onClose, onSaved }: { open: boolean; txn: TransactionDetail; isAdmin: boolean; onClose: () => void; onSaved: () => void }) {
  const wt = writeTypeOf(txn);
  const form = useWrite(open, wt);
  const isPayment = txn.type === "payment";
  // Release 3 (R3-5): a refund recorded in error, or one that never arrived, is undone here.
  const isRefund = txn.type === "refund";
  const noun = isRefund ? "refund" : txn.type === "credit_memo" ? "credit" : "payment";
  const [mode, setMode] = useState<"failed" | "reversed">("reversed");
  const [reason, setReason] = useState("");
  const [date, setDate] = useState(todayIso());
  const [step, setStep] = useState<1 | 2>(1);
  useOpenReset(open, () => {
    setMode("reversed");
    setReason("");
    setDate(todayIso());
    setStep(1);
  });
  const active = txn.applications.filter((a) => a.status === "active");
  const tooShort = reason.trim().length < 3;
  const save = async () => {
    if (await form.run((key) => ledgerApi.reverse(txn.id, key, { mode, reason: reason.trim(), date }))) {
      onSaved();
      onClose();
    }
  };
  const what =
    mode === "failed" ? "failed (returned by the bank)" : isRefund ? "undone (recorded in error or never received)" : "reversed (recorded in error or cancelled)";
  return (
    <SideDrawer
      open={open}
      title={isRefund ? `Undo refund ${txn.number}` : `Reverse ${txn.number}`}
      subtitle={`${TYPE_LABELS[txn.type]} of ${formatCents(txn.amountCents)} on ${formatDate(txn.date)}`}
      dirty={reason.trim() !== "" && !form.busy && !form.locked}
      onClose={onClose}
      width={520}
      actions={
        step === 1 ? (
          <Button variant="contained" disabled={tooShort || form.locked} onClick={() => setStep(2)}>
            Continue
          </Button>
        ) : (
          <>
            <Button onClick={() => setStep(1)} disabled={form.busy}>
              Back
            </Button>
            <Button variant="contained" color="error" disabled={form.busy || form.locked} onClick={save}>
              {form.busy ? (isRefund ? "Undoing…" : "Reversing…") : isRefund ? "Confirm undo" : "Confirm reversal"}
            </Button>
          </>
        )
      }
    >
      <NotMovedBanner writeType={wt} />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType={wt} />}
      {step === 1 ? (
        <ReadOnlyWhen locked={form.locked}>
          <FormGrid>
            {isPayment ? (
              <SelectField
                label="What happened"
                value={mode}
                onChange={(v) => setMode(v as "failed" | "reversed")}
                options={[
                  { value: "reversed", label: "Reversed: recorded in error or cancelled" },
                  { value: "failed", label: "Failed: returned by the bank" },
                ]}
              />
            ) : (
              <Box />
            )}
            <DateInput label="Effective on" value={date} onChange={setDate} helperText={isAdmin ? "Earlier dates correct the history." : "Earlier dates need an admin."} />
            <Box className="span">
              <TextInput label="Reason" required value={reason} onChange={setReason} multiline minRows={2} helperText="At least 3 characters. Kept in the history." />
            </Box>
          </FormGrid>
        </ReadOnlyWhen>
      ) : (
        <Box sx={{ display: "grid", gap: 1.5 }} aria-live="polite">
          <Alert severity="warning">
            {txn.number} for {formatCents(txn.amountCents)} will be marked {what} from {formatDate(date)}.
          </Alert>
          <Typography variant="body2">
            {isRefund
              ? `${formatCents(txn.amountCents)} goes back to ${txn.refundOfNumber ?? "the payment or credit it came from"}, ready to apply to an invoice or refund again. No invoice balance changes.`
              : active.length === 0
              ? "It isn't applied to any invoice, so no invoice balance changes."
              : `It is applied to ${active.length === 1 ? "1 invoice" : `${active.length} invoices`}: ${active.map((a) => `${a.invoiceNumber} (${formatCents(a.amountCents)})`).join(", ")}. Those amounts become open again.`}
          </Typography>
          <Typography variant="body2" sx={{ color: tokens.color.muted }}>
            Reason: {reason.trim()}
          </Typography>
          <Typography variant="body2" sx={{ color: tokens.color.muted }}>
            This can't be undone. Record a new {noun} if it was right after all.
          </Typography>
        </Box>
      )}
    </SideDrawer>
  );
}

export function UnapplyDrawer({
  open,
  application,
  txnType,
  isAdmin,
  onClose,
  onSaved,
}: {
  open: boolean;
  application: { id: number; invoiceNumber: string; amountCents: number; appliedOn: string | null } | null;
  txnType: string;
  isAdmin: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const wt = writeTypeOf({ type: txnType });
  const form = useWrite(open, wt);
  const [mode, setMode] = useState<"effective_today" | "correct_history">("effective_today");
  const [reason, setReason] = useState("");
  useOpenReset(open, () => {
    setMode("effective_today");
    setReason("");
  });
  if (!application) return null;
  const save = async () => {
    if (await form.run((key) => ledgerApi.unapply(application.id, key, { mode, reason: reason.trim() }))) {
      onSaved();
      onClose();
    }
  };
  return (
    <SideDrawer
      open={open}
      title="Undo application"
      subtitle={`${formatCents(application.amountCents)} applied to ${application.invoiceNumber} on ${formatDate(application.appliedOn)}`}
      dirty={reason.trim() !== "" && !form.busy && !form.locked}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" color="error" disabled={form.busy || form.locked || reason.trim().length < 3} onClick={save}>
          {form.busy ? "Working…" : "Undo application"}
        </Button>
      }
    >
      <NotMovedBanner writeType={wt} />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType={wt} />}
      <Typography variant="body2" sx={{ mb: 2 }}>
        The amount goes back to the {txnType === "credit_memo" ? "credit" : "payment"} as unapplied, and the invoice is open again by that much.
      </Typography>
      <ReadOnlyWhen locked={form.locked}>
        <FormGrid>
          <Box className="span">
            <SelectField
              label="When"
              value={mode}
              onChange={(v) => setMode(v as "effective_today" | "correct_history")}
              options={[
                { value: "effective_today", label: "From today (the history keeps the earlier application)" },
                ...(isAdmin ? [{ value: "correct_history", label: "Correct the history (as if it was never applied)" }] : []),
              ]}
            />
          </Box>
          <Box className="span">
            <TextInput label="Reason" required value={reason} onChange={setReason} multiline minRows={2} helperText="At least 3 characters." />
          </Box>
        </FormGrid>
      </ReadOnlyWhen>
    </SideDrawer>
  );
}
