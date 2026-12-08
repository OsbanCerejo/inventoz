// Reports: aging as of any date, the integrity checks (now and each night), a vendor statement, and CSV exports for
// the bookkeeper.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import DownloadIcon from "@mui/icons-material/Download";
import CheckCircleIcon from "@mui/icons-material/CheckCircle";
import ErrorIcon from "@mui/icons-material/Error";
import { DataTable, formatCents, tokens, type Column } from "../ui";
import { toApiError, type ApiError } from "../http";
import { useLoad } from "../shared/useLoad";
import { usePurchasingAccess } from "../context";
import { OldDataHiddenNote } from "../shared/oldData";
import { ErrorState, LoadingState } from "../shared/states";
import { Panel, SectionHeader } from "../shared/Panel";
import { DateInput } from "../shared/fields";
import { formatDate, todayIso } from "../shared/dates";
import { saveBlob } from "../shared/download";
import { ledgerApi } from "./ledgerApi";
import { AGING_LABELS, STATEMENT_KINDS } from "./format";
import { VendorPicker, type VendorOption } from "./VendorPicker";
import { NightlyPanel } from "./NightlyChecks";
import type { AgingKey, AgingReport, StatementLine } from "./types";

const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
type AgingRow = AgingReport["vendors"][number];

export default function ReportsPage() {
  const access = usePurchasingAccess();
  return (
    <Box>
      <SectionHeader title="Reports" description="Aging, integrity checks, vendor statements and exports. Figures come from the ledger, never typed totals." />
      <Box sx={{ display: "grid", gap: 2 }}>
        <OldDataHiddenNote
          oldData={access.oldData}
          extra="That goes for the aging, the statement and the exports (their control total says so). The integrity checks always cover everything."
        />
        <AgingPanel />
        <ControlsPanel />
        <NightlyPanel />
        <StatementPanel />
        <ExportsPanel />
      </Box>
    </Box>
  );
}

function AgingPanel() {
  const [asOf, setAsOf] = useState(todayIso());
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const ok = isDate(asOf);
  const loader = useCallback(() => ledgerApi.aging(asOf, vendor?.id), [asOf, vendor?.id]);
  const aging = useLoad(ok ? loader : null);
  const keys: AgingKey[] = aging.data?.keys ?? ["current", "a30", "a60", "a90", "a90p", "nodate"];
  const columns: Column<AgingRow>[] = [
    {
      key: "vendor",
      label: "Vendor",
      render: (v) => <Box sx={{ minWidth: 140, fontWeight: 600 }}>{v.vendorName ?? `Vendor ${v.vendorId}`}</Box>,
      sortValue: (v) => v.vendorName,
      total: () => <strong>Total</strong>,
    },
    ...keys.map(
      (k): Column<AgingRow> => ({
        key: k,
        label: AGING_LABELS[k],
        align: "right",
        render: (v) => (v.buckets[k] ? formatCents(v.buckets[k]) : "—"),
        sortValue: (v) => v.buckets[k],
        total: () => (aging.data ? formatCents(aging.data.totals[k]) : ""),
      })
    ),
    { key: "total", label: "Total", align: "right", render: (v) => <strong>{formatCents(v.totalCents)}</strong>, sortValue: (v) => v.totalCents, total: () => (aging.data ? <strong>{formatCents(aging.data.totalCents)}</strong> : "") },
  ];
  return (
    <Panel title="Aging" subtitle="Open amounts by how late they are, replayed from dated records as of the chosen day." flush>
      <Box sx={{ p: 1.5 }}>
        <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", mb: 1.5 }}>
          <Box sx={{ width: { xs: "100%", sm: 180 } }}>
            <DateInput label="As of" value={asOf} onChange={setAsOf} inputProps={{ max: todayIso() }} />
          </Box>
          <Box sx={{ width: { xs: "100%", sm: 280 } }}>
            <VendorPicker value={vendor} onChange={setVendor} label="Vendor (optional)" includeInactive />
          </Box>
        </Box>
        {aging.error && !aging.data ? (
          <ErrorState error={aging.error} onRetry={aging.reload} title="The aging report could not be loaded." />
        ) : (
          <DataTable caption="Aging by vendor" rows={aging.data?.vendors ?? []} columns={columns} rowKey={(v) => v.vendorId} loading={aging.loading && !aging.data} empty="Nothing was open on that day." maxHeight={480} />
        )}
      </Box>
    </Panel>
  );
}

