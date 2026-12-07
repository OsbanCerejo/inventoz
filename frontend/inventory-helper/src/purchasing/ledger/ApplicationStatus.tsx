// The status of one application of a payment or credit: applied, undone, or moved to or from another invoice
// (FB-013). Used on the payment page and the invoice page.
import { Box, Typography } from "@mui/material";
import { StatusChip, tokens } from "../ui";
import { formatDate } from "../shared/dates";
import type { MovedInvoice } from "./types";

export function ApplicationStatus({
  a,
}: {
  a: { status: "active" | "reversed"; reversedOn: string | null; reversalReason: string | null; movedTo?: MovedInvoice; movedFrom?: MovedInvoice };
}) {
  if (a.status === "active") {
    return (
      <Box>
        <StatusChip tone="ok" label="Applied" />
        {a.movedFrom && (
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            Moved from {a.movedFrom.invoiceNumber}
          </Typography>
        )}
      </Box>
    );
  }
  if (a.movedTo) return <StatusChip tone="neutral" label={`Moved to ${a.movedTo.invoiceNumber} ${formatDate(a.reversedOn)}`} title={a.reversalReason ?? undefined} />;
  return <StatusChip tone="neutral" label={`Undone ${formatDate(a.reversedOn)}`} title={a.reversalReason ?? undefined} />;
}
