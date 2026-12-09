// Corrections (Release 5.3, decisions SC-1 to SC-6): admins find an invoice, see its lines and correct one entered under
// the wrong SKU. Its own section, not a button on every invoice (SC-1); admins only (SC-2). Every correction is listed
// with who made it, when and why; a wrong one is undone by correcting the line back (SC-6).
import { useCallback, useMemo, useState } from "react";
import { Link as RouterLink, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { DataTable, StatusChip, formatCents, tokens, type Column } from "../ui";
import { useLoad } from "../shared/useLoad";
import { ErrorState, LoadingState } from "../shared/states";
import { Panel, SectionHeader, DetailList } from "../shared/Panel";
import { TextInput } from "../shared/fields";
import { formatDate, formatDateTime } from "../shared/dates";
import { VendorPicker, type VendorOption } from "../ledger/VendorPicker";
import { correctionsApi, type CorrectionInvoiceItem, type CorrectionLine, type CorrectionResult, type RecentCorrection } from "./correctionsApi";
import { CorrectSkuDrawer } from "./CorrectSkuDrawer";
import { statusLabel } from "./words";

const receivedChip = (i: { inboundStatus: string; lineCount: number; receivedCount: number }) => {
  if (i.inboundStatus === "pending") return <StatusChip tone="neutral" label="Nothing received" />;
  if (i.inboundStatus === "done") return <StatusChip tone="ok" label="Received" />;
  return <StatusChip tone="warn" label={`${i.receivedCount} of ${i.lineCount} lines received`} />;
};

const lineTone = { received: "ok", counted: "info", not_counted: "neutral" } as const;

function RecentList({ invoiceId = null, reloadKey }: { invoiceId?: number | null; reloadKey: number }) {
  const loader = useCallback(() => correctionsApi.recent(invoiceId), [invoiceId, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data, error, loading, reload } = useLoad(loader);
  const columns: Column<RecentCorrection>[] = [
    { key: "at", label: "When", render: (c) => formatDateTime(c.at) },
    { key: "who", label: "Who", render: (c) => c.userName ?? "—" },
    ...(invoiceId
      ? []
      : [
          {
            key: "invoice",
            label: "Invoice",
            render: (c: RecentCorrection) =>
              c.invoiceId ? (
                <Link component={RouterLink} to={`/purchasing/corrections/${c.invoiceId}`}>
                  {c.invoiceNumber ?? c.invoiceId}
                </Link>
              ) : (
                "—"
              ),
          },
          { key: "vendor", label: "Vendor", render: (c: RecentCorrection) => c.vendorName ?? "—" },
        ]),
    { key: "change", label: "SKU", render: (c) => `${c.fromSku ?? "?"} → ${c.toSku ?? "?"}` },
    { key: "stock", label: "Stock moved", align: "right", render: (c) => (c.stockMoved > 0 ? c.stockMoved : "None") },
    { key: "reason", label: "Why", render: (c) => c.reason ?? "—" },
  ];
  if (error) return <ErrorState error={error} onRetry={reload} title="The corrections could not be loaded." />;
  return (
    <DataTable
      caption="Corrections"
      rows={data?.corrections ?? []}
      columns={columns}
      rowKey={(c) => c.id}
      loading={loading}
      empty={invoiceId ? "No line of this invoice has been corrected." : "No corrections yet."}
    />
  );
}

function CorrectionsHome() {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [search, setSearch] = useState<{ q: string; vendorId: number | null } | null>(null);
  const loader = useMemo(() => (search ? () => correctionsApi.find(search.q, search.vendorId) : null), [search]);
  const found = useLoad(loader);
  const find = () => setSearch(q.trim() || vendor ? { q: q.trim(), vendorId: vendor?.id ?? null } : null);
  const columns: Column<CorrectionInvoiceItem>[] = [
    {
      key: "number",
      label: "Invoice",
      render: (i) => (
        <Link component={RouterLink} to={`/purchasing/corrections/${i.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
          {i.invoiceNumber}
        </Link>
      ),
    },
    { key: "vendor", label: "Vendor", render: (i) => i.vendorName ?? "—" },
    { key: "order", label: "Order date", render: (i) => formatDate(i.orderDate) },
    { key: "received", label: "Receiving", render: receivedChip },
  ];
  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <SectionHeader
        title="Corrections"
        description="Fix a line entered under the wrong SKU once its invoice's lines are locked (as soon as anything on it is received). The stock, the price history and the receiving records move with it. Admins only; every correction is kept below with its reason."
      />
      <Panel title="Find the invoice">
        <Box
          component="form"
          onSubmit={(e) => {
            e.preventDefault();
            find();
          }}
          sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "1fr", md: "1fr 1fr auto" }, alignItems: "start" }}
        >
          <TextInput label="Invoice number" value={q} onChange={setQ} inputProps={{ "data-testid": "corrections-search", maxLength: 100 }} />
          <VendorPicker value={vendor} onChange={setVendor} label="Vendor (optional)" />
          <Button type="submit" variant="contained" disabled={!q.trim() && !vendor} sx={{ mt: 0.25 }}>
            Find
          </Button>
        </Box>
        {search && (
          <Box sx={{ mt: 2 }}>
            {found.error ? (
              <ErrorState error={found.error} onRetry={found.reload} title="The search could not be done." />
            ) : (
              <DataTable
                caption="Invoices found"
                rows={found.data?.invoices ?? []}
                columns={columns}
                rowKey={(i) => i.invoiceId}
                loading={found.loading}
                onRowClick={(i) => navigate(`/purchasing/corrections/${i.invoiceId}`)}
                empty="No invoice matches. Archived invoices are left out."
              />
            )}
            {found.data?.limited && (
              <Typography variant="caption" sx={{ color: tokens.color.muted }}>
                Only the 25 newest matches are shown. Type more of the number, or choose the vendor.
              </Typography>
            )}
          </Box>
        )}
      </Panel>
      <Panel title="Recent corrections" subtitle="Newest first. A wrong correction is undone by correcting the line back." flush>
        <Box sx={{ p: 1.5 }}>
          <RecentList reloadKey={0} />
        </Box>
      </Panel>
    </Box>
  );
}

function CorrectionInvoicePage() {
  const { invoiceId } = useParams();
  const id = Number(invoiceId);
  const loader = useCallback(() => correctionsApi.invoice(id), [id]);
  const page = useLoad(loader);
  const [correcting, setCorrecting] = useState<CorrectionLine | null>(null);
  const [done, setDone] = useState<CorrectionResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const back = (
    <Button component={RouterLink} to="/purchasing/corrections" startIcon={<ArrowBackIcon />} size="small" sx={{ mb: 1 }}>
      Corrections
    </Button>
  );
  if (page.error && !page.data) return <Box>{back}<ErrorState error={page.error} onRetry={page.reload} title="This invoice could not be loaded." /></Box>;
  if (!page.data) return <LoadingState label="Loading the invoice" />;
  const { invoice, lines, note } = page.data;
  const columns: Column<CorrectionLine>[] = [
    {
      key: "sku",
      label: "SKU",
      render: (l) => (
        <Box>
          <strong>{l.sku}</strong>
          {l.addedLater && <StatusChip tone="neutral" label="Added later" />}
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            {l.productName ?? "No product with this SKU"}
          </Typography>
        </Box>
      ),
    },
    { key: "price", label: "Price", align: "right", render: (l) => (l.unitPriceCents === null ? "—" : formatCents(l.unitPriceCents)) },
    { key: "qty", label: "On invoice", align: "right", render: (l) => l.expectedQty },
    { key: "received", label: "Received", align: "right", render: (l) => (l.receivedQty === null ? "—" : l.receivedQty) },
    { key: "status", label: "Status", render: (l) => <StatusChip tone={lineTone[l.status]} label={statusLabel(l.status)} /> },
    { key: "stock", label: "Put in stock", align: "right", render: (l) => (l.stockQty === null ? "Unknown" : l.stockQty) },
    {
      key: "action",
      label: "",
      render: (l) =>
        l.correctable ? (
          <Button size="small" variant="outlined" onClick={() => setCorrecting(l)} aria-label={`Correct SKU ${l.sku}`}>
            Correct SKU
          </Button>
        ) : (
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", maxWidth: 260 }}>
            {l.whyNot}
          </Typography>
        ),
    },
  ];
  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <Box>{back}</Box>
      <SectionHeader
        title={`Invoice ${invoice.invoiceNumber}`}
        description={invoice.vendorName ?? undefined}
        actions={
          <Button component={RouterLink} to={`/purchasing/invoices/${invoice.invoiceId}`} size="small">
            Open the invoice
          </Button>
        }
      />
      <DetailList
        items={[
          { label: "Order date", value: formatDate(invoice.orderDate) },
          { label: "Received on", value: formatDate(invoice.receivedDate) },
          { label: "Receiving", value: receivedChip({ inboundStatus: invoice.inboundStatus, lineCount: lines.length, receivedCount: lines.filter((l) => l.status === "received").length }) },
          { label: "Stock choice", value: invoice.recordOnly ? "Record only (stock doesn't change)" : "Add to stock" },
        ]}
      />
      {done && (
        <Alert severity="success" onClose={() => setDone(null)} data-testid="correct-done">
          Corrected: {done.fromSku} → {done.toSku}.{" "}
          {done.stockMoved > 0 ? `${done.stockMoved} unit${done.stockMoved === 1 ? "" : "s"} of stock moved.` : "No stock moved."}
          {done.negative ? ` Count ${done.negative.sku}: it now shows ${done.negative.after}.` : ""}
        </Alert>
      )}
      {note && <Alert severity="info">{note}</Alert>}
      <Panel title="Lines" subtitle="One row per receiving line. Lines that can't be corrected here say why." flush>
        <Box sx={{ p: 1.5 }}>
          {page.error && <ErrorState error={page.error} onRetry={page.reload} title="The page could not be refreshed." />}
          <DataTable caption="Invoice lines" rows={lines} columns={columns} rowKey={(l) => l.rowId} empty="This invoice has no receiving lines yet." />
        </Box>
      </Panel>
      <Panel title="Corrections on this invoice" flush>
        <Box sx={{ p: 1.5 }}>
          <RecentList invoiceId={invoice.invoiceId} reloadKey={reloadKey} />
        </Box>
      </Panel>
      <CorrectSkuDrawer
        invoiceId={invoice.invoiceId}
        line={correcting}
        onClose={() => setCorrecting(null)}
        onCorrected={(result) => {
          setDone(result);
          setReloadKey((k) => k + 1);
          page.reload();
        }}
      />
    </Box>
  );
}

export default function CorrectionsArea() {
  return (
    <Routes>
      <Route index element={<CorrectionsHome />} />
      <Route path=":invoiceId" element={<CorrectionInvoicePage />} />
    </Routes>
  );
}
