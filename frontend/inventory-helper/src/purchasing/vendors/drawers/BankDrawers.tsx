// Bank detail forms: request new or replacement details (a second person approves them), and record how they
// were verified with the vendor. Typed numbers stay in this panel only and are forgotten when it closes.
import { useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, FormGroup, FormLabel, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { DateInput, FormGrid, SelectField, TextInput } from "../../shared/fields";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import type { BankAccount } from "../types";

const METHODS = [
  { value: "ach", label: "ACH" },
  { value: "wire", label: "Wire" },
  { value: "check", label: "Check" },
  { value: "zelle", label: "Zelle" },
  { value: "other", label: "Other" },
];
const ACCOUNT_TYPES = [
  { value: "checking", label: "Checking" },
  { value: "savings", label: "Savings" },
  { value: "business_checking", label: "Business checking" },
  { value: "business_savings", label: "Business savings" },
  { value: "other", label: "Other" },
];

const EMPTY = {
  label: "",
  bankName: "",
  beneficiaryName: "",
  bankAddress: "",
  accountNumber: "",
  routingNumber: "",
  iban: "",
  swiftBic: "",
  accountType: "",
  currency: "USD",
  intermediary: "",
  instructions: "",
  effectiveFrom: "",
  reason: "",
};
type Form = typeof EMPTY & { paymentMethods: string[]; isDefault: boolean };

export function BankRequestDrawer({
  open,
  vendorId,
  replaces,
  onClose,
  onSaved,
}: {
  open: boolean;
  vendorId: number;
  /** The active account these details replace, if any. */
  replaces: BankAccount | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const fresh = (): Form => ({ ...EMPTY, paymentMethods: [], isDefault: Boolean(replaces?.isDefault) || !replaces });
  const [form, setForm] = useState<Form>(fresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setForm(fresh());
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof typeof EMPTY) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    if (error?.field === k) setError(null);
  };
  const dirty = (Object.keys(EMPTY) as Array<keyof typeof EMPTY>).some((k) => form[k] !== EMPTY[k]) || form.paymentMethods.length > 0;

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { isDefault: form.isDefault };
    (Object.keys(EMPTY) as Array<keyof typeof EMPTY>).forEach((k) => {
      const v = form[k].trim();
      if (v) body[k] = v;
    });
    if (form.paymentMethods.length) body.paymentMethods = form.paymentMethods;
    if (replaces) body.replacesId = replaces.id;
    try {
      await vendorApi.requestBankChange(vendorId, body);
      setForm(fresh()); // forget the numbers right away
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };
  const fe = (f: string) => (error?.field === f ? error.message : undefined);
  const secret = { autoComplete: "off", spellCheck: false } as const;

  return (
    <SideDrawer
      open={open}
      title={replaces ? "Request replacement bank details" : "Request new bank details"}
      subtitle="Nothing changes until a second person approves the request."
      dirty={dirty && !busy}
      onClose={onClose}
      width={600}
      actions={
        <Button variant="contained" disabled={busy || !form.bankName.trim() || !form.beneficiaryName.trim() || (!form.accountNumber.trim() && !form.iban.trim())} onClick={save}>
          {busy ? "Sending…" : "Send for approval"}
        </Button>
      }
    >
      {replaces && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Replaces {replaces.bankName} {replaces.accountNumberMasked ?? replaces.ibanMasked ?? ""} once approved.
        </Alert>
      )}
      <Alert severity="warning" sx={{ mb: 2 }}>
        Confirm new bank details by calling the vendor on a number you already had. Never trust details that only arrived by email.
      </Alert>
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <TextInput label="Bank name" required value={form.bankName} onChange={set("bankName")} error={Boolean(fe("bankName"))} helperText={fe("bankName")} />
        <TextInput label="Beneficiary name" required value={form.beneficiaryName} onChange={set("beneficiaryName")} error={Boolean(fe("beneficiaryName"))} helperText={fe("beneficiaryName") ?? "The account holder, as the bank has it."} />
        <TextInput label="Account number" value={form.accountNumber} onChange={set("accountNumber")} error={Boolean(fe("accountNumber"))} helperText={fe("accountNumber") ?? "5 to 17 digits."} inputProps={{ ...secret, inputMode: "numeric" }} />
        <TextInput label="Routing number (ABA)" value={form.routingNumber} onChange={set("routingNumber")} error={Boolean(fe("routingNumber"))} helperText={fe("routingNumber") ?? "9 digits, for US accounts."} inputProps={{ ...secret, inputMode: "numeric" }} />
        <TextInput label="IBAN" value={form.iban} onChange={set("iban")} error={Boolean(fe("iban"))} helperText={fe("iban") ?? "For accounts outside the US."} inputProps={secret} />
        <TextInput label="SWIFT/BIC" value={form.swiftBic} onChange={set("swiftBic")} error={Boolean(fe("swiftBic"))} helperText={fe("swiftBic") ?? "8 or 11 characters."} inputProps={{ ...secret, maxLength: 11 }} />
        <SelectField label="Account type" value={form.accountType} onChange={set("accountType")} emptyLabel="Not set" options={ACCOUNT_TYPES} />
        <TextInput label="Currency" value={form.currency} onChange={set("currency")} inputProps={{ maxLength: 3, style: { textTransform: "uppercase" } }} />
        <Box className="span">
          <FormLabel component="legend" sx={{ fontSize: "0.85rem" }}>
            Payment methods
          </FormLabel>
          <FormGroup row>
            {METHODS.map((m) => (
              <FormControlLabel
                key={m.value}
                label={m.label}
                control={
                  <Checkbox
                    size="small"
                    checked={form.paymentMethods.includes(m.value)}
                    onChange={(e) => setForm((f) => ({ ...f, paymentMethods: e.target.checked ? [...f.paymentMethods, m.value] : f.paymentMethods.filter((x) => x !== m.value) }))}
                  />
                }
              />
            ))}
          </FormGroup>
        </Box>
        <Box className="span">
          <TextInput label="Bank address" value={form.bankAddress} onChange={set("bankAddress")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Intermediary bank" value={form.intermediary} onChange={set("intermediary")} multiline minRows={2} helperText="Stored encrypted." inputProps={secret} />
        </Box>
        <Box className="span">
          <TextInput label="Payment instructions" value={form.instructions} onChange={set("instructions")} multiline minRows={2} helperText="Stored encrypted." inputProps={secret} />
        </Box>
        <DateInput label="Use from" value={form.effectiveFrom} onChange={set("effectiveFrom")} helperText="Empty: from approval." />
        <FormControlLabel control={<Checkbox checked={form.isDefault} onChange={(e) => setForm((f) => ({ ...f, isDefault: e.target.checked }))} />} label="Default account for payments" />
        <Box className="span">
          <TextInput label="Why the change" value={form.reason} onChange={set("reason")} helperText="For the approver and the history, e.g. vendor changed banks; confirmed by phone." />
        </Box>
      </FormGrid>
      <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, mt: 2 }}>
        Numbers are encrypted when saved. Screens show only the last four digits.
      </Typography>
    </SideDrawer>
  );
}

