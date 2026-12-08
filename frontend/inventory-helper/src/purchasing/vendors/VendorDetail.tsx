// One vendor: a header with the facts people look for first, then tabs. Each tab loads its own data and shows its
// own loading, empty and error states. Buttons appear only for what this user may do; the server decides anyway.
import { useCallback } from "react";
import { Link as RouterLink, Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import { Alert, Box, Button, Link, Tab, Tabs, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { StatusChip, tokens } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { shortDay } from "../shared/dates";
import { ErrorState, LoadingState } from "../shared/states";
import { formatLocalDate } from "../shared/dates";
import { vendorApi } from "./vendorApi";
import { useLookups, labelOf } from "./useLookups";
import { PAYMENT_METHOD_LABELS, termsText, vendorStatus } from "./format";
import type { Vendor } from "./types";
import { GeneralTab } from "./tabs/GeneralTab";
import { ContactsTab } from "./tabs/ContactsTab";
import { AddressesTab } from "./tabs/AddressesTab";
import { TermsTab } from "./tabs/TermsTab";
import { BankingTab } from "./tabs/BankingTab";
import { DocumentsTab } from "./tabs/DocumentsTab";
import { NotesTab } from "./tabs/NotesTab";
import { FinancialTab } from "./tabs/FinancialTab";

export interface VendorTabProps {
  vendor: Vendor;
  /** The vendor as the server just returned it after a change. */
  onVendor: (vendor: Vendor) => void;
  /** Reload the vendor (counts, updatedAt) after a change made through another endpoint. */
  reloadVendor: () => void;
  /** This user may change this vendor (area writable, vendors.edit, not merged). */
  canEdit: boolean;
}

export default function VendorDetail() {
  const { vendorId } = useParams();
  const id = Number(vendorId);
  const access = usePurchasingAccess();
  const lookups = useLookups();
  const location = useLocation();

  const vendorLoader = useCallback(() => vendorApi.get(id), [id]);
  const vendor = useLoad<Vendor>(Number.isInteger(id) && id > 0 ? vendorLoader : null);
  const effectiveLoader = useCallback(() => vendorApi.effective(id), [id]);
  const effective = useLoad(Number.isInteger(id) && id > 0 ? effectiveLoader : null);

  const banking = access.capability("vendor_banking", "read");
  const TABS = [
    { path: "", label: "General" },
    { path: "contacts", label: "Contacts" },
    { path: "addresses", label: "Addresses" },
    { path: "terms", label: "Terms and credit" },
    ...(banking ? [{ path: "banking", label: "Banking" }] : []),
    { path: "documents", label: "Documents" },
    { path: "notes", label: "Notes and activity" },
    { path: "financial", label: "Financial summary" },
  ];

  if (!Number.isInteger(id) || id <= 0) return <Navigate to="/purchasing/vendors" replace />;
  if (vendor.error && !vendor.data) {
    return (
      <Box>
        <BackLink />
        <ErrorState error={vendor.error} onRetry={vendor.error.status === 404 ? undefined : vendor.reload} title={vendor.error.status === 404 ? "Vendor not found." : "This vendor could not be loaded."} />
      </Box>
    );
  }
  if (!vendor.data) return <LoadingState label="Loading vendor" />;

  const v = vendor.data;
  const base = `/purchasing/vendors/${v.id}`;
  const rest = location.pathname.slice(base.length).replace(/^\//, "").split("/")[0];
  const current = TABS.some((t) => t.path === rest) ? rest : "";
  const canEdit = access.write("vendors") && access.can("vendors", "edit") && v.status !== "merged";
  const tabProps: VendorTabProps = { vendor: v, onVendor: vendor.setData, reloadVendor: vendor.reload, canEdit };
  const terms = effective.data?.terms;

  const facts = [
    v.legalName && v.legalName !== v.name ? v.legalName : null,
    labelOf(lookups.categories, v.categoryCode) || null,
    v.preferredPaymentMethod ? `Pays by ${PAYMENT_METHOD_LABELS[v.preferredPaymentMethod] ?? v.preferredPaymentMethod}` : null,
    v.invoiceEmail,
  ].filter(Boolean) as string[];

  return (
    <Box>
      <BackLink />
      <Box
        component="header"
        sx={{ bgcolor: tokens.color.surface, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, px: 2, py: 1.5, mb: 1.5 }}
      >
        <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
          <Typography variant="h2" component="h2" sx={{ mr: 0.5, overflowWrap: "anywhere" }}>
            {v.name}
          </Typography>
          <Box component="span" aria-label="Vendor code" sx={{ fontFamily: tokens.font.mono, fontSize: "0.85rem", color: tokens.color.muted }}>
            {v.vendorCode}
          </Box>
          <StatusChip {...vendorStatus[v.status]} />
          {effective.data && <StatusChip tone={terms ? "info" : "neutral"} label={termsText(terms?.terms)} title="Payment terms in force today" />}
        </Box>
        {facts.length > 0 && (
          <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 0.5, overflowWrap: "anywhere" }}>
            {facts.join(" · ")}
          </Typography>
        )}
        <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 0.5 }}>
          {v.counts.invoices} invoice{v.counts.invoices === 1 ? "" : "s"}
          {access.oldData?.hidden ? ` entered from ${shortDay(access.oldData.before)} on` : ""} · {v.counts.activeContacts} active contact{v.counts.activeContacts === 1 ? "" : "s"} ·{" "}
          {v.counts.activeAddresses} address{v.counts.activeAddresses === 1 ? "" : "es"} · {v.counts.documents} document{v.counts.documents === 1 ? "" : "s"}
        </Typography>
      </Box>

      {v.status === "merged" && (
        <Alert severity="info" sx={{ mb: 1.5 }}>
          This vendor was merged into another vendor and is kept as history. Changes are made on that vendor.{" "}
          {v.mergedIntoVendorId && (
            <Link component={RouterLink} to={`/purchasing/vendors/${v.mergedIntoVendorId}`}>
              Open the vendor it was merged into
            </Link>
          )}
        </Alert>
      )}
      {v.status === "inactive" && (
        <Alert severity="warning" sx={{ mb: 1.5 }}>
          Inactive since {formatLocalDate(v.deactivatedAt)}
          {v.deactivationReason ? `: ${v.deactivationReason}` : ""}. Its history is kept; Purchasing won&apos;t accept new invoices for it until it is reactivated.
        </Alert>
      )}
      {access.read("vendors") && !access.write("vendors") && (
        <Alert severity="info" sx={{ mb: 1.5 }}>
          Vendors are read-only for now. You can look, but changes are not open yet.
        </Alert>
      )}
      {vendor.error && <ErrorState error={vendor.error} onRetry={vendor.reload} title="The latest version could not be loaded." />}

      <Tabs value={current} variant="scrollable" allowScrollButtonsMobile aria-label="Vendor sections" sx={{ mb: 2, borderBottom: `1px solid ${tokens.color.line}`, minHeight: 40 }}>
        {TABS.map((t) => (
          <Tab key={t.path} value={t.path} label={t.label} component={RouterLink} to={t.path ? `${base}/${t.path}` : base} sx={{ textTransform: "none", minHeight: 40 }} />
        ))}
      </Tabs>

      <Routes>
        <Route index element={<GeneralTab {...tabProps} lookups={lookups} />} />
        <Route path="contacts" element={<ContactsTab {...tabProps} lookups={lookups} />} />
        <Route path="addresses" element={<AddressesTab {...tabProps} />} />
        <Route path="terms" element={<TermsTab {...tabProps} onTermsChanged={effective.reload} />} />
        {banking && <Route path="banking" element={<BankingTab {...tabProps} />} />}
        <Route path="documents" element={<DocumentsTab {...tabProps} />} />
        <Route path="notes" element={<NotesTab {...tabProps} />} />
        <Route path="financial" element={<FinancialTab {...tabProps} />} />
        <Route path="*" element={<Navigate to={base} replace />} />
      </Routes>
    </Box>
  );
}

function BackLink() {
  return (
    <Button component={RouterLink} to="/purchasing/vendors" size="small" startIcon={<ArrowBackIcon />} sx={{ mb: 1, ml: -1 }}>
      All vendors
    </Button>
  );
}
