// "Use the vendor's terms" (Dec 11): an invoice whose schedule came from a due date typed on it (or terms set for it
// alone, or no terms) goes onto the vendor's payment terms in force on its order date. Its due dates then follow the
// order and received dates. Only while nothing was ever paid or credited on it: the server says why otherwise.
import { useCallback } from "react";
import { Alert, Box, Typography } from "@mui/material";
import { formatCents } from "../../ui";
import { useLoad } from "../../shared/useLoad";
import { formatDate } from "../../shared/dates";
import { ledgerApi } from "../ledgerApi";
import { TERMS_SOURCE } from "../format";
import { LedgerActionDrawer } from "./LedgerActionDrawer";

const KIND_WORDS: Record<string, string> = { deposit: "Deposit", balance: "Balance", single: "All of it" };

export function VendorTermsDrawer({
  open,
  invoice,
  onClose,
  onSaved,
}: {
  open: boolean;
  invoice: { invoiceId: number; invoiceNumber: string; termsSource?: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const { invoiceId } = invoice;
  const loader = useCallback(() => ledgerApi.vendorTermsPreview(invoiceId), [invoiceId]);
  const preview = useLoad(open ? loader : null);
  const p = preview.data;
  const now = TERMS_SOURCE[invoice.termsSource ?? ""] ?? "its current schedule";
  let installment = 0;
  return (
    <LedgerActionDrawer
      open={open}
      title="Use the vendor's terms"
      subtitle={`Invoice ${invoice.invoiceNumber}`}
      description={`The schedule is worked out again from this vendor's payment terms in force on the order date, in place of ${now}. From then on its due dates follow the order and received dates.`}
      confirmLabel="Use the vendor's terms"
      reason="required"
      writeType={null}
      canConfirm={Boolean(p && !p.problem)}
      onClose={onClose}
      onConfirm={async (reason, key) => {
        await ledgerApi.useVendorTerms(invoiceId, key, reason);
        onSaved();
      }}
    >
      {preview.loading && !p && <Typography variant="body2">Working out the due dates…</Typography>}
      {preview.error && <Alert severity="error">{preview.error.message}</Alert>}
      {p?.problem && (
        <Alert severity="warning" data-testid="vendor-terms-problem">
          {p.problem.message}
        </Alert>
      )}
      {p && !p.problem && (
        <Alert severity="info" data-testid="vendor-terms-preview">
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            The vendor&apos;s terms: {p.termsLabel}
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {p.rows.map((r, i) => {
              const what = r.kind === "installment" ? `Installment ${(installment += 1)}` : KIND_WORDS[r.kind] ?? r.kind;
              return (
                <li key={i}>
                  <Typography variant="body2">
                    {what}, {formatCents(r.amountCents)}: {r.dueDate ? `due ${formatDate(r.dueDate)}` : (r.dueNote ?? "no due date yet").toLowerCase()}
                  </Typography>
                </li>
              );
            })}
          </Box>
        </Alert>
      )}
    </LedgerActionDrawer>
  );
}
