// Terms and credit: what is in force today, the dated agreement history, and what the vendor last confirmed as
// available credit, with its age. Credit used comes from the ledger (R2.2). Dec 14: the agreement in force today, or one
// that hasn't started, can be edited in place (the invoices that use its terms follow; the drawer shows them first).
// Dec 15: any agreement can be deleted the same way.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, KpiRow, KpiTile, SideDrawer, StatusChip, formatCents, tokens, type Column } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { useLoad } from "../../shared/useLoad";
import { ErrorState, LoadingState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { DateInput, FormGrid, MoneyInput, TextInput } from "../../shared/fields";
import { centsOf } from "../../shared/parse";
import { ageText, formatDate, todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { AGREEMENT_KIND_LABELS, agreementSummary, termsText } from "../format";
import { AgreementDrawer } from "../drawers/AgreementDrawer";
import { DeleteAgreementDrawer } from "../drawers/DeleteAgreementDrawer";
import { usePurchasingAccess } from "../../context";
import { ledgerApi } from "../../ledger/ledgerApi";
import { limitStatus } from "../../ledger/format";
import type { VendorTabProps } from "../VendorDetail";
import type { Agreement, AgreementEffects, CreditConfirmation } from "../types";

export function TermsTab({ vendor, canEdit, onTermsChanged }: VendorTabProps & { onTermsChanged: () => void }) {
  const effectiveLoader = useCallback(() => vendorApi.effective(vendor.id), [vendor.id]);
  const effective = useLoad(effectiveLoader);
  const agreementsLoader = useCallback(() => vendorApi.agreements(vendor.id), [vendor.id]);
  const agreements = useLoad(agreementsLoader);
  const confirmationsLoader = useCallback(() => vendorApi.confirmations(vendor.id), [vendor.id]);
  const confirmations = useLoad(confirmationsLoader);
  const [open, setOpen] = useState<null | "agreement" | "confirmation" | { remove: Agreement } | { edit: Agreement }>(null);
  const [done, setDone] = useState<{ what: "saved" | "deleted"; result: AgreementEffects } | null>(null);
  const removing = open !== null && typeof open === "object" && "remove" in open ? open.remove : null;
  const editingAgreement = open !== null && typeof open === "object" && "edit" in open ? open.edit : null;
  const access = usePurchasingAccess();
  const balanceLoader = useCallback(() => ledgerApi.vendorBalance(vendor.id), [vendor.id]);
  const balance = useLoad(access.read("payments") ? balanceLoader : null);
  const used = balance.data;
  const limitTone = used ? limitStatus(used)?.tone : undefined;

  const changed = () => {
    effective.reload();
    agreements.reload();
    balance.reload();
    onTermsChanged();
  };
  const today = todayIso();
  const e = effective.data;
  const credit = e?.creditFacility;
  const last = e?.lastCreditConfirmation;

  const columns: Column<Agreement>[] = [
    { key: "kind", label: "Agreement", render: (a) => AGREEMENT_KIND_LABELS[a.kind] ?? a.kind },
    { key: "what", label: "Details", render: (a) => <Box sx={{ minWidth: 200 }}>{agreementSummary(a)}</Box> },
    {
      key: "dates",
      label: "In force",
      render: (a) => (
        <Box component="span" sx={{ whiteSpace: "nowrap" }}>
          {formatDate(a.effectiveFrom)} – {a.effectiveTo ? formatDate(a.effectiveTo) : "open"}
        </Box>
      ),
    },
    {
      key: "status",
      label: "Status",
      render: (a) =>
        a.effectiveToday ? (
          <StatusChip tone="ok" label="In force today" />
        ) : a.effectiveFrom > today ? (
          <StatusChip tone="info" label={`Starts ${formatDate(a.effectiveFrom)}`} />
        ) : a.status === "superseded" ? (
          <StatusChip tone="neutral" label="Replaced" />
        ) : (
          <StatusChip tone="neutral" label="Ended" />
        ),
    },
    {
      key: "act",
      label: "",
      render: (a) =>
        canEdit ? (
          <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end", whiteSpace: "nowrap" }}>
            {a.editable && (
              <Button size="small" onClick={() => setOpen({ edit: a })}>
                Edit
              </Button>
            )}
            <Button size="small" color="error" onClick={() => setOpen({ remove: a })}>
              Delete
            </Button>
          </Box>
        ) : null,
    },
  ];

  const confColumns: Column<CreditConfirmation>[] = [
    { key: "on", label: "Confirmed on", render: (c) => formatDate(c.confirmedOn) },
    { key: "amount", label: "Available credit", align: "right", render: (c) => formatCents(c.availableCreditCents) },
    { key: "age", label: "Age", render: (c) => ageText(c.ageDays) },
    { key: "source", label: "Source", render: (c) => c.source || "—" },
    { key: "notes", label: "Notes", render: (c) => c.notes || "—" },
  ];

  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <Panel title="In force today" subtitle={e ? `As of ${formatDate(e.onDate)}` : undefined}>
        {effective.error && !e ? (
          <ErrorState error={effective.error} onRetry={effective.reload} title="Current terms could not be loaded." />
        ) : !e ? (
          <LoadingState label="Loading terms" />
        ) : (
          <>
            <KpiRow>
              <KpiTile label="Payment terms" value={e.terms ? termsText(e.terms.terms) : "None on file"} note={e.terms ? `Since ${formatDate(e.terms.effectiveFrom)}` : "Add a terms agreement"} />
              <KpiTile
                label="Credit limit"
                value={credit ? formatCents(credit.creditLimitCents) : "None"}
                note={credit ? `Measured ${credit.exposureBasis === "gross" ? "gross" : "net of unused credits"}${credit.expiresOn ? `, expires ${formatDate(credit.expiresOn)}` : ""}` : "No credit facility in force"}
                tone={credit?.reviewDue ? "warn" : undefined}
              />
              <KpiTile
                label="Vendor-confirmed available"
                value={last ? formatCents(last.availableCreditCents) : "Not confirmed"}
                note={last ? `${last.source ? `${last.source}, ` : ""}${ageText(last.ageDays)}` : "Ask the vendor and record it below"}
                tone={last && (last.ageDays ?? 0) > 30 ? "warn" : undefined}
              />
            </KpiRow>
            {credit?.reviewDue && (
              <Alert severity="warning" sx={{ mt: 1.5 }}>
                The credit facility was due for review on {formatDate(credit.reviewOn)}.
              </Alert>
            )}
            {used && used.creditLimitCents !== null ? (
              <Box sx={{ mt: 1.5 }}>
                <KpiRow>
                  <KpiTile
                    label="Credit used"
                    value={formatCents(used.exposureCents)}
                    note={`${used.utilizationPct}% of the limit, ${used.exposureBasis === "gross" ? "gross" : "net of unused credits"}`}
                    tone={limitTone}
                  />
                  <KpiTile label="Still available" value={used.availableCents === null ? "—" : formatCents(used.availableCents)} note="Limit minus credit used" tone={limitTone === "bad" ? "bad" : undefined} />
                  {/* Release 5.5 Part B: what the credit-limit rule made due on order dates. */}
                  {(used.overLimitCents ?? 0) > 0 && (
                    <KpiTile label="Over the limit (due now)" value={formatCents(used.overLimitCents ?? 0)} note="Doesn't fit in the limit, so due on the order dates" tone="bad" />
                  )}
                </KpiRow>
              </Box>
            ) : (
              <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 1.5 }}>
                {access.read("payments")
                  ? "Credit used and still available are worked out from invoices and payments once a credit limit is in force."
                  : "Credit used and still available show when the Payments area is enabled for your account."}
              </Typography>
            )}
          </>
        )}
      </Panel>

      <Panel
        title="Agreement history"
        subtitle="Edit fixes an agreement as if it always said that. Delete removes one recorded by mistake. A new agreement replaces the current one of the same kind from its start date."
        flush
        actions={
          canEdit && (
            <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => setOpen("agreement")}>
              New agreement
            </Button>
          )
        }
      >
        <Box sx={{ p: 1.5 }}>
          {done && (
            <Alert severity="success" sx={{ mb: 1.5 }} onClose={() => setDone(null)} data-testid="agreement-done">
              Agreement {done.what}.{" "}
              {done.result.invoices.length
                ? `${done.result.invoices.length} invoice${done.result.invoices.length === 1 ? "" : "s"} got new due dates.`
                : done.result.agreement.kind === "terms" || done.result.agreement.kind === "credit_facility"
                  ? "No invoice's due dates changed."
                  : ""}
              {done.result.leftAlone.length ? ` ${done.result.leftAlone.length} kept ${done.result.leftAlone.length === 1 ? "its" : "their"} dates.` : ""}
            </Alert>
          )}
          {agreements.error && <ErrorState error={agreements.error} onRetry={agreements.reload} title="Agreements could not be loaded." />}
          {!(agreements.error && !agreements.data) && (
            <DataTable
              caption="Agreement history"
              rows={agreements.data ?? []}
              columns={columns}
              rowKey={(a) => a.id}
              loading={agreements.loading && !agreements.data}
              empty="No agreements yet. Record the vendor's payment terms and credit limit here."
              maxHeight={420}
            />
          )}
        </Box>
      </Panel>

      <Panel
        title="Credit confirmations"
        subtitle="What the vendor last said is available to us, with how old that answer is."
        flush
        actions={
          canEdit && (
            <Button size="small" startIcon={<AddIcon />} onClick={() => setOpen("confirmation")}>
              Record confirmation
            </Button>
          )
        }
      >
        <Box sx={{ p: 1.5 }}>
          {confirmations.error && <ErrorState error={confirmations.error} onRetry={confirmations.reload} title="Confirmations could not be loaded." />}
          {!(confirmations.error && !confirmations.data) && (
            <DataTable
              caption="Credit confirmations"
              rows={confirmations.data?.items ?? []}
              columns={confColumns}
              rowKey={(c) => c.id}
              loading={confirmations.loading && !confirmations.data}
              empty="No confirmations recorded."
              maxHeight={320}
            />
          )}
        </Box>
      </Panel>

      <AgreementDrawer open={open === "agreement"} vendorId={vendor.id} onClose={() => setOpen(null)} onSaved={changed} />
      <AgreementDrawer open={editingAgreement !== null} vendorId={vendor.id} editing={editingAgreement} onClose={() => setOpen(null)} onSaved={changed} onEdited={(result) => setDone({ what: "saved", result })} />
      <ConfirmationDrawer
        open={open === "confirmation"}
        vendorId={vendor.id}
        onClose={() => setOpen(null)}
        onSaved={() => {
          confirmations.reload();
          effective.reload();
        }}
      />
      <DeleteAgreementDrawer
        vendorId={vendor.id}
        agreement={removing}
        onClose={() => setOpen(null)}
        onDeleted={(result) => {
          setDone({ what: "deleted", result });
          changed();
        }}
      />
    </Box>
  );
}

