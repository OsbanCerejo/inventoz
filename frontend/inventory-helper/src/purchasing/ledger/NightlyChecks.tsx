// The nightly integrity check (Release 2 part 8): the ledger's checks run every night at 3:45 AM New York time and
// each night's result is kept. NightlyLine is the one-line summary on the Overview; NightlyPanel is the history on
// Reports. Both only read; the nightly job is the only thing that runs and saves the checks.
import { useCallback } from "react";
import { Alert, Box, Typography } from "@mui/material";
import { DataTable, StatusChip, formatCents, tokens, type Column } from "../ui";
import { useLoad } from "../shared/useLoad";
import { ErrorState, LoadingState } from "../shared/states";
import { Panel } from "../shared/Panel";
import { formatDate, formatDateTime } from "../shared/dates";
import { ledgerApi } from "./ledgerApi";
import type { NightlyChecks, NightlyRun } from "./types";

const RESULT: Record<NightlyRun["result"], { label: string; tone: "ok" | "bad" }> = {
  passed: { label: "Passed", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  error: { label: "Could not run", tone: "bad" },
};

const failingNames = (r: NightlyRun) => r.checks.filter((c) => !c.ok).map((c) => c.name);

/** What the latest night says, in one sentence, and how serious it is. Null before the first night. */
export const nightlySummary = (n: NightlyChecks): { tone: "ok" | "warn" | "bad"; text: string } | null => {
  const l = n.latest;
  if (!l) return null;
  if (n.stale) return { tone: "warn", text: `The nightly check hasn't run since ${formatDate(l.runDate)}. The job may have stopped; the server log says why.` };
  const earlier = n.failingSince && n.failingSince !== l.runDate ? formatDate(n.failingSince) : null;
  if (l.result === "passed") return { tone: "ok", text: `Nightly check ${formatDate(l.runDate)}: all ${l.checks.length} checks passed.` };
  if (l.result === "error")
    return { tone: "bad", text: `Nightly check ${formatDate(l.runDate)} could not run: ${l.errorMessage ?? "unknown error"}.${earlier ? ` Not passing since ${earlier}.` : ""}` };
  const names = failingNames(l);
  return { tone: "bad", text: `Nightly check ${formatDate(l.runDate)}: ${names.length} ${names.length === 1 ? "check" : "checks"} failing${earlier ? ` since ${earlier}` : ""}: ${names.join("; ")}.` };
};

/** One line under the Overview's figures, only when the latest night needs attention (Reports has every night). */
export function NightlyLine() {
  const loader = useCallback(() => ledgerApi.nightlyChecks(1), []);
  const nightly = useLoad(loader);
  const s = nightly.data ? nightlySummary(nightly.data) : null;
  if (!s || s.tone === "ok") return null;
  return (
    <Typography variant="body2" data-testid="nightly-summary" sx={{ mt: 0.5, color: tokens.tone[s.tone].fg }}>
      {s.text} See Reports.
    </Typography>
  );
}

const seconds = (ms: number) => (ms < 100 ? "under 0.1 s" : `${(ms / 1000).toFixed(1)} s`);

export function NightlyPanel() {
  const loader = useCallback(() => ledgerApi.nightlyChecks(30), []);
  const nightly = useLoad(loader);
  const n = nightly.data;
  const s = n ? nightlySummary(n) : null;
  const columns: Column<NightlyRun>[] = [
    { key: "night", label: "Night", render: (r) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDate(r.runDate)}</Box> },
    { key: "result", label: "Result", render: (r) => <StatusChip tone={RESULT[r.result].tone} label={RESULT[r.result].label} /> },
    {
      key: "what",
      label: "Failing",
      render: (r) => (
        <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
          {r.result === "error" ? (
            r.errorMessage
          ) : r.result === "failed" ? (
            r.checks
              .filter((c) => !c.ok)
              .map((c) => (
                <Box key={c.key}>
                  <Typography variant="body2">{c.name}</Typography>
                  <Typography variant="caption" sx={{ color: tokens.color.muted }}>
                    {c.detail}
                  </Typography>
                </Box>
              ))
          ) : (
            "—"
          )}
        </Box>
      ),
    },
    {
      key: "waiting",
      label: "Total changed, waiting",
      align: "right",
      render: (r) =>
        r.waitingCount ? (
          <Box component="span" title={r.waiting.map((w) => `${w.invoiceNumber} ${formatCents(w.differenceCents, { showPlus: true })}`).join(", ")}>
            {r.waitingCount}
          </Box>
        ) : (
          "—"
        ),
    },
    { key: "ran", label: "Ran at", render: (r) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDateTime(r.ranAt)}</Box> },
    { key: "took", label: "Took", align: "right", render: (r) => seconds(r.durationMs) },
  ];
  return (
    <Panel title="Nightly checks" subtitle="The same checks, run every night at 3:45 AM New York time. Each night's result is kept here." flush>
      <Box sx={{ p: 1.5 }}>
        {nightly.error && !n ? (
          <ErrorState error={nightly.error} onRetry={nightly.reload} title="The nightly results could not be loaded." />
        ) : !n ? (
          <LoadingState label="Loading the nightly results" />
        ) : !n.latest ? (
          <Typography variant="body2" sx={{ color: tokens.color.muted }} data-testid="nightly-empty">
            No nightly result yet. The checks start running at night once an invoice has a payment schedule.
          </Typography>
        ) : (
          <>
            {s && (
              <Alert severity={s.tone === "ok" ? "success" : s.tone === "warn" ? "warning" : "error"} sx={{ mb: 1.5 }} data-testid="nightly-panel-summary">
                {s.text}
              </Alert>
            )}
            <DataTable caption="Nightly checks" rows={n.runs} rowKey={(r) => r.id} columns={columns} />
          </>
        )}
      </Box>
    </Panel>
  );
}
