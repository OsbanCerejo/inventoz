// Returns (docs/returns/RETURNS-PLAN.md): the scan station, boxes waiting to be opened, the hold shelf and search.
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Alert, Badge, Box, CircularProgress, Paper, Stack, Tab, Tabs, Typography } from "@mui/material";
import { returnsApi, type Summary } from "./api";
import { ErrorNote } from "./parts";
import { useMeta } from "./logic";
import { ReceiveTab } from "./ReceiveTab";
import { HoldShelfTab, SearchTab, WaitingTab } from "./ReturnsLists";

type TabKey = "receive" | "waiting" | "hold" | "search";

const ReturnsPage = () => {
  const { meta, error } = useMeta();
  const [params, setParams] = useSearchParams();
  const [summary, setSummary] = useState<Summary | null>(null);

  const loadSummary = useCallback(() => {
    returnsApi
      .summary()
      .then(setSummary)
      .catch(() => setSummary(null));
  }, []);
  useEffect(() => {
    loadSummary();
  }, [loadSummary]);

  if (error) {
    return (
      <Box sx={{ p: 3 }}>
        <ErrorNote error={error} />
      </Box>
    );
  }
  if (!meta) {
    return (
      <Box sx={{ p: 6, textAlign: "center" }}>
        <CircularProgress />
      </Box>
    );
  }

  const tabs: { key: TabKey; label: string; count?: number }[] = [
    ...(meta.can.receive ? [{ key: "receive" as TabKey, label: "Receive" }] : []),
    { key: "waiting", label: "Waiting to open", count: summary?.waiting },
    { key: "hold", label: "Hold shelf", count: summary?.heldUnits },
    { key: "search", label: "Search" },
  ];
  const fallback: TabKey = meta.can.receive ? "receive" : meta.can.decide ? "hold" : "search";
  const asked = params.get("tab") as TabKey | null;
  const tab: TabKey = asked && tabs.some((t) => t.key === asked) ? asked : fallback;

  return (
    <Box sx={{ p: { xs: 1.5, md: 3 } }}>
      <Stack direction={{ xs: "column", sm: "row" }} justifyContent="space-between" alignItems={{ sm: "center" }} sx={{ mb: 2 }} spacing={1}>
        <Box>
          <Typography variant="h4" fontWeight={700}>
            Returns
          </Typography>
          <Typography color="text.secondary">Every box that comes back: what was in it, its condition, and where each item went.</Typography>
        </Box>
        {summary && (
          <Paper variant="outlined" sx={{ px: 2, py: 1 }} data-testid="returns-summary">
            <Typography variant="body2">
              Waiting to open: <b>{summary.waiting}</b> · Being checked: <b>{summary.beingChecked}</b> · On the hold shelf: <b>{summary.heldUnits}</b>
            </Typography>
          </Paper>
        )}
      </Stack>
      {!meta.can.receive && !meta.can.decide && <Alert severity="info" sx={{ mb: 2 }}>You can look up returns. Receiving and deciding need their own permission.</Alert>}
      <Tabs value={tab} onChange={(_, v: TabKey) => setParams({ tab: v })} sx={{ mb: 2, borderBottom: 1, borderColor: "divider" }} variant="scrollable">
        {tabs.map((t) => (
          <Tab
            key={t.key}
            value={t.key}
            data-testid={`returns-tab-${t.key}`}
            label={
              t.count ? (
                <Badge color={t.key === "hold" ? "warning" : "primary"} badgeContent={t.count} max={999} sx={{ "& .MuiBadge-badge": { right: -14 } }}>
                  {t.label}
                </Badge>
              ) : (
                t.label
              )
            }
            sx={{ pr: t.count ? 3.5 : undefined }}
          />
        ))}
      </Tabs>
      {tab === "receive" && <ReceiveTab meta={meta} onCountsChanged={loadSummary} />}
      {tab === "waiting" && <WaitingTab />}
      {tab === "hold" && <HoldShelfTab meta={meta} onCountsChanged={loadSummary} />}
      {tab === "search" && <SearchTab meta={meta} />}
    </Box>
  );
};

export default ReturnsPage;
