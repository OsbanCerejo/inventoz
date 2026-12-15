// Deleting an agreement recorded by mistake (Dec 15, the owner). The panel first shows what deleting does (the server
// works it out and changes nothing): what covers its dates instead, and which invoices get new due dates.
import { useCallback } from "react";
import { Alert, Box, Typography } from "@mui/material";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { ErrorState, LoadingState } from "../../shared/states";
import { useLoad } from "../../shared/useLoad";
import { formatDate } from "../../shared/dates";
import { vendorApi } from "../vendorApi";
import { AGREEMENT_KIND_LABELS, agreementSummary } from "../format";
import { InvoiceEffects } from "./InvoiceEffects";
import type { Agreement, AgreementDeleteResult } from "../types";

const period = (a: Agreement): string => (a.effectiveTo ? `from ${formatDate(a.effectiveFrom)} to ${formatDate(a.effectiveTo)}` : `from ${formatDate(a.effectiveFrom)} on`);

/** What covers the deleted agreement's dates afterwards. */
const coverText = (r: AgreementDeleteResult): string | null => {
  const a = r.agreement;
  const when = period(a).replace(/^from/, "From");
  if (r.replacedBy) return `${when}, the agreement before it applies instead: ${agreementSummary(r.replacedBy)}.`;
  if (a.kind === "terms") return `${when}, the vendor has no payment terms.`;
  if (a.kind === "credit_facility") return `${when}, the vendor has no credit limit.`;
  return null;
};

export function DeleteAgreementDrawer({
  vendorId,
  agreement,
  onClose,
  onDeleted,
}: {
  vendorId: number;
  /** The agreement to delete; null: closed. */
  agreement: Agreement | null;
  onClose: () => void;
  onDeleted: (result: AgreementDeleteResult) => void;
}) {
  const id = agreement?.id ?? null;
  const loader = useCallback(() => vendorApi.previewAgreementDelete(vendorId, id as number), [vendorId, id]);
  const preview = useLoad(id === null ? null : loader);
  const r = preview.data;
  const cover = r ? coverText(r) : null;

  return (
    <ActionDrawer
      open={agreement !== null}
      title="Delete agreement"
      subtitle={agreement ? `${AGREEMENT_KIND_LABELS[agreement.kind] ?? agreement.kind} ${period(agreement)}: ${agreementSummary(agreement)}` : undefined}
      confirmLabel="Delete agreement"
      danger
      confirmDisabled={!r}
      reasonLabel="Why you're deleting it"
      onClose={onClose}
      onConfirm={async (reason) => {
        if (agreement) onDeleted(await vendorApi.deleteAgreement(vendorId, agreement.id, reason));
      }}
    >
      {preview.error ? (
        <Box sx={{ mb: 2 }}>
          <ErrorState error={preview.error} onRetry={preview.reload} title="What deleting it does could not be worked out." />
        </Box>
      ) : !r ? (
        <LoadingState label="Working out what changes" />
      ) : (
        <Box sx={{ display: "grid", gap: 2, mb: 2 }} data-testid="agreement-delete-preview">
          <Alert severity="info">Nothing is deleted yet. Check what changes first.</Alert>
          <Box>
            <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
              What changes
            </Typography>
            <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
              <li>
                <Typography variant="body2">This agreement stops counting, as if it had never been recorded. The vendor&apos;s activity keeps it, with your reason.</Typography>
              </li>
              {cover && (
                <li>
                  <Typography variant="body2">{cover}</Typography>
                </li>
              )}
            </Box>
          </Box>
          <InvoiceEffects result={r} />
          {r.agreement.kind === "terms" && !r.replacedBy && (
            <Typography variant="body2">If the terms are only wrong, use Edit instead: open invoices then follow the corrected terms.</Typography>
          )}
        </Box>
      )}
    </ActionDrawer>
  );
}
