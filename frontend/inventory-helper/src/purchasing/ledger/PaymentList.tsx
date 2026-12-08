// Payments and credits: every payment sent, credit received, refund and earlier (Invoice Tracker) payment, with
// how much of each is applied to invoices.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link as RouterLink, useNavigate, useSearchParams } from "react-router-dom";
import { Box, Button, Link, Tab, Tabs, Typography } from "@mui/material";
import PaymentsIcon from "@mui/icons-material/Payments";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, StatusChip, formatCents, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { OldDataHiddenNote, OldTag } from "../shared/oldData";
import { ErrorState } from "../shared/states";
import { SectionHeader } from "../shared/Panel";
import { DateInput, SelectField } from "../shared/fields";
import { Pager } from "../shared/Pager";
import { formatDate } from "../shared/dates";
import { vendorApi } from "../vendors/vendorApi";
import { ledgerApi } from "./ledgerApi";
import { TYPE_LABELS, categoryLabel, methodLabel, transactionStatus } from "./format";
import { VendorPicker, type VendorOption } from "./VendorPicker";
import { PaymentDrawer } from "./drawers/PaymentDrawer";
import { CreditDrawer } from "./drawers/CreditDrawer";
import { NotMovedBanner } from "./LedgerNotice";
import type { Transaction } from "./types";

const VIEWS = [
  { key: "all", label: "All", type: "" },
  { key: "payments", label: "Payments", type: "payment" },
  { key: "credits", label: "Credits", type: "credit_memo" },
  { key: "refunds", label: "Refunds", type: "refund" },
  { key: "earlier", label: "Earlier payments", type: "legacy_settlement" },
];
const PAGE_SIZE = 50;

