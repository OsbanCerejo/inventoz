// Operating Expenses: what it costs to keep the business running. Four pages (Overview, Expenses, Budgets,
// Settings) under /expenses. Only people the owner has given access can open it (the server checks every request;
// before the owner is set up, nobody can). The old Operations Cost page is separate and unchanged.
import { useCallback, useMemo, useState } from "react";
import { Link as RouterLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Box, Button, Fab, Paper, Stack, Tab, Tabs, Typography, useMediaQuery } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import { currentMonthOf } from "./menu";
import { api } from "./api";
import { ErrorNote, Loading } from "./ui";
import { C, OpexContext, useLoad, type OpexCtx } from "./core";
import { OverviewPage } from "./OverviewPage";
import { ExpensesPage } from "./ExpensesPage";
import { BudgetsPage } from "./BudgetsPage";
import { SettingsPage } from "./SettingsPage";
import { ExpenseDialog, type AddRequest } from "./ExpenseDialog";
import { ExpenseDrawer } from "./ExpenseDrawer";

const PAGES = [
  { path: "", label: "Overview" },
  { path: "list", label: "Expenses" },
  { path: "budgets", label: "Budgets" },
  { path: "settings", label: "Settings" },
];

const NoAccess = ({ message }: { message: string }) => (
  <Box sx={{ maxWidth: 520, mx: "auto", mt: 8, px: 2 }}>
    <Paper elevation={0} sx={{ p: 4, borderRadius: 3, border: `1px solid ${C.line}`, textAlign: "center" }}>
      <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, mb: 1 }}>
        Operating Expenses
      </Typography>
      <Typography sx={{ color: C.muted }}>{message}</Typography>
    </Paper>
  </Box>
);

const OpexSection = () => {
  const { data: me, error } = useLoad(() => api.me(), []);
  const [version, setVersion] = useState(0);
  const [catTick, setCatTick] = useState(0);
  const { data: settings } = useLoad(() => (me ? api.settings() : Promise.resolve(null)), [me, catTick]);
  const [month, setMonth] = useState<string | null>(null);
  const [add, setAdd] = useState<AddRequest | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const location = useLocation();
  const mobile = useMediaQuery("(max-width:700px)");

  const changed = useCallback(() => setVersion((v) => v + 1), []);
  const categories = useMemo(() => settings?.categories || [], [settings]);
  const ctx: OpexCtx | null = useMemo(
    () =>
      me
        ? {
            me,
            categories,
            categoryName: (id) => categories.find((c) => c.id === id)?.name || "—",
            reloadCategories: () => setCatTick((t) => t + 1),
            version,
            changed,
            openAdd: (prefill) => {
              setAdd(prefill?.fromTemplate ? { fromTemplate: prefill.fromTemplate } : { prefill });
              setAddOpen(true);
            },
            openExpense: (id) => setOpenId(id),
          }
        : null,
    [me, categories, version, changed]
  );

  if (error) {
    if (error.status === 403) return <NoAccess message="You don't have access to this section. The owner of Operating Expenses can give you access." />;
    if (error.status === 503) return <NoAccess message={error.message} />;
    return (
      <Box sx={{ p: 3 }}>
        <ErrorNote error={error} />
      </Box>
    );
  }
  if (!me || !ctx) return <Loading />;

  const m = month || me.currentMonth || currentMonthOf(me.today);
  const base = "/expenses";
  const rest = location.pathname.slice(base.length).replace(/^\//, "").split("/")[0];
  const tab = PAGES.some((p) => p.path === rest) ? rest : "";

  return (
    <OpexContext.Provider value={ctx}>
      <Box sx={{ bgcolor: C.bg, minHeight: "calc(100vh - 64px)", pb: 10 }}>
        <Box sx={{ maxWidth: 1240, mx: "auto", px: { xs: 1.5, sm: 3 }, pt: { xs: 2, sm: 3 } }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={2} sx={{ mb: 1 }}>
            <Box>
              <Typography component="h1" sx={{ fontSize: { xs: 22, sm: 26 }, fontWeight: 700, color: C.ink, letterSpacing: "-0.01em" }}>
                Operating Expenses
              </Typography>
              {!mobile && <Typography sx={{ fontSize: 13, color: C.muted }}>What it costs to keep the business running</Typography>}
            </Box>
            {me.canEdit && !mobile && (
              <Button variant="contained" disableElevation startIcon={<AddIcon />} onClick={() => ctx.openAdd()} sx={{ borderRadius: 99, textTransform: "none", px: 2.5 }} data-testid="opex-add">
                Add expense
              </Button>
            )}
          </Stack>
          <Tabs value={tab} sx={{ mb: 2.5, minHeight: 42, borderBottom: `1px solid ${C.line}`, "& .MuiTab-root": { minHeight: 42, textTransform: "none", fontWeight: 500, fontSize: { xs: 14, sm: 15 }, px: { xs: 1.5, sm: 2 }, minWidth: 0 } }} variant={mobile ? "scrollable" : "standard"} scrollButtons={false}>
            {PAGES.map((p) => (
              <Tab key={p.path} value={p.path} label={p.label} component={RouterLink} to={p.path ? `${base}/${p.path}` : base} data-testid={`opex-tab-${p.path || "overview"}`} />
            ))}
          </Tabs>
          <Routes>
            <Route index element={<OverviewPage month={m} setMonth={setMonth} />} />
            <Route path="list" element={<ExpensesPage month={m} setMonth={setMonth} />} />
            <Route path="budgets" element={<BudgetsPage month={m} setMonth={setMonth} />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to={base} replace />} />
          </Routes>
        </Box>
        {me.canEdit && mobile && (
          <Fab color="primary" aria-label="Add expense" onClick={() => ctx.openAdd()} sx={{ position: "fixed", right: 20, bottom: 20 }} data-testid="opex-add">
            <AddIcon />
          </Fab>
        )}
      </Box>
      {me.canEdit && <ExpenseDialog open={addOpen} request={add} onClose={() => setAddOpen(false)} />}
      <ExpenseDrawer id={openId} onClose={() => setOpenId(null)} />
    </OpexContext.Provider>
  );
};

export default OpexSection;
