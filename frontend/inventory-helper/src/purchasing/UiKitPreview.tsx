// Development-only gallery of the Purchasing UI kit (route /purchasing-ui-kit, never in production builds).
// Sample data: fictional vendors and amounts from the reviewed Finance Prototype.
import { useMemo, useState } from "react";
import { Box, Button, TextField, ThemeProvider, Typography } from "@mui/material";
import {
  DataTable,
  FilterBar,
  KpiRow,
  KpiTile,
  PageHeader,
  SideDrawer,
  StatusChip,
  dueStatus,
  formatCents,
  legacyPaymentStatus,
  purchasingTheme,
  receivingStatus,
  sumCents,
  toCents,
  tokens,
  type Column,
} from "./ui";

interface SampleInvoice {
  id: number;
  vendor: string;
  number: string;
  receiving: keyof typeof receivingStatus;
  payment: keyof typeof legacyPaymentStatus;
  dueInDays: number | null;
  held: boolean;
  openCents: number;
}

const SAMPLE: SampleInvoice[] = [
  { id: 1, vendor: "Northwind Fragrance Supply", number: "NFS-5490", receiving: "done", payment: "credit", dueInDays: -12, held: false, openCents: 1248000 },
  { id: 2, vendor: "Cedar Bay Wholesale", number: "CBW-2207", receiving: "partial", payment: "partial", dueInDays: 0, held: false, openCents: 327550 },
  { id: 3, vendor: "Harbor Lane Imports", number: "HLI-0388", receiving: "done", payment: "credit", dueInDays: 5, held: true, openCents: 245000 },
  { id: 4, vendor: "Meridian Beauty Direct", number: "M-760", receiving: "pending", payment: "unpaid", dueInDays: null, held: false, openCents: 1123000 },
  { id: 5, vendor: "Saltcreek Trading", number: "SCT-1191", receiving: "done", payment: "credit", dueInDays: 21, held: false, openCents: 980000 },
];

const section = { mt: 4, mb: 1.5 } as const;

