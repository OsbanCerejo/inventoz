// The Purchasing section, separate from the Invoice Tracker (addendum §24). Its sub-navigation shows only the
// areas the server says this user may read (and whose pages the user's permissions allow). Every area is off until
// the owner enables it. Admins always also get Settings, where areas are switched on and off (the server keeps those
// routes admin only and outside the flags, so an area can always be turned back off).
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link as RouterLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Alert, Box, Button, CircularProgress, Tab, Tabs, ThemeProvider, Typography } from "@mui/material";
import { purchasingTheme, PageHeader, StatusChip, tokens } from "./ui";
import { AREAS, loadFeatures, type Area, type FeaturesResult } from "./api";
import { buildAccess } from "./access";
import { PurchasingContext } from "./context";
import { type ApiError } from "./http";
import { useAuth } from "../context/AuthContext";
import { AuthorityContext, isNotMoved, type AuthorityState, type Owner, type WriteType } from "./ledger/authority";
import { FEATURES_CHANGED } from "./menu";

const OverviewPage = lazy(() => import("./ledger/OverviewPage"));
const InvoicesArea = lazy(() => import("./ledger/InvoicesArea"));
const ShippingArea = lazy(() => import("./ledger/shipping/ShippingArea"));
const PaymentsArea = lazy(() => import("./ledger/PaymentsArea"));
const ReceivingArea = lazy(() => import("./receiving/ReceivingArea"));
const ReportsPage = lazy(() => import("./ledger/ReportsPage"));
const VendorsArea = lazy(() => import("./vendors/VendorsArea"));
const SettingsPage = lazy(() => import("./settings/SettingsPage"));
const CorrectionsArea = lazy(() => import("./corrections/CorrectionsArea"));

/** The tabs: one per area, and Shipping (Dec 17), which is part of Invoices: the same setting and permissions. */
type TabKey = Area | "shipping";
const tabsOf = (areas: Area[]): TabKey[] => areas.flatMap((a): TabKey[] => (a === "invoices" ? ["invoices", "shipping"] : [a]));

const LABELS: Record<TabKey, { label: string; path: string; about: string; release: string }> = {
  overview: { label: "Overview", path: "", about: "What we owe, what is due, and what needs attention today.", release: "R2.4" },
  invoices: { label: "Invoices", path: "invoices", about: "Every vendor invoice with its due dates, payments and documents. Invoices are still entered in the Invoice Tracker.", release: "R2.1" },
  shipping: { label: "Shipping", path: "shipping", about: "The invoices of those who ship for us, and which invoices each one shipped.", release: "R5.6" },
  receiving: { label: "Receiving", path: "receiving", about: "Count and receive invoices, items found later, and the differences from the invoice.", release: "R5" },
  payments: { label: "Payments", path: "payments", about: "Record payments across invoices, credits, advances and holds.", release: "R2.2" },
  vendors: { label: "Vendors", path: "vendors", about: "Vendor terms, credit facilities, balances and statements.", release: "R2.1" },
  reports: { label: "Reports", path: "reports", about: "Aging, exports for the bookkeeper, and the reconciliation checks.", release: "R2.4" },
  settings: { label: "Settings", path: "settings", about: "Who sees which area, and other Purchasing settings.", release: "R2.1" },
  corrections: { label: "Corrections", path: "corrections", about: "Fix a line entered with the wrong SKU, quantity or price. Admins only.", release: "R5.3" },
};

