// A new agreement: payment terms, a credit facility, or another dated agreement. A new terms or credit agreement
// replaces the current one from its start date, and the old one stays in history.
// Dec 14 (the owner): the same form edits the agreement in force today, or one that hasn't started, in place. It then
// reads as if it always said that (the old values stay in the history), with a reason. Before saving, the drawer
// shows what the edit does: which invoices get new due dates and which keep theirs, and why.
import { useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer, formatCents, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput, intOf } from "../../shared/parse";
import { formatDate, todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { AGREEMENT_KIND_LABELS, BASIS_LABELS, TERM_TYPE_LABELS, termsText } from "../format";
import type { Agreement, AgreementEditLine, AgreementEditResult, Terms } from "../types";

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

/** The form filled in from an agreement, for editing it. */
const formOf = (a: Agreement): Form => {
  const t = a.terms;
  const num = (n: number | undefined, fallback: string) => (n === undefined || n === null ? fallback : String(n));
  return {
    ...EMPTY,
    kind: a.kind,
    effectiveFrom: a.effectiveFrom,
    type: t?.type ?? EMPTY.type,
    netDays: num(t?.netDays, EMPTY.netDays),
    basis: t?.basis ?? EMPTY.basis,
    fixedDate: t?.fixedDate ?? "",
    count: num(t?.installments?.count, EMPTY.count),
    intervalDays: num(t?.installments?.intervalDays, EMPTY.intervalDays),
    firstDueDays: num(t?.installments?.firstDueDays, EMPTY.firstDueDays),
    depositPercent: num(t?.depositPercent, EMPTY.depositPercent),
    creditLimit: centsToInput(a.creditLimitCents),
    exposureBasis: a.exposureBasis ?? EMPTY.exposureBasis,
    creditLimitAction: a.creditLimitAction ?? EMPTY.creditLimitAction,
    reviewOn: a.reviewOn ?? "",
    expiresOn: a.expiresOn ?? "",
    conditions: a.conditions ?? "",
  };
};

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

export function AgreementDrawer({
  open,
  vendorId,
  editing = null,
  onClose,
  onSaved,
  onEdited,
}: {
  open: boolean;
  vendorId: number;
  /** The agreement to edit in place; without it the drawer records a new agreement. */
  editing?: Agreement | null;
  onClose: () => void;
  onSaved: (a: Agreement) => void;
  /** After an edit is saved: what it did. */
  onEdited?: (result: AgreementEditResult) => void;
}) {
  const [form, setForm] = useState<Form>({ ...EMPTY, effectiveFrom: todayIso() });
  const [initial, setInitial] = useState<Form>({ ...EMPTY, effectiveFrom: todayIso() });
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [preview, setPreview] = useState<AgreementEditResult | null>(null);
  useOpenReset(open, () => {
    const start = editing ? formOf(editing) : { ...EMPTY, effectiveFrom: todayIso() };
    setForm(start);
    setInitial(start);
    setReason("");
    setPreview(null);
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof Form) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    setError(null);
  };
  const changed = (Object.keys(EMPTY) as Array<keyof Form>).some((k) => form[k] !== initial[k]);
  const dirty = changed || reason.trim() !== "";

  const terms = form.kind === "terms" ? buildTerms(form) : null;
  const limit = centsOf(form.creditLimit);
  let problem: string | null = null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.effectiveFrom)) problem = "Choose the date the agreement starts.";
  else if (typeof terms === "string") problem = terms;
  else if (form.kind === "credit_facility" && (limit === null || limit === undefined)) problem = "Enter the credit limit.";
  else if (editing && !changed) problem = "Change something to edit the agreement.";
  else if (editing && reason.trim().length < 5) problem = "Say why it changes (at least 5 characters).";

  const fields = (): Record<string, unknown> => {
    const body: Record<string, unknown> = { effectiveFrom: form.effectiveFrom };
    if (form.kind === "terms") body.termsJson = terms;
    if (form.kind === "credit_facility") {
      body.creditLimitCents = limit;
      body.exposureBasis = form.exposureBasis;
      body.creditLimitAction = form.creditLimitAction;
    }
    return body;
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    run(async () => {
      const body: Record<string, unknown> = { kind: form.kind, ...fields() };
      if (form.reviewOn) body.reviewOn = form.reviewOn;
      if (form.expiresOn) body.expiresOn = form.expiresOn;
      if (form.conditions.trim()) body.conditions = form.conditions.trim();
      const res = await vendorApi.addAgreement(vendorId, body);
      onSaved(res.agreement);
      onClose();
    });

  // An edit sends every field (an empty one clears it) and the reason.
  const editBody = () => ({
    ...fields(),
    reviewOn: form.reviewOn || null,
    expiresOn: form.expiresOn || null,
    conditions: form.conditions.trim() || null,
    reason: reason.trim(),
  });
  const showPreview = () =>
    run(async () => {
      if (!editing) return;
      setPreview(await vendorApi.previewAgreementEdit(vendorId, editing.id, editBody()));
    });
  const saveEdit = () =>
    run(async () => {
      if (!editing) return;
      const res = await vendorApi.saveAgreementEdit(vendorId, editing.id, editBody());
      onSaved(res.agreement);
      onEdited?.(res);
      onClose();
    });

  const isTerms = form.kind === "terms";
  const isCredit = form.kind === "credit_facility";
  const usesBasis = isTerms && ["net", "installments", "deposit_balance"].includes(form.type);
  const kindLabel = AGREEMENT_KIND_LABELS[form.kind] ?? form.kind;

  const actions = !editing ? (
    <Button variant="contained" disabled={busy || Boolean(problem)} onClick={create}>
      {busy ? "Saving…" : "Save agreement"}
    </Button>
  ) : preview ? (
    <>
      <Button onClick={() => setPreview(null)} disabled={busy}>
        Back
      </Button>
      <Button variant="contained" disabled={busy} onClick={saveEdit}>
        {busy ? "Saving…" : "Save changes"}
      </Button>
    </>
  ) : (
    <Button variant="contained" disabled={busy || Boolean(problem)} onClick={showPreview}>
      {busy ? "Working it out…" : "Continue"}
    </Button>
  );

  return (
    <SideDrawer
      open={open}
      title={editing ? "Edit agreement" : "New agreement"}
      subtitle={
        editing
          ? `${kindLabel} from ${formatDate(editing.effectiveFrom)}. The agreement is changed as if it always said this; the old values stay in its history.`
          : "A new terms or credit agreement replaces the current one from its start date. The old one stays in history."
      }
      dirty={dirty && !busy}
      onClose={onClose}
      width={600}
      actions={actions}
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      {editing && preview ? (
        <EditPreview result={preview} />
      ) : (
        <>
          <FormGrid>
            <SelectField
              label="Kind"
              value={form.kind}
              onChange={set("kind")}
              disabled={Boolean(editing)}
              options={Object.entries(AGREEMENT_KIND_LABELS).map(([value, label]) => ({ value, label }))}
            />
            <DateInput label="Starts on" required value={form.effectiveFrom} onChange={set("effectiveFrom")} helperText="Invoices ordered from this date use it." />
            {isTerms && (
              <>
                <SelectField label="Terms" value={form.type} onChange={set("type")} options={Object.entries(TERM_TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
                {usesBasis ? (
                  <SelectField
                    label="Counted from"
                    value={form.basis}
                    onChange={set("basis")}
                    options={Object.entries(BASIS_LABELS).map(([value, label]) => ({ value, label: label.charAt(0).toUpperCase() + label.slice(1) }))}
                  />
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
            {editing && (
              <Box className="span">
                <TextInput
                  label="Why it changes"
                  required
                  value={reason}
                  onChange={(v) => {
                    setReason(v);
                    setError(null);
                  }}
                  multiline
                  minRows={2}
                  helperText="At least 5 characters. Kept in the agreement's history."
                />
              </Box>
            )}
          </FormGrid>
          <Box sx={{ mt: 2, p: 1.5, bgcolor: tokens.color.surface2, borderRadius: `${tokens.radius}px` }}>
            <Typography variant="body2" sx={{ color: problem ? tokens.tone.bad.fg : tokens.color.ink }} aria-live="polite">
              {problem ??
                (editing
                  ? "Continue to see which invoices get new due dates before anything is saved."
                  : isTerms && terms && typeof terms !== "string"
                    ? `Will record: ${termsText(terms)}, from ${form.effectiveFrom}.`
                    : isCredit && typeof limit === "number"
                      ? `Will record a credit limit from ${form.effectiveFrom}.`
                      : `Will record a ${kindLabel.toLowerCase()} agreement from ${form.effectiveFrom}.`)}
            </Typography>
          </Box>
        </>
      )}
    </SideDrawer>
  );
}

const FIELD_LABELS: Record<string, string> = {
  effectiveFrom: "Starts on",
  termsJson: "Terms",
  creditLimitCents: "Credit limit",
  exposureBasis: "Measured as",
  creditLimitAction: "When the limit is passed",
  reviewOn: "Review on",
  expiresOn: "Expires on",
  conditions: "Conditions",
  documentId: "Document",
};

const valueText = (field: string, value: unknown): string => {
  if (value === null || value === undefined || value === "") return "none";
  switch (field) {
    case "effectiveFrom":
    case "reviewOn":
    case "expiresOn":
      return formatDate(String(value));
    case "termsJson":
      return termsText(value as Terms);
    case "creditLimitCents":
      return formatCents(Number(value));
    case "exposureBasis":
      return value === "gross" ? "Gross: everything owed" : "Net: owed minus our unused credits";
    case "creditLimitAction":
      return value === "require_reason" ? "Ask for a reason" : "Warn";
    case "documentId":
      return `document ${value}`;
    default:
      return String(value);
  }
};

const linesText = (lines: AgreementEditLine[]): string =>
  lines.length
    ? lines.map((l) => `${formatCents(l.amountCents)} ${l.dueDate ? `due ${formatDate(l.dueDate)}` : "with no due date yet"}${l.overLimit ? " (over the credit limit)" : ""}`).join("; ")
    : "nothing open";

/** What saving the edit does, worked out by the server (nothing is saved yet). */
function EditPreview({ result }: { result: AgreementEditResult }) {
  const kind = result.agreement.kind;
  const moves = kind === "terms" || kind === "credit_facility";
  const n = result.invoices.length;
  return (
    <Box sx={{ display: "grid", gap: 2 }} data-testid="agreement-edit-preview">
      <Alert severity="info">Nothing is saved yet. Check what changes, then save or go back.</Alert>
      <Box>
        <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
          What changes
        </Typography>
        <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
          {result.changes.map((c) => (
            <li key={c.field}>
              <Typography variant="body2">
                {FIELD_LABELS[c.field] ?? c.field}: {valueText(c.field, c.from)} → <strong>{valueText(c.field, c.to)}</strong>
              </Typography>
            </li>
          ))}
          {result.previousMoved && (
            <li>
              <Typography variant="body2">
                The agreement before it now ends on {formatDate(result.previousMoved.effectiveTo)}
                {result.previousMoved.effectiveToFrom ? ` (was ${formatDate(result.previousMoved.effectiveToFrom)})` : ""}.
              </Typography>
            </li>
          )}
        </Box>
      </Box>
      {moves && (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            {n ? `${n} invoice${n === 1 ? "" : "s"} get new due dates` : "Due dates"}
          </Typography>
          {kind === "credit_facility" && result.creditLimit && !result.creditLimit.ruleOn ? (
            <Typography variant="body2">The credit-limit rule is off in Purchasing Settings, so no due dates change.</Typography>
          ) : n === 0 ? (
            <Typography variant="body2">No invoice&apos;s due dates change.</Typography>
          ) : (
            <Box sx={{ display: "grid", gap: 1 }}>
              {result.invoices.map((i) => (
                <Box key={i.invoiceId} sx={{ p: 1.25, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px` }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    Invoice {i.invoiceNumber}
                    {i.orderDate ? `, ordered ${formatDate(i.orderDate)}` : ""}
                  </Typography>
                  <Typography variant="body2" sx={{ color: tokens.color.muted }}>
                    Now: {linesText(i.before)}
                  </Typography>
                  <Typography variant="body2">After: {linesText(i.after)}</Typography>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}
      {result.leftAlone.length > 0 && (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            These keep their dates
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {result.leftAlone.map((l) => (
              <li key={l.invoiceId}>
                <Typography variant="body2">
                  Invoice {l.invoiceNumber}: {l.whyText}
                </Typography>
              </li>
            ))}
          </Box>
        </Box>
      )}
      {kind === "terms" && (
        <Typography variant="body2" sx={{ color: tokens.color.muted }}>
          Paid parts keep their dates. Invoices with a due date typed on them, or terms set just for them, don&apos;t use the vendor&apos;s terms and stay as they are.
        </Typography>
      )}
      {!moves && <Typography variant="body2">This kind of agreement doesn&apos;t change any invoice.</Typography>}
    </Box>
  );
}
