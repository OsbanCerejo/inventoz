// Overview: what we owe, what is due when, what is on hold, unused credits, and each vendor's balance. Every
// figure is summed by the server from the same open schedule lines the invoice list shows.
import { useCallback, useMemo } from "react";
import { Link as RouterLink, useNavigate } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import { DataTable, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { OldDataHiddenNote } from "../shared/oldData";
import { ErrorState, LoadingState } from "../shared/states";
import { Panel, SectionHeader } from "../shared/Panel";
import { formatDate } from "../shared/dates";
import { ledgerApi } from "./ledgerApi";
import { BUCKETS, BUCKET_LABELS, limitStatus } from "./format";
import { NightlyLine } from "./NightlyChecks";
import type { DueBucket, VendorBalance } from "./types";

export default function OverviewPage() {
  const access = usePurchasingAccess();
  const navigate = useNavigate();
  const loader = useCallback(() => ledgerApi.dashboard(), []);
  const dash = useLoad(loader);
  const controlsLoader = useCallback(() => ledgerApi.controls(), []);
  const controls = useLoad(access.read("reports") ? controlsLoader : null);
  const invoicesReadable = access.read("invoices");

  const vendorColumns: Column<VendorBalance>[] = useMemo(
    () => [
      {
        key: "vendor",
        label: "Vendor",
        render: (v) => (
          <Box sx={{ minWidth: 150 }}>
            {access.read("vendors") ? (
              <Link component={RouterLink} to={`/purchasing/vendors/${v.vendorId}/financial`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
                {v.vendorName}
              </Link>
            ) : (
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {v.vendorName}
              </Typography>
            )}
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, fontFamily: tokens.font.mono }}>
              {v.vendorCode}
            </Typography>
          </Box>
        ),
        sortValue: (v) => v.vendorName,
      },
      { key: "out", label: "Outstanding", align: "right", render: (v) => formatCents(v.outstandingCents), sortValue: (v) => v.outstandingCents },
      { key: "over", label: "Overdue", align: "right", render: (v) => (v.overdueCents ? <Box sx={{ color: tokens.tone.bad.fg }}>{formatCents(v.overdueCents)}</Box> : "—"), sortValue: (v) => v.overdueCents },
      { key: "held", label: "On hold", align: "right", render: (v) => (v.heldCents ? formatCents(v.heldCents) : "—"), sortValue: (v) => v.heldCents },
      { key: "credits", label: "Credits and advances", align: "right", render: (v) => (v.creditsCents + v.advancesCents ? formatCents(v.creditsCents + v.advancesCents) : "—"), sortValue: (v) => v.creditsCents + v.advancesCents },
      { key: "net", label: "Net", align: "right", render: (v) => formatCents(v.netCents), sortValue: (v) => v.netCents },
      {
        key: "limit",
        label: "Credit used",
        render: (v) => {
          if (v.creditLimitCents === null) return "—";
          const status = limitStatus(v);
          return (
            <Box sx={{ whiteSpace: "nowrap" }}>
              {v.utilizationPct}% of {formatCents(v.creditLimitCents)}{" "}
              {status && <StatusChip tone={status.tone} label={status.label} />}
              {(v.overLimitCents ?? 0) > 0 && (
                <Typography variant="caption" sx={{ display: "block", color: tokens.tone.bad.fg }}>
                  Over limit, due now: {formatCents(v.overLimitCents ?? 0)}
                </Typography>
              )}
            </Box>
          );
        },
        sortValue: (v) => v.utilizationPct,
      },
      { key: "next", label: "Next due", render: (v) => (v.nextDue ? <Box sx={{ whiteSpace: "nowrap" }}>{formatDate(v.nextDue.dueDate)}</Box> : "—"), sortValue: (v) => v.nextDue?.dueDate ?? null },
    ],
    [access]
  );

  if (dash.error && !dash.data) return <ErrorState error={dash.error} onRetry={dash.reload} title="The overview could not be loaded." />;
  if (!dash.data) return <LoadingState label="Loading the overview" />;
  const d = dash.data;
  const toInvoices = (query: string) => (invoicesReadable ? () => navigate(`/purchasing/invoices${query}`) : undefined);
  const vendors = [...d.vendors].filter((v) => v.outstandingCents || v.creditsCents || v.advancesCents).sort((a, b) => b.outstandingCents - a.outstandingCents);

  return (
    <Box>
      <SectionHeader title="Overview" description={`What we owe vendors as of ${formatDate(d.today)}. Every figure comes from invoice schedules and recorded payments.`} />
      {d.oldData?.hidden && (
        <Box sx={{ mb: 1.5 }}>
          <OldDataHiddenNote oldData={d.oldData} />
        </Box>
      )}
      <KpiRow>
        <KpiTile label="Outstanding" value={formatCents(d.outstandingCents)} note={`${d.openInvoices} open ${d.openInvoices === 1 ? "invoice" : "invoices"}`} onClick={toInvoices("")} />
        <KpiTile label="Overdue" value={formatCents(d.buckets.overdue)} tone={d.buckets.overdue > 0 ? "bad" : undefined} note={d.overdueHeldCents ? `${formatCents(d.overdueHeldCents)} of it on hold` : "None on hold"} onClick={toInvoices("?view=overdue")} />
        <KpiTile label="Due in the next 7 days" value={formatCents(d.next7DaysCents)} note="Including overdue" tone={d.next7DaysCents > 0 ? "warn" : undefined} onClick={toInvoices("?sort=dueDate.asc")} />
        <KpiTile label="Payable now" value={formatCents(d.payableNowCents)} note={`${formatCents(d.heldCents)} on hold`} />
        <KpiTile label="Unused credits and advances" value={formatCents(d.creditsCents + d.advancesCents)} note={`Net owed ${formatCents(d.netCents)}`} />
        <KpiTile label={`Paid in the last ${d.paidDays} days`} value={formatCents(d.paidCents)} note={`${d.paidCount} ${d.paidCount === 1 ? "payment" : "payments"} since ${formatDate(d.paidSince)}`} />
      </KpiRow>
      {controls.data && (
        <Typography variant="body2" sx={{ mt: 1.5, color: controls.data.ok ? tokens.tone.ok.fg : tokens.tone.bad.fg }}>
          {controls.data.ok ? "All integrity checks pass." : `${controls.data.checks.filter((c) => !c.ok).length} integrity check(s) failing. See Reports.`}
          {d.oldData?.hidden ? " The checks always cover old data too." : ""}
        </Typography>
      )}
      {access.read("reports") && <NightlyLine />}
      {(d.totalsToCheck ?? 0) > 0 && (
        <Alert
          severity="warning"
          sx={{ mt: 1.5 }}
          data-testid="overview-totals-to-check"
          action={
            invoicesReadable ? (
              <Button color="inherit" size="small" onClick={() => navigate("/purchasing/invoices?view=totals_to_check")}>
                Show them
              </Button>
            ) : undefined
          }
        >
          {d.totalsToCheck === 1 ? "1 invoice needs its totals checked" : `${d.totalsToCheck} invoices need their totals checked`}: the items don&apos;t add up to the
          bill&apos;s total now that the shipment is received and checked.
        </Alert>
      )}
      <Box sx={{ display: "grid", gap: 2, mt: 2, gridTemplateColumns: { xs: "1fr", lg: "minmax(0, 1fr) minmax(0, 2.2fr)" }, alignItems: "start" }}>
        <Panel title="When it is due" flush>
          <Box sx={{ p: 1.5 }}>
            <DataTable
              caption="When it is due"
              rows={BUCKETS.map((b) => ({ bucket: b, cents: d.buckets[b] }))}
              rowKey={(r) => r.bucket}
              columns={[
                { key: "b", label: "Due", render: (r: { bucket: DueBucket; cents: number }) => BUCKET_LABELS[r.bucket] },
                { key: "c", label: "Amount", align: "right", render: (r: { bucket: DueBucket; cents: number }) => formatCents(r.cents), total: () => <strong>{formatCents(d.outstandingCents)}</strong> },
              ]}
            />
          </Box>
        </Panel>
        <Panel title="By vendor" subtitle="Vendors with something open, or unused credit." flush>
          <Box sx={{ p: 1.5 }}>
            <DataTable
              caption="Balances by vendor"
              rows={vendors}
              columns={vendorColumns}
              rowKey={(v) => v.vendorId}
              onRowClick={invoicesReadable ? (v) => navigate(`/purchasing/invoices?vendorId=${v.vendorId}`) : undefined}
              empty="Nothing is owed to any vendor."
              maxHeight={480}
            />
          </Box>
        </Panel>
      </Box>
    </Box>
  );
}