function ControlsPanel() {
  const loader = useCallback(() => ledgerApi.controls(), []);
  const controls = useLoad(loader);
  const c = controls.data;
  return (
    <Panel
      title="Integrity checks"
      subtitle="The ledger's own checks: totals add up, nothing is applied twice, statements end at the balance."
      actions={
        <Button size="small" onClick={controls.reload} disabled={controls.loading}>
          {controls.loading ? "Checking…" : "Check again"}
        </Button>
      }
    >
      {controls.error && !c ? (
        <ErrorState error={controls.error} onRetry={controls.reload} title="The checks could not be run." />
      ) : !c ? (
        <LoadingState label="Running the checks" />
      ) : (
        <>
          <Alert severity={c.ok ? "success" : "error"} sx={{ mb: 1.5 }} data-testid="controls-summary">
            {c.ok ? `All ${c.checks.length} checks pass (${formatDate(c.today)}).` : `Failing: ${c.checks.filter((x) => !x.ok).map((x) => x.name).join("; ")}.`}
          </Alert>
          <Box component="ul" aria-label="Integrity checks" sx={{ listStyle: "none", m: 0, p: 0, display: "grid", gap: 0.75 }}>
            {c.checks.map((x) => (
              <Box component="li" key={x.key} sx={{ display: "flex", gap: 1, alignItems: "flex-start" }}>
                {x.ok ? <CheckCircleIcon fontSize="small" sx={{ color: tokens.tone.ok.fg, mt: "2px" }} aria-label="Passes" /> : <ErrorIcon fontSize="small" sx={{ color: tokens.tone.bad.fg, mt: "2px" }} aria-label="Fails" />}
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="body2">{x.name}</Typography>
                  <Typography variant="caption" sx={{ color: tokens.color.muted, overflowWrap: "anywhere" }}>
                    {x.detail}
                  </Typography>
                </Box>
              </Box>
            ))}
          </Box>
          {c.needsResync.length > 0 && (
            <Alert severity="info" sx={{ mt: 1.5 }}>
              {c.needsResync.length === 1
                ? "1 invoice's total changed after its payment schedule was set up. Open the invoice to decide whether the difference is owed."
                : `${c.needsResync.length} invoices' totals changed after their payment schedules were set up. Open each invoice to decide whether the difference is owed.`}
            </Alert>
          )}
        </>
      )}
    </Panel>
  );
}

