// A new agreement: payment terms, a credit facility, or another dated agreement. Agreements are never edited: a
// new terms or credit agreement replaces the current one from its start date, and the old one stays in history.
import { useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, intOf } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { AGREEMENT_KIND_LABELS, BASIS_LABELS, TERM_TYPE_LABELS, termsText } from "../format";
import type { Agreement, Terms } from "../types";

const EMPTY = {
  kind: "terms",
  effectiveFrom: "",
  type: "net",
  netDays: "30",
  basis: "invoice_date",
  fixedDate: "",
  count: "3",
  intervalDays: "30",
  firstDueDays: "30",
  depositPercent: "30",
  creditLimit: "",
  exposureBasis: "net",
  creditLimitAction: "warn",
  reviewOn: "",
  expiresOn: "",
  conditions: "",
};
type Form = typeof EMPTY;

/** The terms document the form describes, or a message saying what is missing. */
const buildTerms = (f: Form): Terms | string => {
  const t: Terms = { schemaVersion: 1, type: f.type as Terms["type"] };
  const days = (v: string, label: string, max = 730): number | string => {
    const n = intOf(v, { min: 0, max });
    return n === null || n === undefined ? `${label}: enter a whole number from 0 to ${max}.` : n;
  };
  if (t.type === "net" || t.type === "deposit_balance") {
    const n = days(f.netDays, "Days");
    if (typeof n === "string") return n;
    t.netDays = n;
    t.basis = f.basis as Terms["basis"];
  }
  if (t.type === "deposit_balance") {
    const p = Number(f.depositPercent);
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(f.depositPercent.trim()) || p <= 0 || p >= 100) return "Deposit percent: more than 0 and less than 100.";
    t.depositPercent = p;
  }
  if (t.type === "fixed_date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.fixedDate)) return "Choose the fixed due date.";
    t.fixedDate = f.fixedDate;
  }
  if (t.type === "installments") {
    const count = intOf(f.count, { min: 2, max: 60 });
    const interval = intOf(f.intervalDays, { min: 1, max: 365 });
    const first = intOf(f.firstDueDays, { min: 0, max: 730 });
    if (!count) return "Number of installments: 2 to 60.";
    if (!interval) return "Days between installments: 1 to 365.";
    if (first === null || first === undefined) return "Days until the first installment: 0 to 730.";
    t.installments = { count, intervalDays: interval, firstDueDays: first };
    t.basis = f.basis as Terms["basis"];
  }
  return t;
};