function AreaPlaceholder({ area, canWrite }: { area: Area; canWrite: boolean }) {
  const a = LABELS[area];
  return (
    <Box sx={{ border: `1px dashed ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, p: 3, bgcolor: tokens.color.surface }}>
      <Box sx={{ display: "flex", gap: 1, alignItems: "center", mb: 1, flexWrap: "wrap" }}>
        <Typography variant="h2" component="h2">
          {a.label}
        </Typography>
        <StatusChip tone={canWrite ? "info" : "neutral"} label={canWrite ? "Read and write" : "Read only"} />
      </Box>
      <Typography sx={{ color: tokens.color.muted, maxWidth: "70ch" }}>{a.about}</Typography>
      <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 1 }}>
        This page is built in release {a.release}.
      </Typography>
    </Box>
  );
}

const WRITE_TYPES: WriteType[] = ["payments.record", "credits.refunds_holds"];

/** Which money writes are already done in Purchasing, as /features reports it; a refusal also teaches it. */
function useAuthorityState(writeAuthority: Record<string, string> | undefined): AuthorityState {
  const [owners, setOwners] = useState<Record<WriteType, Owner>>({ "payments.record": "unknown", "credits.refunds_holds": "unknown" });
  useEffect(() => {
    if (!writeAuthority) return;
    const next = {} as Record<WriteType, Owner>;
    WRITE_TYPES.forEach((wt) => {
      const owner = writeAuthority[wt];
      next[wt] = owner === "service" ? "service" : owner ? "legacy" : "unknown";
    });
    setOwners(next);
  }, [writeAuthority]);
  const learn = useCallback((wt: WriteType, error: ApiError) => {
    if (isNotMoved(error)) setOwners((o) => (o[wt] === "legacy" ? o : { ...o, [wt]: "legacy" }));
  }, []);
  return useMemo(() => ({ owner: (wt: WriteType) => owners[wt], learn }), [owners, learn]);
}

export default function PurchasingSection() {
  const { permissions, user, hasPermission } = useAuth();
  const [result, setResult] = useState<FeaturesResult | null>(null);
  const location = useLocation();
  const isAdmin = user?.role === "admin";
  // Settings: Administrators, as today. A person switched over to the new access rules gets it with "Purchasing settings
  // (areas, rules)", like the server (its admins-only check steps aside for them).
  const canSettings = isAdmin || (!!permissions?.newRules && hasPermission("purchasingSettings", "manage"));

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    loadFeatures().then((r) => {
      if (alive.current) setResult(r);
    });
    return () => {
      alive.current = false;
    };
  }, []);

  // After an admin changes a setting, the tabs here and the main menu both check again. A failed check keeps what
  // is shown; the server still decides every request.
  const reloadFeatures = useCallback(() => {
    loadFeatures().then((r) => {
      if (alive.current) setResult((prev) => (r.state === "ready" || !prev ? r : prev));
    });
    window.dispatchEvent(new Event(FEATURES_CHANGED));
  }, []);

  const features = result?.state === "ready" ? result.features : null;
  const access = useMemo(() => (features ? buildAccess(features, permissions, user?.id ?? null) : null), [features, permissions, user?.id]);
  const authority = useAuthorityState(features?.writeAuthority);

  const shell = (content: ReactNode) => (
    <ThemeProvider theme={purchasingTheme}>
      {/* purchasing-page: the whole window's width (App.css). */}
      <Box className="purchasing-page" sx={{ bgcolor: tokens.color.bg, minHeight: "100%", px: { xs: 2, md: 3 }, pt: 1, pb: 3, color: tokens.color.ink, minWidth: 0 }}>
        {content}
      </Box>
    </ThemeProvider>
  );
  const spinner = (
    <Box sx={{ display: "flex", justifyContent: "center", py: 8 }}>
      <CircularProgress aria-label="Loading Purchasing" />
    </Box>
  );

  if (!result) return shell(spinner);
  if (result.state === "updating") {
    return shell(<Alert severity="info">Purchasing is being updated. Try again in a few minutes.</Alert>);
  }
  if (result.state === "error" || !features || !access) return shell(<Alert severity="error">{result.state === "error" ? result.message : "Purchasing could not be loaded."}</Alert>);

  const visible = features.enabled ? AREAS.filter((a) => a !== "settings" && access.read(a)) : [];
  const notEnabled = (
    <Alert
      severity="info"
      action={
        isAdmin ? (
          <Button color="inherit" size="small" component={RouterLink} to="/purchasing/settings">
            Open settings
          </Button>
        ) : undefined
      }
    >
      Purchasing isn&apos;t enabled for your account yet. Ask an admin to give you access.
      {isAdmin ? " As an admin you can turn areas on in Settings." : ""}
    </Alert>
  );
  if (visible.length === 0 && !canSettings) {
    return shell(
      <>
        <PageHeader title="Purchasing" />
        {notEnabled}
      </>
    );
  }

  // Settings is for admins (and switched people with its permission) only, whatever its own flag says; the server
  // refuses everyone else too.
  const tabs = tabsOf(canSettings ? [...visible, "settings"] : visible);
  const segment = location.pathname.replace(/^\/purchasing\/?/, "").split("/")[0];
  const current = tabs.find((a) => LABELS[a].path === segment) ?? false;

  const page = (a: TabKey): ReactNode => {
    switch (a) {
      case "overview":
        return <OverviewPage />;
      case "invoices":
        return <InvoicesArea isAdmin={isAdmin} />;
      case "shipping":
        return <ShippingArea isAdmin={isAdmin} />;
      case "receiving":
        return <ReceivingArea />;
      case "payments":
        return <PaymentsArea isAdmin={isAdmin} />;
      case "vendors":
        return <VendorsArea />;
      case "reports":
        return <ReportsPage />;
      case "settings":
        return <SettingsPage onChanged={reloadFeatures} />;
      case "corrections":
        return <CorrectionsArea />;
      default:
        return <AreaPlaceholder area={a} canWrite={access.write(a)} />;
    }
  };

  return shell(
    <PurchasingContext.Provider value={access}>
      <AuthorityContext.Provider value={authority}>
        {/* The menu and the tabs already say where you are; the heading is for screen readers only. */}
        <Typography component="h1" sx={{ position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
          Purchasing
        </Typography>
        <Tabs value={current} variant="scrollable" allowScrollButtonsMobile sx={{ mb: 2, borderBottom: `1px solid ${tokens.color.line}` }}>
          {tabs.map((a) => (
            <Tab key={a} value={a} label={LABELS[a].label} component={RouterLink} to={`/purchasing/${LABELS[a].path}`} sx={{ textTransform: "none" }} />
          ))}
        </Tabs>
        <Suspense fallback={spinner}>
          <Routes>
            {tabs.map((a) =>
              LABELS[a].path === "" ? <Route key={a} index element={page(a)} /> : <Route key={a} path={`${LABELS[a].path}/*`} element={page(a)} />
            )}
            {visible.length === 0 && <Route index element={notEnabled} />}
            <Route path="*" element={<Navigate to={`/purchasing/${visible.length ? LABELS[visible[0]].path : ""}`} replace />} />
          </Routes>
        </Suspense>
      </AuthorityContext.Provider>
    </PurchasingContext.Provider>
  );
}
