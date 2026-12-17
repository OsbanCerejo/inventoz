// Which invoices one shipping charge is for, each with its part of the amount. The parts are an even split in whole
// dollars until one is typed (split.ts); one invoice alone has all of it.
import { Box, IconButton, Typography } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import { formatCents, tokens } from "../../ui";
import { MoneyInput } from "../../shared/fields";
import { centsToInput } from "../../shared/parse";
import type { PickedInvoice } from "./InvoicePicker";
import type { Share } from "./split";

export function PartsEditor({
  invoices,
  shares,
  typed,
  problem,
  keep,
  onType,
  onRemove,
}: {
  invoices: PickedInvoice[];
  shares: Share[];
  typed: Record<number, string>;
  problem: string | null;
  /** The invoice the form was opened from: it can't be taken off. */
  keep?: number;
  onType: (invoiceId: number, value: string) => void;
  onRemove: (invoiceId: number) => void;
}) {
  const alone = shares.length === 1 ? shares[0].amountCents : null;
  return (
    <Box sx={{ display: "grid", gap: 1 }} role="group" aria-label="Part for each invoice">
      {invoices.map((i, n) => (
        <Box key={i.invoiceId} sx={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 150px 34px", gap: 1, alignItems: "start" }}>
          <Box sx={{ pt: 0.5 }}>
            <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: "anywhere" }}>
              {i.invoiceNumber}
            </Typography>
            <Typography variant="caption" sx={{ color: tokens.color.muted }}>
              {i.vendorName ?? "No vendor"}
            </Typography>
          </Box>
          {invoices.length > 1 ? (
            <MoneyInput
              label="Part"
              value={typed[i.invoiceId] ?? centsToInput(shares[n]?.amountCents ?? null)}
              onChange={(v) => onType(i.invoiceId, v)}
              inputProps={{ "aria-label": `Part for ${i.invoiceNumber}` }}
            />
          ) : (
            <Typography variant="body2" sx={{ pt: 0.5, textAlign: "right" }}>
              {alone === null ? "" : formatCents(alone)}
            </Typography>
          )}
          {i.invoiceId !== keep && (
            <IconButton size="small" aria-label={`Remove ${i.invoiceNumber}`} onClick={() => onRemove(i.invoiceId)}>
              <CloseIcon fontSize="small" />
            </IconButton>
          )}
        </Box>
      ))}
      {problem && (
        <Typography variant="body2" role="alert" sx={{ color: tokens.tone.bad.fg }}>
          {problem}
        </Typography>
      )}
    </Box>
  );
}
