// Shipping (Dec 17): the invoices of those who ship for us (drivers, shipping companies), apart from the vendors'
// invoices: what is owed and paid, and which invoices each one shipped. Shipping a vendor charges on its own invoice
// isn't here: it is part of that invoice.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import { Box, Button, Link, Typography } from "@mui/material";
import PaymentsIcon from "@mui/icons-material/Payments";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, FilterBar, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../../ui";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { SectionHeader } from "../../shared/Panel";
import { SelectField } from "../../shared/fields";
import { Pager } from "../../shared/Pager";
import { vendorApi } from "../../vendors/vendorApi";
import { ledgerApi } from "../ledgerApi";
import { SHIPPING_VIEWS, invoiceStatus, methodLabel } from "../format";
import { boxNotes, shippingDueCell } from "../dueWords";
import { VendorPicker, type VendorOption } from "../VendorPicker";
import { useAuthority } from "../authority";
import { useEntryStatus } from "../entry/useEntryStatus";
import { PaymentDrawer } from "../drawers/PaymentDrawer";
import type { InvoiceListItem } from "../types";
import { AddShippingDrawer } from "./AddShippingDrawer";
import { LinkInvoicesDrawer } from "./LinkInvoicesDrawer";
import { InvoiceLinks } from "./ShippingPanels";

const PAGE_SIZE = 50;