export function VerifyDrawer({ open, vendorId, account, onClose, onSaved }: { open: boolean; vendorId: number; account: BankAccount | null; onClose: () => void; onSaved: () => void }) {
  const [result, setResult] = useState("verified");
  const [method, setMethod] = useState("");
  const [on, setOn] = useState(todayIso());
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setResult("verified");
    setMethod("");
    setOn(todayIso());
    setNotes("");
    setError(null);
    setBusy(false);
  });
  if (!account) return null;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await vendorApi.verifyBank(vendorId, account.id, { result, method: method.trim(), verifiedOn: on, ...(notes.trim() ? { notes: notes.trim() } : {}) });
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SideDrawer
      open={open}
      title="Record verification"
      subtitle={`${account.bankName} ${account.accountNumberMasked ?? account.ibanMasked ?? ""}`}
      dirty={(method !== "" || notes !== "") && !busy}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={busy || method.trim() === ""} onClick={save}>
          {busy ? "Saving…" : "Save verification"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <SelectField
          label="Result"
          value={result}
          onChange={setResult}
          options={[
            { value: "verified", label: "Confirmed with the vendor" },
            { value: "failed", label: "Could not be confirmed" },
          ]}
        />
        <DateInput label="Checked on" value={on} onChange={setOn} inputProps={{ max: todayIso() }} />
        <Box className="span">
          <TextInput label="How it was checked" required value={method} onChange={setMethod} helperText="e.g. call-back to the number on file, spoke with the controller." />
        </Box>
        <Box className="span">
          <TextInput label="Notes" value={notes} onChange={setNotes} multiline minRows={2} />
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