export default function PaymentList() {
  const access = usePurchasingAccess();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = VIEWS.find((v) => v.key === params.get("view"))?.key ?? "all";
  const status = ["posted", "failed", "reversed"].includes(params.get("status") ?? "") ? (params.get("status") as string) : "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const vendorId = Number(params.get("vendorId")) || null;
  const page = Math.max(1, Number(params.get("page")) || 1);
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [drawer, setDrawer] = useState<null | "payment" | "credit">(null);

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

  const type = VIEWS.find((v) => v.key === view)?.type ?? "";
  const datesOk = (!from || /^\d{4}-\d{2}-\d{2}$/.test(from)) && (!to || /^\d{4}-\d{2}-\d{2}$/.test(to));
  const loader = useCallback(
    () => ledgerApi.payments({ type: type || undefined, status: status || undefined, from: from || undefined, to: to || undefined, vendorId: vendorId ?? undefined, page, pageSize: PAGE_SIZE }),
    [type, status, from, to, vendorId, page]
  );
  const list = useLoad(datesOk ? loader : null);
  const data = list.data;
  const canPay = access.write("payments") && access.can("payments", "record");
  const canCredit = access.write("payments") && access.can("credits", "record");

  const columns: Column<Transaction>[] = useMemo(
    () => [
      {
        key: "num",
        label: "Number",
        render: (t) => (
          <Box sx={{ minWidth: 100 }}>
            <Link component={RouterLink} to={`/purchasing/payments/${t.id}`} underline="hover" sx={{ fontWeight: 600, fontFamily: tokens.font.mono, fontSize: "0.85rem" }} onClick={(e) => e.stopPropagation()}>
              {t.number}
            </Link>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {TYPE_LABELS[t.type]}
            </Typography>
          </Box>
        ),
      },
      { key: "date", label: "Date", render: (t) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDate(t.date)}</Box> },
      { key: "vendor", label: "Vendor", render: (t) => <Box sx={{ minWidth: 120 }}>{t.vendorName ?? "—"}</Box> },
      {
        key: "how",
        label: "Method or category",
        render: (t) => (
          <Box sx={{ minWidth: 100 }}>
            {t.type === "credit_memo" ? categoryLabel(t.categoryCode) : methodLabel(t.method)}
            {(t.reference || t.memoNumber) && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, overflowWrap: "anywhere" }}>
                {t.memoNumber ? `Memo ${t.memoNumber}` : t.reference}
              </Typography>
            )}
          </Box>
        ),
      },
      { key: "amount", label: "Amount", align: "right", render: (t) => <Box sx={{ fontWeight: 600 }}>{formatCents(t.amountCents)}</Box> },
      { key: "applied", label: "Applied", align: "right", render: (t) => (t.type === "refund" ? "—" : formatCents(t.appliedCents)) },
      { key: "unapplied", label: "Unapplied", align: "right", render: (t) => (t.type === "refund" || t.status !== "posted" ? "—" : formatCents(t.unappliedCents)) },
      {
        key: "status",
        label: "Status",
        render: (t) => (
          <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
            <StatusChip {...transactionStatus[t.status]} title={t.statusReason ?? undefined} />
            {t.old && <OldTag />}
          </Box>
        ),
      },
    ],
    []
  );

  return (
    <Box>
      <SectionHeader
        title="Payments and credits"
        description="Money sent to vendors, credits they gave us, and refunds. Each shows how much is applied to invoices."
        actions={
          <>
            {canCredit && (
              <Button variant="outlined" startIcon={<AddIcon />} onClick={() => setDrawer("credit")}>
                Record credit
              </Button>
            )}
            {canPay && (
              <Button variant="contained" startIcon={<PaymentsIcon />} onClick={() => setDrawer("payment")}>
                Record payment
              </Button>
            )}
          </>
        }
      />
      {canPay && <NotMovedBanner writeType="payments.record" />}
      {canCredit && <NotMovedBanner writeType="credits.refunds_holds" />}
      {data?.oldData?.hidden && (
        <Box sx={{ mb: 1.5 }}>
          <OldDataHiddenNote oldData={data.oldData} />
        </Box>
      )}
      <Tabs value={view} onChange={(_, key: string) => setParam({ view: key === "all" ? "" : key })} variant="scrollable" allowScrollButtonsMobile sx={{ minHeight: 40, borderBottom: `1px solid ${tokens.color.line}` }}>
        {VIEWS.map((v) => (
          <Tab key={v.key} value={v.key} label={v.label} sx={{ minHeight: 40, textTransform: "none" }} />
        ))}
      </Tabs>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, mt: 1.5, mb: 1.5 }}>
        <Box sx={{ width: { xs: "100%", sm: 260 } }}>
          <VendorPicker
            value={vendor}
            onChange={(v) => {
              setVendor(v);
              setParam({ vendorId: v ? String(v.id) : "" });
            }}
            includeInactive
          />
        </Box>
        <Box sx={{ width: { xs: "100%", sm: 160 } }}>
          <SelectField
            label="Status"
            value={status}
            onChange={(v) => setParam({ status: v })}
            emptyLabel="Any status"
            options={[
              { value: "posted", label: "Posted" },
              { value: "failed", label: "Failed" },
              { value: "reversed", label: "Reversed" },
            ]}
          />
        </Box>
        <Box sx={{ width: { xs: "47%", sm: 160 } }}>
          <DateInput label="From" value={from} onChange={(v) => setParam({ from: v })} />
        </Box>
        <Box sx={{ width: { xs: "47%", sm: 160 } }}>
          <DateInput label="To" value={to} onChange={(v) => setParam({ to: v })} />
        </Box>
      </Box>
      {list.error && !data ? (
        <ErrorState error={list.error} onRetry={list.reload} title="Payments could not be loaded." />
      ) : (
        <>
          {list.error && <ErrorState error={list.error} onRetry={list.reload} title="The list could not be refreshed." />}
          <DataTable
            caption="Payments and credits"
            rows={data?.items ?? []}
            columns={columns}
            rowKey={(t) => t.id}
            loading={list.loading && !data}
            onRowClick={(t) => navigate(`/purchasing/payments/${t.id}`)}
            empty={view !== "all" || status || from || to || vendorId ? "Nothing matches these filters." : "No payments or credits recorded in Purchasing yet."}
          />
          {data && <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={(p) => setParam({ page: p > 1 ? String(p) : "" })} />}
        </>
      )}
      <PaymentDrawer open={drawer === "payment"} preset={vendor ? { vendor } : null} onClose={() => setDrawer(null)} onSaved={(t) => navigate(`/purchasing/payments/${t.id}`)} />
      <CreditDrawer open={drawer === "credit"} vendorPreset={vendor} onClose={() => setDrawer(null)} onSaved={(t) => navigate(`/purchasing/payments/${t.id}`)} />
    </Box>
  );
}
