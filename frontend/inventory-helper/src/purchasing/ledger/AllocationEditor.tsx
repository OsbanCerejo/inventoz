// The "apply to invoices" table of the payment and credit forms: one amount per open invoice of the vendor.
import { Box, Button, TextField, Typography } from "@mui/material";
import { DataTable, StatusChip, formatCents, tokens, type Column } from "../ui";
import { ErrorState } from "../shared/states";
import { formatDate } from "../shared/dates";
import { checkAllocations, fillOldestFirst, type AllocationInputs } from "./allocations";
import type { InvoiceListItem } from "./types";

export function AllocationEditor({
  invoices,
  loading,
  error,
  reload,
  inputs,
  onChange,
  amountCents,
  leftoverLabel,
}: {
  invoices: InvoiceListItem[];
  loading: boolean;
  error: Parameters<typeof ErrorState>[0]["error"] | null;
  reload: () => void;
  inputs: AllocationInputs;
  onChange: (next: AllocationInputs) => void;
  amountCents: number | null;
  /** What the unapplied rest becomes, e.g. "Kept as an advance". */
  leftoverLabel: string;
}) {
  const check = checkAllocations(inputs, invoices, amountCents);
  const columns: Column<InvoiceListItem>[] = [
    {
      key: "inv",
      label: "Invoice",
      render: (i) => (
        <Box sx={{ minWidth: 110 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {i.invoiceNumber}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted }}>
            {i.nextDueDate ? `Due ${formatDate(i.nextDueDate)}` : "No due date"}
          </Typography>
        </Box>
      ),
    },
    {
      key: "open",
      label: "Open",
      align: "right",
      render: (i) => (
        <Box>
          <div>{formatCents(i.openCents ?? 0)}</div>
          {i.heldCents > 0 && <StatusChip tone="warn" label={`${formatCents(i.heldCents)} on hold`} />}
          {i.overdueCents > 0 && <StatusChip tone="bad" label="Overdue" />}
        </Box>
      ),
    },
    {
      key: "apply",
      label: "Apply",
      align: "right",
      render: (i) => (
        <TextField
          size="small"
          label={`Apply to ${i.invoiceNumber}`}
          value={inputs[i.invoiceId] ?? ""}
          onChange={(e) => onChange({ ...inputs, [i.invoiceId]: e.target.value })}
          error={check.bad.includes(i.invoiceId)}
          inputProps={{ inputMode: "decimal", style: { textAlign: "right" } }}
          sx={{ width: 150 }}
        />
      ),
    },
  ];
  const leftover = amountCents !== null ? amountCents - check.appliedCents : null;
  return (
    <Box>
      <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap", mb: 1 }}>
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          Apply to invoices
        </Typography>
        <Button size="small" disabled={!amountCents || invoices.length === 0} onClick={() => onChange(fillOldestFirst(amountCents ?? 0, invoices))}>
          Fill oldest first
        </Button>
        <Button size="small" disabled={Object.keys(inputs).length === 0} onClick={() => onChange({})}>
          Clear
        </Button>
      </Box>
      {error && !invoices.length ? (
        <ErrorState error={error} onRetry={reload} title="Open invoices could not be loaded." />
      ) : (
        <DataTable
          caption="Open invoices"
          rows={invoices}
          columns={columns}
          rowKey={(i) => i.invoiceId}
          loading={loading && invoices.length === 0}
          empty="This vendor has no open invoices with a payment schedule. The whole amount is kept unapplied."
          maxHeight={300}
        />
      )}
      <Box sx={{ display: "flex", justifyContent: "space-between", gap: 2, mt: 1, flexWrap: "wrap" }} aria-live="polite">
        <Typography variant="body2">Applied: {formatCents(check.appliedCents)}</Typography>
        {leftover !== null && (
          <Typography variant="body2" sx={{ color: leftover < 0 ? tokens.tone.bad.fg : tokens.color.muted }}>
            {leftover >= 0 ? `${leftoverLabel}: ${formatCents(leftover)}` : `Over by ${formatCents(-leftover)}`}
          </Typography>
        )}
      </Box>
      {check.problem && (
        <Typography variant="body2" sx={{ color: tokens.tone.bad.fg, mt: 0.5 }}>
          {check.problem}
        </Typography>
      )}
    </Box>
  );
}
