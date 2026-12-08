// Differences (decision R5-6): received lines whose received quantity differs from the invoice, newest first, with
// how many lines each reason has. Read only: nothing here changes an invoice or a vendor balance. The value of a
// difference shows only to people who may see costs.
import { useCallback, useMemo, useState } from "react";
import { Link as RouterLink, useSearchParams } from "react-router-dom";
import { Box, Button, Link, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { DataTable, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../ui";
import { useLoad } from "../shared/useLoad";
import { OldDataHiddenNote, OldTag } from "../shared/oldData";
import { ErrorState } from "../shared/states";
import { SectionHeader } from "../shared/Panel";
import { DateInput, SelectField } from "../shared/fields";
import { Pager } from "../shared/Pager";
import { formatLocalDate } from "../shared/dates";
import { usePurchasingAccess } from "../context";
import { VendorPicker, type VendorOption } from "../ledger/VendorPicker";
import { receivingApi, type DifferenceItem } from "./receivingApi";
import { REASONS, differenceText, reasonLabel } from "./format";

const PAGE_SIZE = 50;
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

export default function DifferencesList() {
  const access = usePurchasingAccess();
  const [params, setParams] = useSearchParams();
  const reason = params.get("reason") ?? "";
  const from = isDate(params.get("from") ?? "") ? (params.get("from") as string) : "";
  const to = isDate(params.get("to") ?? "") ? (params.get("to") as string) : "";
  const vendorId = Number(params.get("vendorId")) || null;
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [vendor, setVendor] = useState<VendorOption | null>(null);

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

  const loader = useCallback(
    () => receivingApi.differences({ reason: reason || undefined, from: from || undefined, to: to || undefined, vendorId: vendorId ?? undefined, page, pageSize: PAGE_SIZE }),
    [reason, from, to, vendorId, page]
  );
  const list = useLoad(loader);
  const data = list.data;
  const showValues = Boolean(data?.items.some((i) => i.differenceValueCents !== undefined));

  const columns: Column<DifferenceItem>[] = useMemo(() => {
    const cols: Column<DifferenceItem>[] = [
      {
        key: "inv",
        label: "Invoice",
        render: (i) => (
          <Box sx={{ minWidth: 110 }}>
            <Link component={RouterLink} to={`/purchasing/receiving/${i.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }}>
              {i.invoiceNumber}
            </Link>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {i.vendorName ?? "—"}
            </Typography>
            {i.old && <OldTag />}
          </Box>
        ),
      },
      {
        key: "item",
        label: "Item",
        render: (i) => (
          <Box sx={{ minWidth: 150 }}>
            {i.sku}
            {i.addedLater && (
              <Box component="span" sx={{ ml: 0.5 }}>
                <StatusChip tone="neutral" label="Added later" />
              </Box>
            )}
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {i.itemName}
            </Typography>
          </Box>
        ),
      },
      { key: "expected", label: "On invoice", align: "right", render: (i) => i.expectedQty },
      { key: "received", label: "Received", align: "right", render: (i) => i.receivedQty },
      {
        key: "diff",
        label: "Difference",
        align: "right",
        render: (i) => <Box sx={{ fontWeight: 600, color: i.difference < 0 ? tokens.tone.bad.fg : tokens.tone.warn.fg }}>{differenceText(i.difference)}</Box>,
      },
      { key: "reason", label: "Reason", render: (i) => reasonLabel(i.reason) },
      {
        key: "when",
        label: "Received on",
        render: (i) => (
          <Box sx={{ whiteSpace: "nowrap" }}>
            {formatLocalDate(i.receivedAt)}
            {i.receivedByName && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                by {i.receivedByName}
              </Typography>
            )}
          </Box>
        ),
      },
    ];
    if (showValues) {
      cols.push({
        key: "value",
        label: "Value",
        align: "right",
        render: (i) => (i.differenceValueCents === undefined ? "—" : formatCents(i.differenceValueCents, { showPlus: true })),
      });
    }
    return cols;
  }, [showValues]);

  const shortUnits = (data?.byReason ?? []).reduce((s, r) => s + r.unitsShort, 0);
  const overUnits = (data?.byReason ?? []).reduce((s, r) => s + r.unitsOver, 0);
  const anyFilter = Boolean(reason || from || to || vendorId);

  return (
    <Box>
      <Button component={RouterLink} to="/purchasing/receiving" startIcon={<ArrowBackIcon />} size="small" sx={{ mb: 1 }}>
        Receiving
      </Button>
      <SectionHeader
        title="Differences"
        description="Received lines where what arrived differs from the invoice, with the reason given when they were counted. Read only: a claim or a credit from the vendor is recorded on the invoice."
      />
      {data?.oldData?.hidden && (
        <Box sx={{ mb: 1.5 }}>
          <OldDataHiddenNote oldData={data.oldData} />
        </Box>
      )}
      {data && (
        <Box sx={{ mb: 2 }}>
          <KpiRow>
            <KpiTile label="Lines" value={String(data.total)} note={anyFilter ? "Matching the filters" : "All received lines with a difference"} />
            <KpiTile label="Units short" value={String(shortUnits)} tone={shortUnits > 0 ? "bad" : undefined} note="Fewer than invoiced" />
            <KpiTile label="Units over" value={String(overUnits)} tone={overUnits > 0 ? "warn" : undefined} note="More than invoiced" />
          </KpiRow>
          {data.byReason.length > 0 && (
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.75, mt: 1.5 }} aria-label="Lines by reason">
              {data.byReason.map((r) => (
                <StatusChip key={r.reason} tone="neutral" label={`${reasonLabel(r.reason)}: ${r.lines}`} />
              ))}
            </Box>
          )}
        </Box>
      )}
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, mb: 1.5 }}>
        {access.read("vendors") && (
          <Box sx={{ width: { xs: "100%", sm: 260 } }}>
            <VendorPicker
              value={vendor}
              onChange={(v) => {
                setVendor(v);
                setParam({ vendorId: v ? String(v.id) : "" });
              }}
              label="Vendor"
              includeInactive
            />
          </Box>
        )}
        <Box sx={{ width: { xs: "100%", sm: 190 } }}>
          <SelectField label="Reason" value={reason} onChange={(v) => setParam({ reason: v })} options={REASONS} emptyLabel="Any reason" />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 170 } }}>
          <DateInput label="Received from" value={from} onChange={(v) => setParam({ from: v })} />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 170 } }}>
          <DateInput label="Received to" value={to} onChange={(v) => setParam({ to: v })} />
        </Box>
      </Box>
      {list.error && !data ? (
        <ErrorState error={list.error} onRetry={list.reload} title="The differences could not be loaded." />
      ) : (
        <>
          {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
          <DataTable
            caption="Received lines that differ from the invoice"
            rows={data?.items ?? []}
            columns={columns}
            rowKey={(i) => i.rowId}
            loading={list.loading && !data}
            empty={anyFilter ? "No differences match. Clear the filters." : "No received line differs from its invoice."}
          />
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
        </>
      )}
    </Box>
  );
}