export default function UiKitPreview() {
  const [view, setView] = useState("open");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string | number>>(new Set());
  const [drawer, setDrawer] = useState(false);
  const [amount, setAmount] = useState("");

  const rows = useMemo(
    () =>
      SAMPLE.filter((r) => (view === "overdue" ? (r.dueInDays ?? 1) < 0 : true))
        .filter((r) => (filters.has("held") ? r.held : true))
        .filter((r) => `${r.vendor} ${r.number}`.toLowerCase().includes(search.trim().toLowerCase())),
    [view, search, filters]
  );

  const columns: Column<SampleInvoice>[] = [
    { key: "vendor", label: "Vendor", render: (r) => r.vendor, sortValue: (r) => r.vendor },
    { key: "number", label: "Invoice", render: (r) => r.number, sortValue: (r) => r.number },
    {
      key: "receiving",
      label: "Receiving",
      render: (r) => <StatusChip {...receivingStatus[r.receiving]} />,
    },
    {
      key: "payment",
      label: "Payment",
      render: (r) => <StatusChip {...legacyPaymentStatus[r.payment]} />,
    },
    {
      key: "due",
      label: "Due",
      render: (r) => <StatusChip {...dueStatus(r.dueInDays, r.held)} />,
      sortValue: (r) => r.dueInDays,
    },
    {
      key: "open",
      label: "Open",
      align: "right",
      render: (r) => formatCents(r.openCents),
      sortValue: (r) => r.openCents,
      total: (rs) => formatCents(sumCents(rs.map((r) => r.openCents))),
    },
  ];

  const typed = toCents(amount);
  const amountError = amount.trim() !== "" && typed === null;

  return (
    <ThemeProvider theme={purchasingTheme}>
      <Box sx={{ bgcolor: tokens.color.bg, color: tokens.color.ink, minHeight: "100vh", px: { xs: 2, md: 4 }, py: 3, maxWidth: 1240, mx: "auto" }}>
        <PageHeader
          title="Purchasing UI kit"
          description="The parts every Purchasing screen is built from. Development builds only. Sample data from the Finance Prototype."
          actions={
            <Button variant="contained" onClick={() => setDrawer(true)}>
              Record payment
            </Button>
          }
        />

        <Typography variant="h2" sx={section}>
          Headline figures
        </Typography>
        <KpiRow>
          <KpiTile label="Total outstanding" value={formatCents(9286565)} note="5 vendors" onClick={() => undefined} />
          <KpiTile label="Overdue" value={formatCents(2293540)} tone="bad" note="Payable now, less holds" onClick={() => undefined} />
          <KpiTile label="Due in 7 days" value={formatCents(2478000)} tone="warn" />
          <KpiTile label="Held" value={formatCents(245000)} tone="held" note="Never reduces what is owed" />
          <KpiTile label="Unapplied credits" value={formatCents(175000)} tone="ok" />
        </KpiRow>

        <Typography variant="h2" sx={section}>
          Status chips
        </Typography>
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
          {Object.values(receivingStatus).map((s) => (
            <StatusChip key={`r-${s.label}`} {...s} />
          ))}
          {Object.values(legacyPaymentStatus).map((s) => (
            <StatusChip key={`p-${s.label}`} {...s} />
          ))}
          <StatusChip {...dueStatus(-12)} />
          <StatusChip {...dueStatus(0)} />
          <StatusChip {...dueStatus(3)} />
          <StatusChip {...dueStatus(null)} />
          <StatusChip {...dueStatus(5, true)} />
        </Box>

        <Typography variant="h2" sx={section}>
          Table with views, search, filters, selection and totals
        </Typography>
        <FilterBar
          views={[
            { key: "open", label: "Open", count: SAMPLE.length },
            { key: "overdue", label: "Overdue", count: SAMPLE.filter((r) => (r.dueInDays ?? 1) < 0).length },
          ]}
          view={view}
          onViewChange={setView}
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder="Vendor or invoice number"
          filters={[{ key: "held", label: "Held only" }]}
          activeFilters={filters}
          onToggleFilter={(k) =>
            setFilters((f) => {
              const n = new Set(f);
              if (n.has(k)) n.delete(k);
              else n.add(k);
              return n;
            })
          }
        />
        <Box sx={{ mt: 1.5 }}>
          <DataTable
            caption="Sample open invoices"
            rows={rows}
            columns={columns}
            rowKey={(r) => r.id}
            selectable
            selected={selected}
            onSelectedChange={setSelected}
            empty="No invoices match. Clear the search or the filter."
          />
        </Box>
        <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 1 }}>
          {selected.size > 0
            ? `${selected.size} selected, ${formatCents(sumCents(SAMPLE.filter((r) => selected.has(r.id)).map((r) => r.openCents)))} open`
            : "Select invoices to pay them together."}
        </Typography>

        <Typography variant="h2" sx={section}>
          Empty and loading states
        </Typography>
        <Box sx={{ display: "grid", gap: 1.5, gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" } }}>
          <DataTable rows={[]} columns={columns.slice(0, 3)} rowKey={(r) => r.id} empty="No credits recorded for this vendor yet." maxHeight={200} />
          <DataTable rows={[]} columns={columns.slice(0, 3)} rowKey={(r) => r.id} loading maxHeight={200} />
        </Box>

        <SideDrawer
          open={drawer}
          title="Record payment"
          subtitle="Sample only. Nothing is saved."
          dirty={amount.trim() !== ""}
          onClose={() => {
            setDrawer(false);
            setAmount("");
          }}
          actions={
            <Button variant="contained" disabled={typed === null || typed <= 0}>
              Review payment
            </Button>
          }
        >
          <TextField
            label="Amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            error={amountError}
            helperText={amountError ? "Enter an amount like 1,234.50" : typed !== null ? `Will record ${formatCents(typed)}` : " "}
            inputProps={{ inputMode: "decimal", style: { fontSize: 16 } }}
            fullWidth
          />
          <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 2 }}>
            Type an amount, then try to close the panel: it asks before discarding.
          </Typography>
        </SideDrawer>
      </Box>
    </ThemeProvider>
  );
}