function ConfirmationDrawer({ open, vendorId, onClose, onSaved }: { open: boolean; vendorId: number; onClose: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState("");
  const [on, setOn] = useState(todayIso());
  const [source, setSource] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [initialOn, setInitialOn] = useState(todayIso());
  useOpenReset(open, () => {
    const t = todayIso();
    setAmount("");
    setOn(t);
    setInitialOn(t);
    setSource("");
    setNotes("");
    setError(null);
    setBusy(false);
  });
  const cents = centsOf(amount, { allowNegative: true });
  const dirty = amount !== "" || source !== "" || notes !== "" || on !== initialOn;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await vendorApi.addConfirmation(vendorId, {
        availableCreditCents: cents,
        confirmedOn: on,
        ...(source.trim() ? { source: source.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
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
      title="Record credit confirmation"
      subtitle="What the vendor says we can still buy on credit."
      dirty={dirty && !busy}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={busy || typeof cents !== "number" || !on} onClick={save}>
          {busy ? "Saving…" : "Save confirmation"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <MoneyInput label="Available credit" required allowNegative value={amount} onChange={setAmount} />
        <DateInput label="Confirmed on" required value={on} onChange={setOn} inputProps={{ max: todayIso() }} />
        <Box className="span">
          <TextInput label="Source" value={source} onChange={setSource} helperText="Who confirmed it and how, e.g. rep email, credit portal." />
        </Box>
        <Box className="span">
          <TextInput label="Notes" value={notes} onChange={setNotes} multiline minRows={2} />
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
