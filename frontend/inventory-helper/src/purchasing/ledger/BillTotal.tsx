// Release 5.2 (decisions TT-1 to TT-8): the bill's total on the invoice page. The total typed from the vendor's bill
// is what the invoice is for; the items may be added later. Once the shipment is received and checked, a difference
// opens an alert here (and a count on Overview, a tag in the list). Nothing forces the totals to match (TT-1): the
// reviewer corrects the items or charges in "Edit invoice", or marks the difference checked with a reason (TT-5),
// which anyone who can edit invoices may do (TT-6). A later change to the items or the bill opens it again.
import { useState } from "react";
import { Alert, AlertTitle, Box, Button, Typography } from "@mui/material";
import { formatCents, tokens } from "../ui";
import { DetailList, Panel } from "../shared/Panel";
import { ActionDrawer } from "../shared/ActionDrawer";
import { formatDateTime } from "../shared/dates";
import { entryApi } from "./entry/entryApi";
import { differenceWords, stateWords } from "./billTotalWords";
import type { BillTotal, InvoiceDetail } from "./types";

/** The alert at the top of the invoice page while the totals are to check. */
export function BillTotalAlert({ invoice, canCheck, onChecked }: { invoice: InvoiceDetail; canCheck: boolean; onChecked: () => void }) {
  const [open, setOpen] = useState(false);
  const b = invoice.billTotal;
  if (!b || b.state !== "to_check" || b.billCents === null) return null;
  return (
    <>
      <Alert
        severity="warning"
        sx={{ mb: 2 }}
        data-testid="totals-to-check"
        action={
          canCheck ? (
            <Button color="inherit" size="small" onClick={() => setOpen(true)}>
              Checked…
            </Button>
          ) : undefined
        }
      >
        <AlertTitle>The totals don&apos;t match</AlertTitle>
        {differenceWords(b)} The bill&apos;s total is what is owed. Find out why: correct the items, or add shipping or other charges with &quot;Edit
        invoice&quot;. If the difference is right, mark it checked with a reason.
      </Alert>
      <ActionDrawer
        open={open}
        title="Mark the totals checked"
        subtitle={`Invoice ${invoice.invoiceNumber}`}
        description={
          <>
            {differenceWords(b)} The difference stays as it is and the invoice is no longer marked to check. If the items or the bill&apos;s total change
            later, it is marked again.
          </>
        }
        confirmLabel="Mark checked"
        reason="required"
        reasonLabel="Why does the difference stay?"
        reasonHelp="For example: the vendor will credit the item that didn't arrive."
        onClose={() => setOpen(false)}
        onConfirm={async (reason) => {
          await entryApi.checkTotals(invoice.invoiceId, { reason, billCents: b.billCents as number, itemsCents: b.itemsCents });
          onChecked();
        }}
      />
    </>
  );
}

const historyLine = (e: BillTotal["history"][number]): string => {
  const who = e.byName ? ` by ${e.byName}` : "";
  if (e.kind === "set") {
    return e.fromCents === null ? `Bill total ${formatCents(e.toCents)} typed${who}` : `Bill total changed from ${formatCents(e.fromCents)} to ${formatCents(e.toCents)}${who}`;
  }
  return `Checked${who}: items ${formatCents(e.itemsCents)} against a bill of ${formatCents(e.billCents)}`;
};

/** The bill's total, the items, where it stands, and every change and check (newest first). */
export function BillTotalPanel({ invoice }: { invoice: InvoiceDetail }) {
  const b = invoice.billTotal;
  if (!b || (b.billCents === null && b.history.length === 0)) return null;
  return (
    <Panel title="Bill total" subtitle="The total on the vendor's bill is what this invoice is for. Items can be added later.">
      <Box data-testid="bill-total-panel">
        <DetailList
          items={[
            { label: "Bill total", value: b.billCents === null ? "None typed" : formatCents(b.billCents) },
            { label: "Items, shipping and other charges", value: formatCents(b.itemsCents) },
            { label: "Where it stands", value: <span data-testid="bill-total-state">{stateWords(b)}</span> },
            ...(b.checked
              ? [{ label: "Why it stays", value: `${b.checked.reason}${b.checked.byName ? ` (${b.checked.byName}, ${formatDateTime(b.checked.at)})` : ` (${formatDateTime(b.checked.at)})`}` }]
              : []),
          ]}
        />
        {b.history.length > 0 && (
          <Box component="ul" sx={{ m: 0, mt: 1.5, pl: 2.5, display: "grid", gap: 0.5 }} aria-label="Bill total history">
            {b.history.map((e, i) => (
              <Typography component="li" variant="body2" key={`${e.kind}-${e.at}-${i}`}>
                {historyLine(e)}
                <Box component="span" sx={{ color: tokens.color.muted }}>
                  {` · ${formatDateTime(e.at)}`}
                  {e.reason ? ` · “${e.reason}”` : ""}
                </Box>
              </Typography>
            ))}
          </Box>
        )}
      </Box>
    </Panel>
  );
}
