// Receiving: the invoices to receive, in four lists (ready, partly received, not ready yet, received). Before the
// receiving opening the lists only show what the Invoice Tracker is receiving; receiving itself is done there.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import { DataTable, FilterBar, StatusChip, receivingStatus, tokens, type Column } from "../ui";
import { useLoad } from "../shared/useLoad";
import { HiddenSearchLine, OldDataHiddenNote, OldTag } from "../shared/oldData";
import { ErrorState } from "../shared/states";
import { SectionHeader } from "../shared/Panel";
import { Pager } from "../shared/Pager";
import { formatDate, formatLocalDate } from "../shared/dates";
import { receivingApi, type ListStatus, type ReceivingListItem } from "./receivingApi";
import { LIST_VIEWS, notReadyText } from "./format";

const PAGE_SIZE = 50;

export default function ReceivingList() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const status = (LIST_VIEWS.some((v) => v.key === params.get("list")) ? params.get("list") : "ready") as ListStatus;
  const q = params.get("q") ?? "";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [search, setSearch] = useState(q);

  const setParam = useCallback(
    (changes: Record<string, string>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          Object.entries(changes).forEach(([k, v]) => (v ? next.set(k, v) : next.delete(k)));
          if (!("page" in changes)) next.delete("page");
          return next;
        },
        { replace: true }
      );
    },
    [setParams]
  );
  useEffect(() => {
    if (search === q) return undefined;
    const t = window.setTimeout(() => setParam({ q: search.trim() }), 300);
    return () => window.clearTimeout(t);
  }, [search, q, setParam]);

  const statusLoader = useCallback(() => receivingApi.status(), []);
  const access = useLoad(statusLoader);
  const loader = useCallback(() => receivingApi.list({ status, q: q || undefined, page, pageSize: PAGE_SIZE }), [status, q, page]);
  const list = useLoad(loader);
  const data = list.data;
  const view = LIST_VIEWS.find((v) => v.key === status) ?? LIST_VIEWS[0];

  const columns: Column<ReceivingListItem>[] = useMemo(
    () => [
      {
        key: "inv",
        label: "Invoice",
        render: (i) => (
          <Box sx={{ minWidth: 110 }}>
            <Link component={RouterLink} to={`/purchasing/receiving/${i.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
              {i.invoiceNumber}
            </Link>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              Ordered {formatDate(i.orderDate)}
            </Typography>
          </Box>
        ),
      },
      { key: "vendor", label: "Vendor", render: (i) => <Box sx={{ minWidth: 120 }}>{i.vendorName ?? "—"}</Box> },
      { key: "received", label: "Arrived", render: (i) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDate(i.receivedDate)}</Box> },
      {
        key: "progress",
        label: "Lines",
        render: (i) =>
          i.started ? (
            <Box sx={{ whiteSpace: "nowrap" }}>
              {i.receivedLines} of {i.lines} received
              {i.countedLines > 0 && (
                <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                  {i.countedLines} counted, not received
                </Typography>
              )}
            </Box>
          ) : (
            "Not started"
          ),
      },
      { key: "units", label: "Units", align: "right", render: (i) => (i.unitsReceived > 0 ? `${i.unitsReceived} of ${i.unitsOrdered}` : i.unitsOrdered) },
      {
        key: "status",
        label: "Status",
        render: (i) => (
          <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap", maxWidth: 320 }}>
            <StatusChip {...receivingStatus[i.inboundStatus]} />
            {i.recordOnly && <StatusChip tone="neutral" label="Record only" title="Receiving records the items without changing stock." />}
            {i.differenceLines > 0 && <StatusChip tone="warn" label={`${i.differenceLines} with a difference`} />}
            {i.laterLines > 0 && <StatusChip tone="neutral" label={`${i.laterLines} added later`} />}
            {i.old && <OldTag />}
            {i.notReadyReasons.length > 0 && (
              <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
                {notReadyText(i.notReadyReasons)}
              </Typography>
            )}
            {i.completedAt && (
              <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", width: "100%" }}>
                Finished {formatLocalDate(i.completedAt)}
              </Typography>
            )}
          </Box>
        ),
      },
    ],
    []
  );

  return (
    <Box>
      <SectionHeader
        title="Receiving"
        description={
          access.data?.open
            ? "Count what arrived against the invoice, then receive it into stock. The Invoice Tracker receives with the same rules."
            : "What is being received. Receiving is still done in the Invoice Tracker; it moves here with Release 5's opening step."
        }
        actions={
          <Button variant="outlined" component={RouterLink} to="/purchasing/receiving/differences">
            Differences
          </Button>
        }
      />
      {access.data && !access.data.open && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Read only for now: invoices are received in the Invoice Tracker. These pages show their progress.
        </Alert>
      )}
      {data?.oldData?.hidden && (
        <Box sx={{ mb: 1.5 }}>
          <OldDataHiddenNote oldData={data.oldData} />
        </Box>
      )}
      <FilterBar
        views={LIST_VIEWS.map((v) => ({ key: v.key, label: v.label, count: data?.counts?.[v.key] }))}
        view={status}
        onViewChange={(key) => setParam({ list: key === "ready" ? "" : key })}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search invoice number, vendor or SKU"
      />
      <Box sx={{ mt: 1.5 }}>
        {list.error && !data ? (
          <ErrorState error={list.error} onRetry={list.reload} title="The receiving list could not be loaded." />
        ) : (
          <>
            {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
            <DataTable
              caption={view.label}
              rows={data?.items ?? []}
              columns={columns}
              rowKey={(i) => i.invoiceId}
              loading={list.loading && !data}
              onRowClick={(i) => navigate(`/purchasing/receiving/${i.invoiceId}`)}
              empty={q ? "No invoices match. Clear the search or pick another list." : view.empty}
            />
            <HiddenSearchLine count={data?.hiddenOld} oldData={data?.oldData} />
            {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
          </>
        )}
      </Box>
    </Box>
  );
}
