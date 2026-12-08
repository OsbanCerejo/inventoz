// Vendors: the list with saved views (by status, with counts), search over names, legal names, codes, aliases and
// contact emails, a category filter, server-side sort and paging. Everything shown is what the server answered.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DownloadIcon from "@mui/icons-material/Download";
import { DataTable, FilterBar, StatusChip, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { toApiError, type ApiError } from "../http";
import { useLoad } from "../shared/useLoad";
import { shortDay } from "../shared/dates";
import { ErrorState, EmptyState } from "../shared/states";
import { SectionHeader } from "../shared/Panel";
import { SelectField } from "../shared/fields";
import { Pager } from "../shared/Pager";
import { formatLocalDate } from "../shared/dates";
import { saveBlob } from "../shared/download";
import { vendorApi } from "./vendorApi";
import { useLookups, labelOf } from "./useLookups";
import { PAYMENT_METHOD_LABELS, vendorStatus } from "./format";
import { VendorCreateDrawer } from "./VendorCreateDrawer";
import type { VendorListItem } from "./types";

const VIEWS = [
  { key: "active", label: "Active", status: "active" },
  { key: "prospective", label: "Prospective", status: "prospective" },
  { key: "inactive", label: "Inactive", status: "inactive" },
  { key: "all", label: "All", status: "" },
  { key: "merged", label: "Merged", status: "merged" },
] as const;

const SORTS = [
  { value: "name.asc", label: "Name, A to Z" },
  { value: "name.desc", label: "Name, Z to A" },
  { value: "code.asc", label: "Vendor code" },
  { value: "updatedAt.desc", label: "Recently changed" },
  { value: "createdAt.desc", label: "Newest first" },
];

const PAGE_SIZE = 50;

export default function VendorList() {
  const access = usePurchasingAccess();
  const lookups = useLookups();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = VIEWS.find((v) => v.key === params.get("view"))?.key ?? "active";
  const q = params.get("q") ?? "";
  const category = params.get("category") ?? "";
  const sort = SORTS.some((s) => s.value === params.get("sort")) ? (params.get("sort") as string) : "name.asc";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [search, setSearch] = useState(q);
  const [creating, setCreating] = useState(false);
  const [exportError, setExportError] = useState<ApiError | null>(null);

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

  // Search is sent a moment after typing stops.
  useEffect(() => {
    if (search === q) return undefined;
    const t = window.setTimeout(() => setParam({ q: search.trim() }), 300);
    return () => window.clearTimeout(t);
  }, [search, q, setParam]);

  const status = VIEWS.find((v) => v.key === view)?.status ?? "active";
  const [sortKey, dir] = sort.split(".");
  const listLoader = useCallback(
    () => vendorApi.list({ status: status || undefined, q: q || undefined, category: category || undefined, page, pageSize: PAGE_SIZE, sort: sortKey, dir }),
    [status, q, category, page, sortKey, dir]
  );
  const list = useLoad(listLoader);

  const countsLoader = useCallback(
    () => Promise.all(VIEWS.map((v) => vendorApi.list({ status: v.status || undefined, q: q || undefined, category: category || undefined, pageSize: 1 }).then((r) => r.total))),
    [q, category]
  );
  const counts = useLoad(countsLoader);

  const canCreate = access.write("vendors") && access.can("vendors", "create");

  const columns: Column<VendorListItem>[] = useMemo(
    () => [
      {
        key: "code",
        label: "Code",
        width: 96,
        render: (r) => <Box component="span" sx={{ fontFamily: tokens.font.mono, fontSize: "0.8rem" }}>{r.vendorCode}</Box>,
      },
      {
        key: "name",
        label: "Vendor",
        render: (r) => (
          <Box sx={{ minWidth: 180 }}>
            <Link component={RouterLink} to={`/purchasing/vendors/${r.id}`} underline="hover" sx={{ fontWeight: 600 }} onClick={(e) => e.stopPropagation()}>
              {r.name}
            </Link>
            {r.legalName && r.legalName !== r.name && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                {r.legalName}
              </Typography>
            )}
            {r.aliases.length > 0 && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                Also known as {r.aliases.join(", ")}
              </Typography>
            )}
          </Box>
        ),
      },
      { key: "category", label: "Category", render: (r) => labelOf(lookups.categories, r.categoryCode) || "—" },
      { key: "status", label: "Status", render: (r) => <StatusChip {...vendorStatus[r.status]} /> },
      {
        key: "email",
        label: "Invoice email",
        render: (r) => (r.invoiceEmail ? <Box component="span" sx={{ overflowWrap: "anywhere" }}>{r.invoiceEmail}</Box> : "—"),
      },
      { key: "method", label: "Pays by", render: (r) => (r.preferredPaymentMethod ? PAYMENT_METHOD_LABELS[r.preferredPaymentMethod] ?? r.preferredPaymentMethod : "—") },
      {
        key: "invoices",
        // Release 5.1: while old data is hidden, only invoices entered from the cut-off day on are counted.
        label: access.oldData?.hidden ? `Invoices since ${shortDay(access.oldData.before)}` : "Invoices",
        align: "right",
        render: (r) => r.invoiceCount,
      },
      { key: "updated", label: "Changed", render: (r) => formatLocalDate(r.updatedAt) },
    ],
    [lookups.categories, access.oldData]
  );

  const exportCsv = async () => {
    setExportError(null);
    try {
      saveBlob(await vendorApi.exportCsv({ status: status || undefined, q: q || undefined, category: category || undefined }), "vendors.csv");
    } catch (error) {
      setExportError(toApiError(error));
    }
  };

  const filtered = Boolean(q || category || view !== "active");
  const data = list.data;

  return (
    <Box>
      <SectionHeader
        title="Vendors"
        description="Every vendor the Invoice Tracker knows, with codes, contacts, terms and documents. Invoices typed with a vendor's name or alias find the same vendor."
        actions={
          <>
            <Button variant="outlined" startIcon={<DownloadIcon />} onClick={exportCsv}>
              Export CSV
            </Button>
            {canCreate && (
              <Button variant="contained" startIcon={<AddIcon />} onClick={() => setCreating(true)}>
                New vendor
              </Button>
            )}
          </>
        }
      />
      {exportError && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setExportError(null)}>
          The export could not be made. {exportError.message}
        </Alert>
      )}

      <FilterBar
        views={VIEWS.map((v, i) => ({ key: v.key, label: v.label, count: counts.data ? counts.data[i] : undefined }))}
        view={view}
        onViewChange={(key) => setParam({ view: key === "active" ? "" : key })}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search name, code, alias or email"
      />
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, mt: 1.5, mb: 1.5 }}>
        <Box sx={{ width: { xs: "100%", sm: 220 } }}>
          <SelectField
            label="Category"
            value={category}
            onChange={(v) => setParam({ category: v })}
            emptyLabel="All categories"
            options={lookups.categories.map((c) => ({ value: c.code, label: c.label }))}
          />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 200 } }}>
          <SelectField label="Sort" value={sort} onChange={(v) => setParam({ sort: v === "name.asc" ? "" : v })} options={SORTS} />
        </Box>
      </Box>

      {list.error && !data ? (
        <ErrorState error={list.error} onRetry={list.reload} title="The vendor list could not be loaded." />
      ) : (
        <>
          {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
          {!list.loading && data && data.total === 0 && !filtered ? (
            <EmptyState
              title="No vendors yet"
              action={
                canCreate ? (
                  <Button variant="contained" startIcon={<AddIcon />} onClick={() => setCreating(true)}>
                    New vendor
                  </Button>
                ) : undefined
              }
            >
              Vendors appear here when they are created here or when an invoice is entered in the Invoice Tracker.
            </EmptyState>
          ) : (
            <DataTable
              caption="Vendors"
              rows={data?.items ?? []}
              columns={columns}
              rowKey={(r) => r.id}
              loading={list.loading && !data}
              onRowClick={(r) => navigate(`/purchasing/vendors/${r.id}`)}
              empty="No vendors match. Clear the search, pick another category or another view."
              maxHeight={640}
            />
          )}
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
        </>
      )}

      <VendorCreateDrawer
        open={creating}
        lookups={lookups}
        onClose={() => setCreating(false)}
        onCreated={(vendor) => {
          setCreating(false);
          navigate(`/purchasing/vendors/${vendor.id}`);
        }}
        onOpenVendor={(id) => {
          setCreating(false);
          navigate(`/purchasing/vendors/${id}`);
        }}
      />
    </Box>
  );
}
