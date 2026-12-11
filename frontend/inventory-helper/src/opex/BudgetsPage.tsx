// Budgets: an overall monthly budget and one per category. A budget is set for one month only or from a month on
// (it carries forward until changed). Spent = recorded + estimated so far; projected = month-end (the overall one
// includes the usual one-time spending; categories use what is scheduled). Changing an ended month's budget is a
// correction (reason asked, before/after shown).
import { useState } from "react";
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Radio, RadioGroup, Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography, useMediaQuery } from "@mui/material";
import { addMonths, budgetTone, centsToInput, money, monthLabel, monthName, parseAmount, pct, shortMonth } from "./logic";
import { api, type BudgetCell } from "./api";
import { BudgetBar, Card, ErrorNote, Loading, MonthSwitcher, Muted } from "./ui";
import { C, TONES, useLoad, useOpex } from "./core";
import { useSaver } from "./saving";

const sourceText = (cell: BudgetCell, month: string) =>
  cell.source === "month" ? `${monthName(month)} only` : cell.source === "set" ? `From ${monthName(month)} on` : cell.source === "carried" ? "Carried forward" : "";

const SetDialog = ({ target, month, onClose }: { target: { categoryId: number | null; name: string; cell: BudgetCell } | null; month: string; onClose: () => void }) => {
  const full = useMediaQuery("(max-width:600px)");
  const { run, busy, dialog } = useSaver();
  const [amount, setAmount] = useState("");
  const [scope, setScope] = useState<"month" | "onward" | "inherit" | "remove">("onward");
  const [err, setErr] = useState<string | null>(null);
  const [lastTarget, setLastTarget] = useState<typeof target>(null);
  if (target !== lastTarget) {
    setLastTarget(target);
    setAmount(target?.cell.budget !== null && target?.cell.budget !== undefined ? centsToInput(target.cell.budget) : "");
    setScope("onward");
    setErr(null);
  }
  if (!target) return null;
  const save = async () => {
    let body: Parameters<typeof api.setBudget>[0];
    if (scope === "inherit") body = { categoryId: target.categoryId, month, amount: null, scope: "inherit" };
    else if (scope === "remove") body = { categoryId: target.categoryId, month, amount: null, scope: "onward" };
    else {
      const a = parseAmount(amount);
      if (!a.ok) {
        setErr(a.message);
        return;
      }
      body = { categoryId: target.categoryId, month, amount: a.text, scope };
    }
    const ok = await run((reason) => api.setBudget({ ...body, reason }), { success: "Budget saved.", title: "Change an ended month's budget" });
    if (ok) onClose();
  };
  return (
    <>
      <Dialog open onClose={busy ? undefined : onClose} fullScreen={full} maxWidth="xs" fullWidth aria-labelledby="opex-budget-title">
        <DialogTitle id="opex-budget-title">
          {target.name} budget · {monthLabel(month)}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            {scope !== "inherit" && scope !== "remove" && (
              <TextField
                label="Budget a month"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setErr(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && save()}
                error={!!err}
                helperText={err || " "}
                inputProps={{ inputMode: "decimal", "data-testid": "opex-budget-amount" }}
                autoFocus
              />
            )}
            <RadioGroup value={scope} onChange={(e) => setScope(e.target.value as typeof scope)}>
              <FormControlLabel value="onward" control={<Radio />} label={`From ${monthName(month)} on`} />
              <FormControlLabel value="month" control={<Radio />} label={`${monthName(month)} only`} />
              {target.cell.source === "month" && <FormControlLabel value="inherit" control={<Radio />} label={`Use the regular budget again for ${monthName(month)}`} />}
              {target.cell.budget !== null && <FormControlLabel value="remove" control={<Radio />} label={`No budget from ${monthName(month)} on`} />}
            </RadioGroup>
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="contained" disableElevation onClick={save} disabled={busy} data-testid="opex-budget-save">
            Save
          </Button>
        </DialogActions>
      </Dialog>
      {dialog}
    </>
  );
};

