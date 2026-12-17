// Invoices: every Invoice Tracker invoice with what the ledger says about it (paid, open, on hold, next due).
// Schedules, payments and holds are recorded here. Invoices are entered in the Invoice Tracker, and also here once
// Release 4's opening step has run ("New invoice"); both screens use the same rules.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import { Box, Button, Link, Typography } from "@mui/material";
import PaymentsIcon from "@mui/icons-material/Payments";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, FilterBar, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { HiddenSearchLine, OldDataHiddenNote, OldTag } from "../shared/oldData";
import { ErrorState } from "../shared/states";
import { SectionHeader } from "../shared/Panel";
import { SelectField } from "../shared/fields";
import { Pager } from "../shared/Pager";
import { formatDate } from "../shared/dates";
import { vendorApi } from "../vendors/vendorApi";
import { ledgerApi, type GoodsFilter } from "./ledgerApi";
import { GOODS_FILTERS, INVOICE_VIEWS, arrivalStatus, invoiceStatus } from "./format";
import { boxNotes, comingUpCell, dueNowCell, paidWords, type DueCell } from "./dueWords";
import { VendorPicker, type VendorOption } from "./VendorPicker";
import { PaymentDrawer } from "./drawers/PaymentDrawer";
import { NotMovedBanner } from "./LedgerNotice";
import type { InvoiceListItem } from "./types";
import { useEntryStatus } from "./entry/useEntryStatus";
import { InvoiceFormDrawer } from "./entry/InvoiceFormDrawer";

const SORTS = [
  { value: "orderDate.desc", label: "Newest orders first" },
  { value: "dueDate.asc", label: "Due soonest first" },
  { value: "open.desc", label: "Most open first" },
  { value: "invoiceNumber.asc", label: "Invoice number" },
  { value: "vendor.asc", label: "Vendor, A to Z" },
];
const PAGE_SIZE = 50;

/** An amount with short lines under it (Due now, Coming up); a dash when there is nothing. */
function DueAmount({ cell, strong = false }: { cell: DueCell | null; strong?: boolean }) {
  if (!cell) return <>—</>;
  const color = strong ? (cell.late ? tokens.tone.bad.fg : tokens.tone.warn.fg) : undefined;
  return (
    <Box title={cell.title} sx={{ whiteSpace: "nowrap" }}>
      <Box sx={{ fontWeight: strong ? 600 : undefined, color }}>{cell.amount}</Box>
      {cell.lines.map((line) => (
        <Typography key={line} variant="caption" sx={{ display: "block", color: color ?? tokens.color.muted }}>
          {line}
        </Typography>
      ))}
    </Box>
  );
}