function StatementPanel() {
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const ok = (!from || isDate(from)) && (!to || isDate(to));
  const loader = useCallback(() => ledgerApi.statement(vendor?.id ?? 0, from || undefined, to || undefined), [vendor?.id, from, to]);
  const st = useLoad(vendor && ok ? loader : null);
  const columns: Column<StatementLine>[] = [
    { key: "date", label: "Date", render: (l) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDate(l.date)}</Box> },
    { key: "kind", label: "What", render: (l) => STATEMENT_KINDS[l.kind] ?? l.kind },
    { key: "ref", label: "Reference", render: (l) => l.reference ?? "—" },
    { key: "amount", label: "Amount", align: "right", render: (l) => formatCents(l.amountCents, { showPlus: true }) },
    { key: "bal", label: "Balance", align: "right", render: (l) => formatCents(l.balanceCents) },
  ];
  return (
    <Panel title="Vendor statement" subtitle="Invoices add to the balance; payments and credits take it down. It ends at what we owe net of credits. Archived invoices aren't on it." flush>
      <Box sx={{ p: 1.5 }}>
        <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", mb: 1.5 }}>
          <Box sx={{ width: { xs: "100%", sm: 280 } }}>
            <VendorPicker value={vendor} onChange={setVendor} includeInactive label="Vendor for the statement" />
          </Box>
          <Box sx={{ width: { xs: "47%", sm: 160 } }}>
            <DateInput label="From" value={from} onChange={setFrom} />
          </Box>
          <Box sx={{ width: { xs: "47%", sm: 160 } }}>
            <DateInput label="To" value={to} onChange={setTo} />
          </Box>
        </Box>
        {!vendor ? (
          <Typography variant="body2" sx={{ color: tokens.color.muted }}>
            Choose a vendor to see its statement.
          </Typography>
        ) : st.error && !st.data ? (
          <ErrorState error={st.error} onRetry={st.reload} title="The statement could not be loaded." />
        ) : (
          <>
            {st.data && (
              <Typography variant="body2" sx={{ mb: 1 }}>
                Opening balance {formatCents(st.data.openingBalanceCents)} · Closing balance <strong>{formatCents(st.data.closingBalanceCents)}</strong>
              </Typography>
            )}
            <DataTable caption="Statement" rows={st.data?.lines ?? []} columns={columns} rowKey={(l) => `${l.kind}-${l.reference}-${l.date}-${l.balanceCents}`} loading={st.loading && !st.data} empty="Nothing in this period." maxHeight={420} />
          </>
        )}
      </Box>
    </Panel>
  );
}

const EXPORTS: Array<{ name: "payments" | "open-obligations" | "aging"; label: string; about: string }> = [
  { name: "payments", label: "Payments and credits", about: "Every payment, credit and refund in the period." },
  { name: "open-obligations", label: "Open amounts", about: "Every schedule line with something still open." },
  { name: "aging", label: "Aging", about: "Open amounts by vendor and how late they are, as of the day chosen." },
];

function ExportsPanel() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [asOf, setAsOf] = useState(todayIso());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const run = async (name: (typeof EXPORTS)[number]["name"]) => {
    setBusy(name);
    setError(null);
    setDone(null);
    try {
      const params = name === "payments" ? { from: from || undefined, to: to || undefined } : name === "aging" ? { asOf } : {};
      const stamp = name === "aging" ? asOf : todayIso();
      saveBlob(await ledgerApi.exportCsv(name, params), `${name}-${stamp}.csv`);
      setDone(EXPORTS.find((e) => e.name === name)?.label ?? name);
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Panel title="Exports" subtitle="CSV files for the bookkeeper. Each ends with a control total row.">
      {error && (
        <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setError(null)}>
          The export could not be made. {error.message}
        </Alert>
      )}
      {done && (
        <Alert severity="success" sx={{ mb: 1.5 }} onClose={() => setDone(null)}>
          {done} downloaded.
        </Alert>
      )}
      <Box sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", mb: 2 }}>
        <Box sx={{ width: { xs: "47%", sm: 160 } }}>
          <DateInput label="Payments from" value={from} onChange={setFrom} />
        </Box>
        <Box sx={{ width: { xs: "47%", sm: 160 } }}>
          <DateInput label="Payments to" value={to} onChange={setTo} />
        </Box>
        <Box sx={{ width: { xs: "47%", sm: 160 } }}>
          <DateInput label="Aging as of" value={asOf} onChange={setAsOf} />
        </Box>
      </Box>
      <Box sx={{ display: "grid", gap: 1.25 }}>
        {EXPORTS.map((e) => (
          <Box key={e.name} sx={{ display: "flex", gap: 1.5, alignItems: "center", flexWrap: "wrap" }}>
            <Button variant="outlined" startIcon={<DownloadIcon />} disabled={busy !== null} onClick={() => run(e.name)} sx={{ minWidth: 230, justifyContent: "flex-start" }}>
              {busy === e.name ? "Preparing…" : `Download ${e.label.toLowerCase()}`}
            </Button>
            <Typography variant="body2" sx={{ color: tokens.color.muted, flex: "1 1 220px" }}>
              {e.about}
            </Typography>
          </Box>
        ))}
      </Box>
    </Panel>
  );
}