export function AgreementDrawer({ open, vendorId, onClose, onSaved }: { open: boolean; vendorId: number; onClose: () => void; onSaved: (a: Agreement) => void }) {
  const [form, setForm] = useState<Form>({ ...EMPTY, effectiveFrom: todayIso() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [initialFrom, setInitialFrom] = useState(todayIso());
  useOpenReset(open, () => {
    const today = todayIso();
    setForm({ ...EMPTY, effectiveFrom: today });
    setInitialFrom(today);
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof Form) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    setError(null);
  };
  const dirty = (Object.keys(EMPTY) as Array<keyof Form>).some((k) => (k === "effectiveFrom" ? form[k] !== initialFrom : form[k] !== EMPTY[k]));

  const terms = form.kind === "terms" ? buildTerms(form) : null;
  const limit = centsOf(form.creditLimit);
  let problem: string | null = null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.effectiveFrom)) problem = "Choose the date the agreement starts.";
  else if (typeof terms === "string") problem = terms;
  else if (form.kind === "credit_facility" && (limit === null || limit === undefined)) problem = "Enter the credit limit.";

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { kind: form.kind, effectiveFrom: form.effectiveFrom };
    if (form.kind === "terms") body.termsJson = terms;
    if (form.kind === "credit_facility") {
      body.creditLimitCents = limit;
      body.exposureBasis = form.exposureBasis;
      body.creditLimitAction = form.creditLimitAction;
    }
    if (form.reviewOn) body.reviewOn = form.reviewOn;
    if (form.expiresOn) body.expiresOn = form.expiresOn;
    if (form.conditions.trim()) body.conditions = form.conditions.trim();
    try {
      const res = await vendorApi.addAgreement(vendorId, body);
      onSaved(res.agreement);
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const isTerms = form.kind === "terms";
  const isCredit = form.kind === "credit_facility";
  const usesBasis = isTerms && ["net", "installments", "deposit_balance"].includes(form.type);

  return (
    <SideDrawer
      open={open}
      title="New agreement"
      subtitle="A new terms or credit agreement replaces the current one from its start date. The old one stays in history."
      dirty={dirty && !busy}
      onClose={onClose}
      width={560}
      actions={
        <Button variant="contained" disabled={busy || Boolean(problem)} onClick={save}>
          {busy ? "Saving…" : "Save agreement"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <SelectField label="Kind" value={form.kind} onChange={set("kind")} options={Object.entries(AGREEMENT_KIND_LABELS).map(([value, label]) => ({ value, label }))} />
        <DateInput label="Starts on" required value={form.effectiveFrom} onChange={set("effectiveFrom")} helperText="Invoices ordered from this date use it." />
        {isTerms && (
          <>
            <SelectField label="Terms" value={form.type} onChange={set("type")} options={Object.entries(TERM_TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
            {usesBasis ? (
              <SelectField label="Counted from" value={form.basis} onChange={set("basis")} options={Object.entries(BASIS_LABELS).map(([value, label]) => ({ value, label: label.charAt(0).toUpperCase() + label.slice(1) }))} />
            ) : (
              <Box />
            )}
            {(form.type === "net" || form.type === "deposit_balance") && <TextInput label="Days" value={form.netDays} onChange={set("netDays")} inputProps={{ inputMode: "numeric" }} />}
            {form.type === "deposit_balance" && <TextInput label="Deposit percent" value={form.depositPercent} onChange={set("depositPercent")} inputProps={{ inputMode: "decimal" }} />}
            {form.type === "fixed_date" && <DateInput label="Fixed due date" value={form.fixedDate} onChange={set("fixedDate")} />}
            {form.type === "installments" && (
              <>
                <TextInput label="Number of installments" value={form.count} onChange={set("count")} inputProps={{ inputMode: "numeric" }} />
                <TextInput label="Days between installments" value={form.intervalDays} onChange={set("intervalDays")} inputProps={{ inputMode: "numeric" }} />
                <TextInput label="Days until the first installment" value={form.firstDueDays} onChange={set("firstDueDays")} inputProps={{ inputMode: "numeric" }} />
              </>
            )}
          </>
        )}
        {isCredit && (
          <>
            <MoneyInput label="Credit limit" required value={form.creditLimit} onChange={set("creditLimit")} />
            <SelectField
              label="Measured as"
              value={form.exposureBasis}
              onChange={set("exposureBasis")}
              options={[
                { value: "net", label: "Net: owed minus our unused credits" },
                { value: "gross", label: "Gross: everything owed" },
              ]}
            />
            <SelectField
              label="When the limit is passed"
              value={form.creditLimitAction}
              onChange={set("creditLimitAction")}
              options={[
                { value: "warn", label: "Warn" },
                { value: "require_reason", label: "Ask for a reason" },
              ]}
            />
            <Box />
          </>
        )}
        <DateInput label="Review on" value={form.reviewOn} onChange={set("reviewOn")} />
        <DateInput label="Expires on" value={form.expiresOn} onChange={set("expiresOn")} />
        <Box className="span">
          <TextInput label="Conditions" value={form.conditions} onChange={set("conditions")} multiline minRows={2} helperText="Anything agreed that the fields above don't capture." />
        </Box>
      </FormGrid>
      <Box sx={{ mt: 2, p: 1.5, bgcolor: tokens.color.surface2, borderRadius: `${tokens.radius}px` }}>
        <Typography variant="body2" sx={{ color: problem ? tokens.tone.bad.fg : tokens.color.ink }} aria-live="polite">
          {problem ??
            (isTerms && terms && typeof terms !== "string"
              ? `Will record: ${termsText(terms)}, from ${form.effectiveFrom}.`
              : isCredit && typeof limit === "number"
                ? `Will record a credit limit from ${form.effectiveFrom}.`
                : `Will record a ${AGREEMENT_KIND_LABELS[form.kind].toLowerCase()} agreement from ${form.effectiveFrom}.`)}
        </Typography>
      </Box>
    </SideDrawer>
  );
}
