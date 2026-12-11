// Purchasing Settings: the rule "the credit limit decides what is due" (docs/purchasing/build/CREDIT-BUCKET-PLAN.md).
// Part B: its switch (CreditLimitSwitch). Part A: the preview, for every vendor with a credit limit, of what the rule
// would change if it ran now. The preview is read only; while the rule is on it should show nothing to change.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { DataTable, SideDrawer, StatusChip, formatCents, tokens, type Column, type Tone } from "../ui";
import { DetailList, Panel } from "../shared/Panel";
import { ErrorState, LoadingState } from "../shared/states";
import { formatDate, shortDay } from "../shared/dates";
import { useLoad } from "../shared/useLoad";
import { CreditLimitSwitch } from "./CreditLimitSwitch";
import { settingsApi, type CreditLimitPreview as Preview, type PreviewInvoice, type PreviewLine, type PreviewVendor } from "./settingsApi";

const sumOf = (list: PreviewVendor[], f: (v: PreviewVendor) => number) => list.reduce((s, v) => s + f(v), 0);
const changes = (v: PreviewVendor) => v.changedInvoices > 0 || v.moneyToApply.length > 0;

function Lines({ lines }: { lines: PreviewLine[] }) {
  if (!lines.length) return <Typography variant="body2" sx={{ color: tokens.color.muted }}>Nothing left to pay</Typography>;
  return (
    <Box>
      {lines.map((l, i) => (
        <Typography
          key={i}
          variant="body2"
          sx={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", ...(l.over ? { color: tokens.tone.bad.fg, fontWeight: 600 } : {}) }}
        >
          {l.dueDate ? shortDay(l.dueDate) : "Date to come"}: {formatCents(l.amountCents)}
          {l.over ? " (over the limit)" : ""}
        </Typography>
      ))}
    </Box>
  );
}

const STATUS: Record<PreviewInvoice["status"], { tone: Tone; label: string }> = {
  inside: { tone: "neutral", label: "Fits inside" },
  over: { tone: "bad", label: "Over the limit" },
  hand_made: { tone: "info", label: "Changed by hand" },
  line_hold: { tone: "warn", label: "Hold on one line" },
  paid_by_money: { tone: "ok", label: "Paid off" },
};

const whatHappens = (i: PreviewInvoice): string => {
  const money = i.moneyOnCents > 0 ? ` ${formatCents(i.moneyOnCents)} of money not yet used goes onto it first.` : "";
  const wouldBe = i.wouldBeOverCents ? ` ${formatCents(i.wouldBeOverCents)} of it wouldn't fit.` : "";
  switch (i.status) {
    case "over":
      return i.changes
        ? `${formatCents(i.overCents)} doesn't fit, so it is due on the order date (${shortDay(i.orderDate)}).${money}`
        : `${formatCents(i.overCents)} doesn't fit, but it is already due on the order date, so no date changes.${money}`;
    case "hand_made":
      return `Keeps its dates: someone changed its schedule by hand.${wouldBe}${money}`;
    case "line_hold":
      return `Keeps its dates until the hold on one of its lines is released.${wouldBe}${money}`;
    case "paid_by_money":
      return `Paid off by ${formatCents(i.moneyOnCents)} of money not yet used.`;
    default:
      return i.moneyOnCents > 0 ? `Fits inside the limit.${money}` : "Fits inside the limit; nothing changes.";
  }
};

function VendorDrawer({ vendor, asOf, countFrom, open, onClose }: { vendor: PreviewVendor | null; asOf: string; countFrom: string; open: boolean; onClose: () => void }) {
  const v = vendor;
  const columns: Column<PreviewInvoice>[] = [
    {
      key: "invoice",
      label: "Invoice",
      render: (i) => (
        <Box sx={{ minWidth: 110 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {i.invoiceNumber}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
            Ordered {i.orderDate ? shortDay(i.orderDate) : "—"}
            {i.enteredOn ? `, entered ${shortDay(i.enteredOn)}` : ""}
          </Typography>
        </Box>
      ),
    },
    {
      key: "what",
      label: "What happens",
      render: (i) => (
        <Box sx={{ minWidth: 180, maxWidth: 260 }}>
          <StatusChip tone={STATUS[i.status].tone} label={STATUS[i.status].label} />
          <Typography variant="caption" sx={{ display: "block", mt: 0.5 }}>
            {whatHappens(i)}
          </Typography>
        </Box>
      ),
    },
    { key: "now", label: "Now", render: (i) => <Lines lines={i.before} /> },
    { key: "rule", label: "With the rule", render: (i) => <Lines lines={i.after} /> },
  ];
  return (
    <SideDrawer
      open={open}
      onClose={onClose}
      width={820}
      cancelLabel="Close"
      title={v ? `${v.vendorName}: what would change` : "What would change"}
      subtitle={v ? `Credit limit ${formatCents(v.limitCents)}, as of ${formatDate(asOf)}. Preview only: nothing is changed.` : undefined}
    >
      {v && (
        <Box sx={{ display: "grid", gap: 2 }} data-testid="credit-preview-vendor">
          <DetailList
            items={[
              { label: "Credit limit", value: formatCents(v.limitCents) },
              { label: `Unpaid, entered from ${shortDay(countFrom)}`, value: formatCents(v.unpaidBeforeCents) },
              ...(v.moneyToApply.length ? [{ label: "Unpaid after money not yet used goes on", value: formatCents(v.unpaidAfterCents) }] : []),
              { label: "Over the limit (due on the order date)", value: formatCents(v.overCents) },
              { label: "Still available", value: formatCents(v.availableCents) },
              { label: "Due by today", value: `${formatCents(v.dueByTodayBeforeCents)} now, ${formatCents(v.dueByTodayAfterCents)} with the rule` },
              ...(v.lateFromDayOneCents ? [{ label: "Late from the first day", value: formatCents(v.lateFromDayOneCents) }] : []),
              {
                label: `Not counted (entered before ${shortDay(countFrom)})`,
                value: v.notCounted.invoices ? `${formatCents(v.notCounted.openCents)} on ${v.notCounted.invoices} ${v.notCounted.invoices === 1 ? "invoice" : "invoices"}` : "None",
              },
              {
                label: "The vendor said",
                value: v.vendorSaid
                  ? `${formatCents(v.vendorSaid.availableCreditCents)} available on ${formatDate(v.vendorSaid.confirmedOn)}${v.vendorSaid.source ? ` (${v.vendorSaid.source})` : ""}`
                  : "Nothing recorded",
              },
            ]}
          />
          {v.vendorSaid && v.vendorSaid.differsByCents !== 0 && (
            <Alert severity="warning">
              {v.vendorName} said {formatCents(v.vendorSaid.availableCreditCents)} was available on {formatDate(v.vendorSaid.confirmedOn)}; Purchasing works out{" "}
              {formatCents(v.availableCents)} today. Check with the vendor: a payment or invoice may be missing on one side. Purchasing&apos;s own numbers decide.
            </Alert>
          )}
          {v.moneyToApply.length > 0 && (
            <Box>
              <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
                Money not yet on an invoice, which would go onto the oldest invoices first
              </Typography>
              {v.moneyToApply.map((m) => (
                <Typography key={m.transactionId} variant="body2">
                  {m.number ?? `#${m.transactionId}`} ({m.type === "credit_memo" ? "credit" : "advance"} of {formatCents(m.freeCents)}, {shortDay(m.date)}) goes onto{" "}
                  {m.to.map((t) => `${t.invoiceNumber} (${formatCents(t.amountCents)})`).join(", ")}
                  {m.leftCents > 0 ? `; ${formatCents(m.leftCents)} stays unused` : ""}.
                </Typography>
              ))}
            </Box>
          )}
          <DataTable caption={`${v.vendorName} invoices`} rows={v.invoices} columns={columns} rowKey={(i) => i.invoiceId} maxHeight="none" empty="No unpaid invoices entered from Dec 1." />
        </Box>
      )}
    </SideDrawer>
  );
}

export function CreditLimitPreview() {
  const [asked, setAsked] = useState(false);
  const loader = useCallback(() => settingsApi.creditLimitPreview(), []);
  const preview = useLoad<Preview>(asked ? loader : null);
  const [picked, setPicked] = useState<PreviewVendor | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const p = preview.data;
  const openVendor = (v: PreviewVendor) => {
    setPicked(v);
    setDrawerOpen(true);
  };

  const columns: Column<PreviewVendor>[] = [
    {
      key: "vendor",
      label: "Vendor",
      sortValue: (v) => v.vendorName,
      render: (v) => (
        <Box sx={{ minWidth: 130, maxWidth: 200 }}>
          {/* The name opens the details; a real button, so it works from the keyboard too. */}
          <Button
            size="small"
            sx={{ p: 0, minWidth: 0, fontWeight: 600, textTransform: "none", textAlign: "left", justifyContent: "flex-start" }}
            title={`What would change for ${v.vendorName}`}
            onClick={(e) => {
              e.stopPropagation();
              openVendor(v);
            }}
          >
            {v.vendorName}
          </Button>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
            {v.vendorCode}
            {changes(v) ? "" : ", nothing changes"}
          </Typography>
          {v.notCounted.invoices > 0 && (
            <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
              Not counted: {formatCents(v.notCounted.openCents)} entered before {p ? shortDay(p.countFrom) : "Dec 1"}
            </Typography>
          )}
        </Box>
      ),
    },
    {
      key: "unpaid",
      label: "Unpaid",
      align: "right",
      sortValue: (v) => v.unpaidBeforeCents,
      render: (v) => (
        <Box>
          <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums" }}>
            {formatCents(v.unpaidBeforeCents)}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
            limit {formatCents(v.limitCents)}
          </Typography>
        </Box>
      ),
    },
    {
      key: "over",
      label: "Over the limit",
      align: "right",
      sortValue: (v) => v.overCents,
      render: (v) => (
        <Box>
          <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums", ...(v.overCents > 0 ? { color: tokens.tone.bad.fg, fontWeight: 600 } : {}) }}>
            {formatCents(v.overCents)}
          </Typography>
          {v.lateFromDayOneCents > 0 && (
            <Typography variant="caption" sx={{ color: tokens.tone.bad.fg, display: "block" }}>
              {formatCents(v.lateFromDayOneCents)} late
            </Typography>
          )}
        </Box>
      ),
      total: (rows) => formatCents(sumOf(rows, (v) => v.overCents)),
    },
    {
      key: "due",
      label: "Due by today",
      align: "right",
      sortValue: (v) => v.dueByTodayAfterCents - v.dueByTodayBeforeCents,
      render: (v) => (
        <Box>
          <Typography variant="body2" sx={{ fontVariantNumeric: "tabular-nums" }}>
            {formatCents(v.dueByTodayAfterCents)}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", whiteSpace: "nowrap" }}>
            now {formatCents(v.dueByTodayBeforeCents)}
          </Typography>
        </Box>
      ),
      total: (rows) => formatCents(sumOf(rows, (v) => v.dueByTodayAfterCents)),
    },
    {
      key: "said",
      label: "Vendor said",
      render: (v) =>
        v.vendorSaid ? (
          <Box sx={{ minWidth: 110, maxWidth: 150 }}>
            <Typography variant="body2">{formatCents(v.vendorSaid.availableCreditCents)} available</Typography>
            <Typography variant="caption" sx={{ color: v.vendorSaid.differsByCents ? tokens.tone.warn.fg : tokens.color.muted, display: "block" }}>
              {shortDay(v.vendorSaid.confirmedOn)}
              {v.vendorSaid.differsByCents ? `, we work out ${formatCents(v.availableCents)}` : ", matches"}
            </Typography>
          </Box>
        ) : (
          <Typography variant="body2" sx={{ color: tokens.color.muted }}>
            —
          </Typography>
        ),
    },
  ];

  const withChanges = p ? p.vendors.filter(changes) : [];
  return (
    <Panel
      title="Credit limit decides what is due"
      subtitle="Switch it on or off here. The preview shows what it would change if it ran now; the preview itself changes nothing."
      actions={
        asked ? (
          <Button size="small" disabled={preview.loading} onClick={preview.reload}>
            {preview.loading ? "Working it out…" : "Work it out again"}
          </Button>
        ) : undefined
      }
    >
      <Box data-testid="credit-limit-preview" sx={{ display: "grid", gap: 1.5 }}>
        <CreditLimitSwitch onChanged={() => asked && preview.reload()} />
        <Typography variant="body2">
          With the rule, a vendor&apos;s unpaid invoices fill its credit limit, oldest order date first. The part that fits is due on its terms date; the part that
          doesn&apos;t fit is due on the invoice&apos;s order date. Money not yet on an invoice goes onto the oldest invoices first. Only invoices entered from Dec 1
          count.
        </Typography>
        {!asked && (
          <Box>
            <Button variant="outlined" size="small" onClick={() => setAsked(true)}>
              Show preview
            </Button>
          </Box>
        )}
        {asked && preview.error && <ErrorState error={preview.error} onRetry={preview.reload} title="The preview could not be worked out." />}
        {asked && !p && !preview.error && <LoadingState label="Working out the preview" />}
        {p && (
          <>
            <Typography variant="body2" sx={{ fontWeight: 600 }} data-testid="credit-limit-summary">
              {p.vendors.length === 0
                ? "No vendor has a credit limit in force, so nothing would change. A credit limit is added on the vendor's Terms and credit tab: New agreement, kind Credit facility."
                : `As of ${formatDate(p.asOf)}: ${p.vendors.length} ${p.vendors.length === 1 ? "vendor has" : "vendors have"} a credit limit; ${
                    withChanges.length
                  } would change. ${formatCents(sumOf(p.vendors, (v) => v.overCents))} would be over the limit and due on order dates${
                    sumOf(p.vendors, (v) => v.lateFromDayOneCents) ? `, ${formatCents(sumOf(p.vendors, (v) => v.lateFromDayOneCents))} of it late from the first day` : ""
                  }.`}
            </Typography>
            {p.vendors.length > 0 && (
              <DataTable
                caption="Vendors with a credit limit"
                rows={p.vendors}
                columns={columns}
                rowKey={(v) => v.vendorId}
                maxHeight="none"
                onRowClick={openVendor}
              />
            )}
            {p.vendors.length > 0 && (
              <Typography variant="caption" sx={{ color: tokens.color.muted }}>
                Click a vendor to see each invoice: its dates now, and with the rule.
              </Typography>
            )}
          </>
        )}
      </Box>
      <VendorDrawer vendor={picked} asOf={p?.asOf ?? ""} countFrom={p?.countFrom ?? "2026-12-01"} open={drawerOpen} onClose={() => setDrawerOpen(false)} />
    </Panel>
  );
}