export default function InvoiceList() {
  const access = usePurchasingAccess();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const viewDef = INVOICE_VIEWS.find((v) => v.value === params.get("view")) ?? INVOICE_VIEWS[0];
  const view = viewDef.value;
  const q = params.get("q") ?? "";
  const vendorId = Number(params.get("vendorId")) || null;
  const archived = (["include", "only"].includes(params.get("archived") ?? "") ? params.get("archived") : "exclude") as "include" | "exclude" | "only";
  const goods = (GOODS_FILTERS.some((g) => g.value === params.get("goods")) ? params.get("goods") : "") as "" | GoodsFilter;
  // The due views start with what is due soonest; a sort someone picks stays.
  const defaultSort = viewDef.due ? "dueDate.asc" : "orderDate.desc";
  const sort = SORTS.some((s) => s.value === params.get("sort")) ? (params.get("sort") as string) : defaultSort;
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [search, setSearch] = useState(q);
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [paying, setPaying] = useState(false);
  const [adding, setAdding] = useState(false);
  const entry = useEntryStatus();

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

  // A vendor in the address (from a vendor page) is shown by name.
  useEffect(() => {
    if (!vendorId) {
      setVendor(null);
      return undefined;
    }
    if (vendor?.id === vendorId) return undefined;
    let alive = true;
    if (access.read("vendors")) {
      vendorApi.get(vendorId).then(
        (v) => alive && setVendor({ id: v.id, name: v.name, vendorCode: v.vendorCode }),
        () => alive && setVendor({ id: vendorId, name: `Vendor ${vendorId}`, vendorCode: "" })
      );
    } else setVendor({ id: vendorId, name: `Vendor ${vendorId}`, vendorCode: "" });
    return () => {
      alive = false;
    };
  }, [vendorId, vendor?.id, access]);

  const [sortKey, direction] = sort.split(".") as [string, "asc" | "desc"];
  const loader = useCallback(
    () =>
      ledgerApi.invoices({
        status: view && !viewDef.due && view !== "overdue" && view !== "totals_to_check" ? view : undefined,
        due: viewDef.due,
        overdue: view === "overdue" ? "true" : undefined,
        totals: view === "totals_to_check" ? "to_check" : undefined,
        q: q || undefined,
        vendorId: vendorId ?? undefined,
        archived,
        goods: goods || undefined,
        sort: sortKey,
        direction,
        page,
        pageSize: PAGE_SIZE,
      }),
    [view, viewDef.due, q, vendorId, archived, goods, sortKey, direction, page]
  );
  const list = useLoad(loader);
  const data = list.data;
  const asOf = data?.asOf ?? "";
  const canPay = access.write("payments") && access.can("payments", "record");

  const columns: Column<InvoiceListItem>[] = useMemo(
    () => [
      {
        key: "inv",
        label: "Invoice",
        render: (i) => (
          <Box sx={{ minWidth: 110 }}>
            <Link component={RouterLink} to={`/purchasing/invoices/${i.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
              {i.invoiceNumber}
            </Link>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {i.shippingFor ? `Shipping for ${i.shippingFor.map((f) => f.invoiceNumber).join(", ")}` : `Ordered ${formatDate(i.orderDate)}`}
            </Typography>
          </Box>
        ),
      },
      { key: "vendor", label: "Vendor", render: (i) => <Box sx={{ minWidth: 120 }}>{i.vendorName ?? "—"}</Box> },
      {
        key: "total",
        label: "Total",
        align: "right",
        render: (i) => (
          <Box>
            {formatCents(i.totalCents)}
            {i.appliedCents > 0 && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                {paidWords(i)}
              </Typography>
            )}
          </Box>
        ),
      },
      {
        key: "open",
        label: "Open",
        align: "right",
        render: (i) =>
          i.openCents === null ? (
            "—"
          ) : (
            <Box>
              <Box sx={{ fontWeight: 600 }}>{formatCents(i.openCents)}</Box>
              {i.heldCents > 0 && (
                <Typography variant="caption" sx={{ color: tokens.tone.warn.fg, display: "block", whiteSpace: "nowrap" }}>
                  {formatCents(i.heldCents)} on hold
                </Typography>
              )}
            </Box>
          ),
      },
      { key: "now", label: "Due now", align: "right", render: (i) => <DueAmount cell={dueNowCell(i.due, asOf)} strong /> },
      { key: "next", label: "Coming up", align: "right", render: (i) => <DueAmount cell={comingUpCell(i.due, asOf)} /> },
      {
        key: "status",
        label: "Status",
        render: (i) => {
          const arrival = arrivalStatus(i, formatDate(i.receivedDate));
          return (
            <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
              <StatusChip {...invoiceStatus[i.status]} />
              {arrival && <StatusChip {...arrival} />}
              {i.needsResync && !i.isArchived && <StatusChip tone="warn" label="Total changed" title="The total changed after the schedule was set. Open the invoice to decide whether the difference is owed." />}
              {i.totalsToCheck && (
                <StatusChip tone="warn" label="Totals to check" title="The items don't add up to the bill's total, and the shipment is received and checked. Open the invoice to check it." />
              )}
              {i.balanceUnconfirmed && <StatusChip tone="neutral" label="Balance unconfirmed" />}
              {i.isArchived && <StatusChip tone="neutral" label="Archived" />}
              {i.old && <OldTag />}
            </Box>
          );
        },
      },
    ],
    [asOf]
  );
  const summary = data?.summary;
  const notes = summary && boxNotes(summary, asOf);
  const openView = (value: string) => () => setParam({ view: value });

  return (
    <Box>
      <SectionHeader
        title="Invoices"
        description={
          entry.open
            ? "What is paid, open, on hold and due, from the ledger. Invoices are added here or in the Invoice Tracker."
            : "Invoices are entered in the Invoice Tracker. Here you see what is paid, open, on hold and due, from the ledger."
        }
        actions={
          (canPay || entry.canCreate) && (
            <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
              {entry.canCreate && (
                <Button variant={canPay ? "outlined" : "contained"} startIcon={<AddIcon />} onClick={() => setAdding(true)}>
                  New invoice
                </Button>
              )}
              {canPay && (
                <Button variant="contained" startIcon={<PaymentsIcon />} onClick={() => setPaying(true)}>
                  Record payment
                </Button>
              )}
            </Box>
          )
        }
      />
      {canPay && <NotMovedBanner writeType="payments.record" />}
      {data?.oldData?.hidden && (
        <Box sx={{ mb: 1.5 }}>
          <OldDataHiddenNote oldData={data.oldData} />
        </Box>
      )}
      {summary && notes && (
        <Box sx={{ mb: 2 }}>
          <KpiRow>
            <KpiTile label="Open" value={formatCents(summary.openCents)} note={notes.open} onClick={openView("open")} />
            <KpiTile label="Due now" value={formatCents(summary.dueNowCents)} tone={summary.lateCents > 0 ? "bad" : summary.dueNowCents > 0 ? "warn" : undefined} note={notes.now} onClick={openView("due_now")} />
            <KpiTile label="Next 7 days" value={formatCents(summary.next7Cents)} note={notes.next7} onClick={openView("next7")} />
            <KpiTile label="Later" value={formatCents(summary.laterCents)} note={notes.later} onClick={openView("later")} />
            <KpiTile label="On hold" value={formatCents(summary.heldCents)} tone={summary.heldCents > 0 ? "warn" : undefined} note="Kept from being paid" onClick={openView("on_hold")} />
          </KpiRow>
        </Box>
      )}
      <FilterBar
        views={INVOICE_VIEWS.filter((v) => !v.box || v.value === view).map((v) => ({ key: v.value || "all", label: v.label }))}
        view={view || "all"}
        onViewChange={(key) => setParam({ view: key === "all" ? "" : key })}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search invoice number or vendor"
      />
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, mt: 1.5, mb: 1.5 }}>
        <Box sx={{ width: { xs: "100%", sm: 280 } }}>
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
        <Box sx={{ width: { xs: "100%", sm: 200 } }}>
          <SelectField label="Goods" value={goods} onChange={(v) => setParam({ goods: v })} options={GOODS_FILTERS} />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 190 } }}>
          <SelectField
            label="Archived"
            value={archived}
            onChange={(v) => setParam({ archived: v === "exclude" ? "" : v })}
            options={[
              { value: "exclude", label: "Hide archived" },
              { value: "include", label: "Include archived" },
              { value: "only", label: "Only archived" },
            ]}
          />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 200 } }}>
          <SelectField label="Sort" value={sort} onChange={(v) => setParam({ sort: v === defaultSort ? "" : v })} options={SORTS} />
        </Box>
      </Box>
      {list.error && !data ? (
        <ErrorState error={list.error} onRetry={list.reload} title="The invoice list could not be loaded." />
      ) : (
        <>
          {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
          <DataTable
            caption="Invoices"
            rows={data?.items ?? []}
            columns={columns}
            rowKey={(i) => i.invoiceId}
            loading={list.loading && !data}
            onRowClick={(i) => navigate(`/purchasing/invoices/${i.invoiceId}`)}
            empty={q || vendorId || view || goods ? "No invoices match. Clear the search or filters, or pick another view." : entry.open ? "No invoices yet. Add one with New invoice." : "No invoices yet. Invoices entered in the Invoice Tracker appear here."}
          />
          <HiddenSearchLine count={data?.hiddenOld} oldData={data?.oldData} />
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
        </>
      )}
      <PaymentDrawer open={paying} preset={vendor ? { vendor } : null} onClose={() => setPaying(false)} onSaved={() => list.reload()} />
      {entry.canCreate && (
        <InvoiceFormDrawer open={adding} target={{ kind: "new" }} onClose={() => setAdding(false)} onSaved={(inv) => navigate(`/purchasing/invoices/${inv.id}`)} />
      )}
    </Box>
  );
}
