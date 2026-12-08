// Financial summary: what we owe this vendor, what is overdue or on hold, unused credits, and how much of the
// credit limit is used. Worked out by the ledger from invoices and payments; nothing here is typed in.
import { useCallback } from "react";
import { Link as RouterLink } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import { DataTable, KpiRow, KpiTile, formatCents, tokens } from "../../ui";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { OldDataHiddenNote } from "../../shared/oldData";
import { EmptyState, ErrorState, LoadingState } from "../../shared/states";
import { DetailList, Panel } from "../../shared/Panel";
import { ageText, formatDate } from "../../shared/dates";
import { ledgerApi } from "../../ledger/ledgerApi";
import { BUCKETS, BUCKET_LABELS } from "../../ledger/format";
import type { DuePick } from "../../ledger/types";
import type { VendorTabProps } from "../VendorDetail";

export function FinancialTab({ vendor }: VendorTabProps) {
  const access = usePurchasingAccess();
  const readable = access.read("payments");
  const loader = useCallback(() => ledgerApi.vendorBalance(vendor.id), [vendor.id]);
  const balance = useLoad(readable ? loader : null);

  if (!readable) {
    return (
      <Panel title="Financial summary">
        <EmptyState title="Balances aren't open for you">Outstanding, overdue and credit figures show here when the Payments area is enabled for your account.</EmptyState>
      </Panel>
    );
  }
  if (balance.error && !balance.data) return <ErrorState error={balance.error} onRetry={balance.reload} title="The balance could not be loaded." />;
  if (!balance.data) return <LoadingState label="Loading the balance" />;
  const b = balance.data;
  const due = (p: DuePick | null) =>
    p ? (
      access.read("invoices") ? (
        <Link component={RouterLink} to={`/purchasing/invoices/${p.invoiceId}`}>
          {p.invoiceNumber}
        </Link>
      ) : (
        p.invoiceNumber
      )
    ) : null;

  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <OldDataHiddenNote oldData={b.oldData} />
      <KpiRow>
        <KpiTile label="Outstanding" value={formatCents(b.outstandingCents)} note={`${b.openInvoices} open ${b.openInvoices === 1 ? "invoice" : "invoices"}`} />
        <KpiTile label="Overdue" value={formatCents(b.overdueCents)} tone={b.overdueCents > 0 ? "bad" : undefined} />
        <KpiTile label="Payable now" value={formatCents(b.payableNowCents)} note={b.heldCents ? `${formatCents(b.heldCents)} on hold` : "Nothing on hold"} tone={b.heldCents ? "warn" : undefined} />
        <KpiTile label="Unused credits and advances" value={formatCents(b.creditsCents + b.advancesCents)} note={`Net owed ${formatCents(b.netCents)}`} />
      </KpiRow>
      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", md: "minmax(0, 1fr) minmax(0, 1fr)" }, alignItems: "start" }}>
        <Panel title="Credit limit" subtitle={`As of ${formatDate(b.asOf)}`}>
          {b.creditLimitCents === null ? (
            <Typography variant="body2" sx={{ color: tokens.color.muted }}>
              No credit limit in force. Add a credit facility on the Terms and credit tab.
            </Typography>
          ) : (
            <>
              {b.over && <Alert severity="error" sx={{ mb: 1.5 }}>Over the credit limit.</Alert>}
              {!b.over && b.warn && <Alert severity="warning" sx={{ mb: 1.5 }}>Near the credit limit.</Alert>}
              {b.creditReviewDue && <Alert severity="warning" sx={{ mb: 1.5 }}>The credit facility is due for review.</Alert>}
              <DetailList
                items={[
                  { label: "Limit", value: formatCents(b.creditLimitCents) },
                  { label: `Used (${b.exposureBasis === "gross" ? "gross" : "net of credits"})`, value: `${formatCents(b.exposureCents)} (${b.utilizationPct}%)` },
                  { label: "Still available", value: b.availableCents === null ? "—" : formatCents(b.availableCents) },
                  {
                    label: "Vendor last confirmed",
                    value: b.lastConfirmedCredit ? `${formatCents(b.lastConfirmedCredit.availableCreditCents)} on ${formatDate(b.lastConfirmedCredit.confirmedOn)}${typeof b.lastConfirmedCredit.ageDays === "number" ? ` (${ageText(b.lastConfirmedCredit.ageDays)})` : ""}` : "Not confirmed",
                  },
                ]}
              />
            </>
          )}
        </Panel>
        <Panel title="Next payments">
          <DetailList
            items={[
              { label: "Next due", value: b.nextDue ? <>{due(b.nextDue)} · {formatDate(b.nextDue.dueDate)} · {formatCents(b.nextDue.openCents)}</> : "Nothing due" },
              { label: "Oldest overdue", value: b.oldestOverdue ? <>{due(b.oldestOverdue)} · {formatDate(b.oldestOverdue.dueDate)} · {formatCents(b.oldestOverdue.openCents)}</> : "None" },
            ]}
          />
          {access.read("invoices") && (
            <Button component={RouterLink} to={`/purchasing/invoices?vendorId=${vendor.id}`} size="small" sx={{ mt: 1.5 }}>
              See this vendor&apos;s invoices
            </Button>
          )}
        </Panel>
      </Box>
      <Panel title="When it is due" flush>
        <Box sx={{ p: 1.5 }}>
          <DataTable
            caption="When it is due"
            rows={BUCKETS.map((k) => ({ k, cents: b.buckets[k] }))}
            rowKey={(r) => r.k}
            columns={[
              { key: "k", label: "Due", render: (r) => BUCKET_LABELS[r.k] },
              { key: "c", label: "Amount", align: "right", render: (r) => formatCents(r.cents), total: () => <strong>{formatCents(b.outstandingCents)}</strong> },
            ]}
          />
        </Box>
      </Panel>
    </Box>
  );
}