const BudgetRow = ({ name, cell, month, onSet, canEdit, big = false }: { name: string; cell: BudgetCell; month: string; onSet: () => void; canEdit: boolean; big?: boolean }) => {
  const tone = budgetTone(cell.projectedPct ?? null);
  return (
    <Box sx={{ py: big ? 0 : 1.25 }} data-testid="opex-budget-row">
      <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
        <Box sx={{ minWidth: 0 }}>
          <Typography sx={{ fontSize: big ? 16 : 14, fontWeight: big ? 600 : 500 }}>{name}</Typography>
          <Muted sx={{ fontSize: 12 }}>
            {cell.budget !== null ? (
              <>
                Budget {money(cell.budget)} · {sourceText(cell, month)}
                {cell.projectedPct !== null && cell.projectedPct !== undefined && (
                  <Box component="span" sx={{ color: TONES[tone].fg, fontWeight: 500 }}>
                    {" "}· projected {pct(cell.projectedPct)}
                  </Box>
                )}
              </>
            ) : (
              <>No budget · {money(cell.projected)} projected</>
            )}
          </Muted>
        </Box>
        {canEdit && (
          <Button size="small" variant={cell.budget === null ? "outlined" : "text"} onClick={onSet} sx={{ textTransform: "none", flexShrink: 0 }}>
            {cell.budget === null ? "Set budget" : "Change"}
          </Button>
        )}
      </Stack>
      {cell.budget !== null && (
        <Box sx={{ mt: 1 }}>
          <BudgetBar budget={cell.budget} spent={cell.spent} projected={cell.projected} />
        </Box>
      )}
    </Box>
  );
};

export const BudgetsPage = ({ month, setMonth }: { month: string; setMonth: (m: string) => void }) => {
  const { me, version, categoryName } = useOpex();
  const from = addMonths(month, -5) < me.recordsStart ? me.recordsStart : addMonths(month, -5);
  const { data, error, loading, reload } = useLoad(() => api.budgets(from, month), [from, month, version]);
  const [target, setTarget] = useState<{ categoryId: number | null; name: string; cell: BudgetCell } | null>(null);
  if (error && !data) return <ErrorNote error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  const cur = data.months[data.months.length - 1];
  const cats = cur.categories
    .filter((c) => {
      const cat = data.categories.find((x) => x.id === c.categoryId);
      return !cat?.archivedAt || c.budget !== null || c.projected !== 0;
    })
    .sort((a, b) => (a.budget === null ? 1 : 0) - (b.budget === null ? 1 : 0) || b.projected - a.projected);
  return (
    <Stack spacing={2.5}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" useFlexGap spacing={1}>
        <MonthSwitcher month={month} onChange={setMonth} min={me.recordsStart} max={addMonths(me.currentMonth, 12)} />
        {loading && <Muted>Loading…</Muted>}
      </Stack>
      {cur.phase === "past" && <Muted>{monthLabel(month)} has ended: changing its budget is a correction (you'll be asked for a reason).</Muted>}
      <Card testId="opex-budget-overall">
        <BudgetRow
          big
          name="Overall"
          cell={cur.overall}
          month={month}
          canEdit={me.canEdit}
          onSet={() => setTarget({ categoryId: null, name: "Overall", cell: cur.overall })}
        />
        {cur.overall.budget !== null && <Muted sx={{ fontSize: 12, mt: 1 }}>The month-end projection includes the usual one-time spending.</Muted>}
      </Card>
      <Card title="Categories" pad={2.5}>
        <Stack divider={<Box sx={{ borderTop: `1px solid ${C.line}` }} />}>
          {cats.map((c) => (
            <BudgetRow key={c.categoryId} name={categoryName(c.categoryId)} cell={c} month={month} canEdit={me.canEdit} onSet={() => setTarget({ categoryId: c.categoryId, name: categoryName(c.categoryId), cell: c })} />
          ))}
        </Stack>
      </Card>
      {data.months.length > 1 && (
        <Card title="Recent months">
          <Box sx={{ overflowX: "auto" }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Month</TableCell>
                  <TableCell align="right">Budget</TableCell>
                  <TableCell align="right">Spent / projected</TableCell>
                  <TableCell align="right">Difference</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.months.map((m) => {
                  const o = m.overall;
                  const diff = o.budget === null ? null : o.budget - o.projected;
                  return (
                    <TableRow key={m.month} hover selected={m.month === month} onClick={() => setMonth(m.month)} sx={{ cursor: "pointer" }}>
                      <TableCell>{shortMonth(m.month)}</TableCell>
                      <TableCell align="right">{o.budget === null ? "—" : money(o.budget, { whole: true })}</TableCell>
                      <TableCell align="right">{money(m.phase === "past" ? o.spent : o.projected, { whole: true })}</TableCell>
                      <TableCell align="right" sx={{ color: diff === null ? C.muted : diff < 0 ? TONES.bad.fg : TONES.ok.fg }}>
                        {diff === null ? "—" : diff < 0 ? `${money(-diff, { whole: true })} over` : `${money(diff, { whole: true })} under`}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Box>
        </Card>
      )}
      <SetDialog target={target} month={month} onClose={() => setTarget(null)} />
    </Stack>
  );
};