export default function ShippingList() {
  const access = usePurchasingAccess();
  const authority = useAuthority();
  const entry = useEntryStatus();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = SHIPPING_VIEWS.find((v) => v.value === params.get("view")) ?? SHIPPING_VIEWS[0];
  const q = params.get("q") ?? "";
  const vendorId = Number(params.get("vendorId")) || null;
  const removed = params.get("removed") === "only";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [search, setSearch] = useState(q);
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [adding, setAdding] = useState(false);
  const [paying, setPaying] = useState(false);
  const [linking, setLinking] = useState<InvoiceListItem | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);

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

  // A shipper in the address (from its vendor page) is shown by name.
  useEffect(() => {
    if (!vendorId) {
      setVendor(null);
      return undefined;
    }
    if (vendor?.id === vendorId) return undefined;
    let alive = true;
    const unnamed = { id: vendorId, name: `Vendor ${vendorId}`, vendorCode: "" };
    if (access.read("vendors")) {
      vendorApi.get(vendorId).then(
        (v) => alive && setVendor({ id: v.id, name: v.name, vendorCode: v.vendorCode }),
        () => alive && setVendor(unnamed)
      );
    } else setVendor(unnamed);
    return () => {
      alive = false;
    };
  }, [vendorId, vendor?.id, access]);

  const loader = useCallback(
    () =>
      ledgerApi.invoices({
        shipping: "only",
        due: view.due,
        status: view.status,
        linked: view.value === "not_linked" ? "no" : undefined,
        q: q || undefined,
        vendorId: vendorId ?? undefined,
        archived: removed ? "only" : undefined,
        sort: view.due ? "dueDate" : "orderDate",
        direction: view.due ? "asc" : "desc",
        page,
        pageSize: PAGE_SIZE,
      }),
    [view, q, vendorId, removed, page]
  );
  const list = useLoad(loader);
  const data = list.data;
  const asOf = data?.asOf ?? "";
  const canPay = access.write("payments") && access.can("payments", "record");
  const canPayNow = canPay && authority.owner("payments.record") !== "legacy";
  const canLink = entry.canEdit;

  const columns: Column<InvoiceListItem>[] = useMemo(
    () => [
      {
        key: "inv",
        label: "Shipping invoice",
        render: (i) => (
          <Box sx={{ minWidth: 130 }}>
            <Link component={RouterLink} to={`/purchasing/shipping/${i.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
              {i.invoiceNumber}
            </Link>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {i.vendorName ?? "—"}
            </Typography>
          </Box>
        ),
      },
      {
        key: "for",
        label: "Invoices it shipped",
        render: (i) => {
          const links = i.shippingFor ?? [];
          if (links.length) {
            return (
              <Box sx={{ minWidth: 130 }} onClick={(e) => e.stopPropagation()}>
                <InvoiceLinks items={links} amounts={links.length > 1} stacked />
              </Box>
            );
          }
          return (
            <Box sx={{ minWidth: 130, color: tokens.color.muted }}>
              Not linked
              {canLink && !i.isArchived && (
                <Button
                  size="small"
                  sx={{ display: "block", p: 0, minWidth: 0 }}
                  aria-label={`Link invoices to ${i.invoiceNumber}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setLinking(i);
                    setLinkOpen(true);
                  }}
                >
                  Link invoices
                </Button>
              )}
            </Box>
          );
        },
      },
      {
        key: "total",
        label: "Amount",
        align: "right",
        render: (i) => (
          <Box>
            {formatCents(i.totalCents)}
            {i.appliedCents > 0 && (i.openCents ?? 0) > 0 && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                {formatCents(i.openCents ?? 0)} open
              </Typography>
            )}
          </Box>
        ),
      },
      {
        key: "due",
        label: "Due",
        render: (i) => {
          const cell = shippingDueCell(i, asOf, methodLabel);
          return <Box sx={{ whiteSpace: "nowrap", color: cell.late ? tokens.tone.bad.fg : cell.open ? undefined : tokens.color.muted }}>{cell.text}</Box>;
        },
      },
      {
        key: "status",
        label: "Status",
        render: (i) => (i.isArchived ? <StatusChip tone="neutral" label="Removed" /> : <StatusChip {...invoiceStatus[i.status]} />),
      },
    ],
    [asOf, canLink]
  );
  const summary = data?.summary;
  const notes = summary && boxNotes(summary, asOf);
  const openView = (value: string) => () => setParam({ view: value });

  return (
    <Box>
      <SectionHeader
        title="Shipping"
        actions={
          (canPayNow || entry.canEdit) && (
            <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
              {canPayNow && (
                <Button variant="outlined" startIcon={<PaymentsIcon />} onClick={() => setPaying(true)}>
                  Record payment
                </Button>
              )}
              {entry.canEdit && (
                <Button variant="contained" startIcon={<AddIcon />} onClick={() => setAdding(true)}>
                  New shipping invoice
                </Button>
              )}
            </Box>
          )
        }
      />
      {summary && notes && (
        <Box sx={{ mb: 2 }}>
          <KpiRow>
            <KpiTile label="Open" value={formatCents(summary.openCents)} note={notes.open} onClick={openView("open")} />
            <KpiTile label="Due now" value={formatCents(summary.dueNowCents)} tone={summary.lateCents > 0 ? "bad" : summary.dueNowCents > 0 ? "warn" : undefined} note={notes.now} onClick={openView("due_now")} />
            <KpiTile label="Next 7 days" value={formatCents(summary.next7Cents)} note={notes.next7} onClick={openView("next7")} />
            <KpiTile label="Later" value={formatCents(summary.laterCents)} note={notes.later} onClick={openView("later")} />
          </KpiRow>
        </Box>
      )}
      <FilterBar
        views={SHIPPING_VIEWS.filter((v) => !v.box || v === view).map((v) => ({ key: v.value || "all", label: v.label }))}
        view={view.value || "all"}
        onViewChange={(key) => setParam({ view: key === "all" ? "" : key })}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search shipper or invoice number"
      />
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, mt: 1.5, mb: 1.5 }}>
        <Box sx={{ width: { xs: "100%", sm: 280 } }}>
          <VendorPicker
            value={vendor}
            onChange={(v) => {
              setVendor(v);
              setParam({ vendorId: v ? String(v.id) : "" });
            }}
            label="Shipper"
            includeInactive
          />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 190 } }}>
          <SelectField
            label="Removed"
            value={removed ? "only" : "no"}
            onChange={(v) => setParam({ removed: v === "only" ? "only" : "" })}
            options={[
              { value: "no", label: "Hide removed" },
              { value: "only", label: "Only removed" },
            ]}
          />
        </Box>
      </Box>
      {list.error && !data ? (
        <ErrorState error={list.error} onRetry={list.reload} title="The shipping invoices could not be loaded." />
      ) : (
        <>
          {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
          <DataTable
            caption="Shipping invoices"
            rows={data?.items ?? []}
            columns={columns}
            rowKey={(i) => i.invoiceId}
            loading={list.loading && !data}
            onRowClick={(i) => navigate(`/purchasing/shipping/${i.invoiceId}`)}
            empty={q || vendorId || view.value || removed ? "No shipping invoices match." : "No shipping invoices yet."}
          />
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
        </>
      )}
      <AddShippingDrawer open={adding} invoice={null} canPay={canPayNow} onClose={() => setAdding(false)} onSaved={() => list.reload()} />
      <PaymentDrawer open={paying} preset={vendor ? { vendor, method: "zelle" } : null} onClose={() => setPaying(false)} onSaved={() => list.reload()} />
      <LinkInvoicesDrawer
        open={linkOpen}
        bill={linking && { billId: linking.invoiceId, billNumber: linking.invoiceNumber, vendorName: linking.vendorName, totalCents: linking.totalCents, links: linking.shippingFor ?? [] }}
        onClose={() => setLinkOpen(false)}
        onSaved={() => list.reload()}
      />
    </Box>
  );
}
