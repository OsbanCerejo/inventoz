// Expenses: the month's payments by date, the amounts waiting to be filled in (typed right in the list), what's
// coming up, and every expense (running, ended, deleted). A row opens the expense's drawer.
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Box, Button, Chip, InputAdornment, MenuItem, Stack, Tab, Tabs, TextField, Typography, useMediaQuery } from "@mui/material";
import SearchIcon from "@mui/icons-material/Search";
import { toast } from "react-toastify";
import {
  addDays,
  addMonths,
  centsToInput,
  dateLabel,
  ESTIMATE_LABEL,
  FREQUENCY_SHORT,
  groupByDate,
  KIND_LABEL,
  lastDay,
  money,
  monthLabel,
  newRequestId,
  occurrenceKey,
  parseAmount,
  STATE_LABEL,
  weekday,
  type Occurrence,
} from "./logic";
import { api, type ExpenseSummary } from "./api";
import { Amount, Card, Empty, ErrorNote, Loading, MonthSwitcher, Muted, StatusChip, ToneChip } from "./ui";
import { C, useLoad, useOpex } from "./core";
import { useSaver } from "./saving";

type View = "month" | "waiting" | "upcoming" | "all" | "deleted";
const VIEWS: { key: View; label: string; short: string }[] = [
  { key: "month", label: "Month", short: "Month" },
  { key: "waiting", label: "Waiting for amounts", short: "To fill in" },
  { key: "upcoming", label: "Coming up", short: "Coming up" },
  { key: "all", label: "All expenses", short: "All" },
  { key: "deleted", label: "Deleted", short: "Deleted" },
];

const Filters = ({ q, setQ, categoryId, setCategoryId, kind, setKind, kinds }: { q: string; setQ: (v: string) => void; categoryId: string; setCategoryId: (v: string) => void; kind: string; setKind: (v: string) => void; kinds: { value: string; label: string }[] }) => {
  const { categories } = useOpex();
  return (
    <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
      <TextField
        size="small"
        placeholder="Search name, paid to, notes"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        InputProps={{ startAdornment: <InputAdornment position="start"><SearchIcon fontSize="small" /></InputAdornment> }}
        sx={{ flex: 1, bgcolor: "#fff" }}
        inputProps={{ "aria-label": "Search" }}
      />
      <TextField size="small" select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} sx={{ minWidth: 190, bgcolor: "#fff" }} SelectProps={{ displayEmpty: true }} inputProps={{ "aria-label": "Category" }}>
        <MenuItem value="">All categories</MenuItem>
        {categories.map((c) => (
          <MenuItem key={c.id} value={String(c.id)}>
            {c.name}
            {c.archivedAt ? " (archived)" : ""}
          </MenuItem>
        ))}
      </TextField>
      <TextField size="small" select value={kind} onChange={(e) => setKind(e.target.value)} sx={{ minWidth: 170, bgcolor: "#fff" }} SelectProps={{ displayEmpty: true }} inputProps={{ "aria-label": "Kind" }}>
        <MenuItem value="">All kinds</MenuItem>
        {kinds.map((k) => (
          <MenuItem key={k.value} value={k.value}>
            {k.label}
          </MenuItem>
        ))}
      </TextField>
    </Stack>
  );
};

const NATURE_KINDS = [
  { value: "fixed", label: "Fixed repeating" },
  { value: "variable", label: "Variable repeating" },
  { value: "allocated", label: "Spread purchases" },
  { value: "one_time", label: "One-time" },
];

const OccurrenceRow = ({ o, onOpen, showDate = false }: { o: Occurrence; onOpen: () => void; showDate?: boolean }) => {
  const { categoryName, me } = useOpex();
  return (
    <Stack direction="row" alignItems="center" spacing={1.5} onClick={onOpen} sx={{ px: 1.5, py: 1, cursor: "pointer", borderRadius: 2, "&:hover": { bgcolor: "#f5f7fb" } }} data-testid="opex-occurrence">
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography sx={{ fontSize: 14, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.name}</Typography>
        <Muted sx={{ fontSize: 12 }}>
          {showDate ? `${dateLabel(o.date, me.today.slice(0, 4))} · ` : ""}
          {categoryName(o.categoryId)}
          {o.part ? ` · part ${o.part.index} of ${o.part.of}` : ""}
          {o.moved ? ` · due ${dateLabel(o.scheduledDate)}` : ""}
          {o.note ? ` · ${o.note}` : ""}
        </Muted>
      </Box>
      {o.status !== "recorded" && <StatusChip status={o.status} />}
      <Amount cents={o.amount} strong muted={o.status === "skipped"} sx={{ minWidth: 84, textAlign: "right", textDecoration: o.status === "skipped" ? "line-through" : "none" }} />
    </Stack>
  );
};

const MonthList = ({ month, setMonth }: { month: string; setMonth: (m: string) => void }) => {
  const { me, version, openExpense } = useOpex();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const categoryId = params.get("categoryId") || "";
  const kind = params.get("kind") || "";
  const setParam = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const { data, error, loading, reload } = useLoad(() => api.occurrences({ from: `${month}-01`, to: lastDay(month), categoryId: categoryId || undefined, kind: kind || undefined, q: q.trim() || undefined }), [month, categoryId, kind, q, version]);
  const groups = useMemo(() => groupByDate(data?.items || [], true), [data]);
  const totals = useMemo(() => {
    const t = { recorded: 0, estimated: 0, upcoming: 0 };
    for (const o of data?.items || []) if (o.status !== "skipped") t[o.status as keyof typeof t] += o.amount;
    return t;
  }, [data]);
  return (
    <Stack spacing={2}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" useFlexGap spacing={1}>
        <MonthSwitcher month={month} onChange={setMonth} min={me.recordsStart} max={addMonths(me.currentMonth, 12)} />
        {data && (
          <Stack direction="row" spacing={2} alignItems="baseline">
            <Muted>{data.count} {data.count === 1 ? "cost" : "costs"}</Muted>
            <Typography sx={{ fontWeight: 650, fontSize: 18, fontVariantNumeric: "tabular-nums" }} data-testid="opex-list-total">
              {money(data.total)}
            </Typography>
          </Stack>
        )}
      </Stack>
      <Filters q={q} setQ={setQ} categoryId={categoryId} setCategoryId={(v) => setParam("categoryId", v)} kind={kind} setKind={(v) => setParam("kind", v)} kinds={NATURE_KINDS} />
      {data && (totals.estimated !== 0 || totals.upcoming !== 0) && (
        <Muted>
          {money(totals.recorded)} recorded{totals.estimated ? ` · ${money(totals.estimated)} estimated` : ""}
          {totals.upcoming ? ` · ${money(totals.upcoming)} still scheduled` : ""}
        </Muted>
      )}
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !groups.length && <Empty>Nothing in {monthLabel(month)}{q || categoryId || kind ? " with these filters" : ""}.</Empty>}
      <Stack spacing={1.5}>
        {groups.map((g) => (
          <Card key={g.date} pad={1}>
            <Stack direction="row" justifyContent="space-between" sx={{ px: 1.5, pt: 0.5, pb: 0.25 }}>
              <Muted sx={{ fontWeight: 600, color: "#3a4555" }}>
                {weekday(g.date)}, {dateLabel(g.date, me.today.slice(0, 4))}
                {g.date === me.today ? " · today" : ""}
              </Muted>
              <Muted sx={{ fontVariantNumeric: "tabular-nums" }}>{money(g.total)}</Muted>
            </Stack>
            {g.items.map((o) => (
              <OccurrenceRow key={occurrenceKey(o)} o={o} onOpen={() => openExpense(o.expenseId)} />
            ))}
          </Card>
        ))}
      </Stack>
    </Stack>
  );
};

/** One waiting payment with its amount box: Enter or Save fills it in. */
const WaitingRow = ({ o, rowVersion, onSaved, mobile }: { o: Occurrence; rowVersion: number; onSaved: (expenseId: number, rowVersion: number) => void; mobile: boolean }) => {
  const { categoryName, me, openExpense } = useOpex();
  const { run, busy, dialog } = useSaver();
  const [value, setValue] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const requestId = useRef(newRequestId());
  const save = async () => {
    const a = parseAmount(value, { allowZero: true });
    if (!a.ok) {
      setErr(a.message);
      return;
    }
    let newVersion = rowVersion;
    const ok = await run(async (reason) => {
      const r = await api.change(o.expenseId, rowVersion, { type: "entry", scheduledDate: o.scheduledDate, amount: a.text }, reason, reason ? undefined : requestId.current);
      newVersion = r.rowVersion;
      return r;
    });
    if (ok) {
      toast.success(`${o.name}, ${dateLabel(o.date)}: ${money(a.cents)}`);
      onSaved(o.expenseId, newVersion);
    }
  };
  return (
    <Stack direction={mobile ? "column" : "row"} spacing={mobile ? 1 : 2} alignItems={mobile ? "stretch" : "center"} sx={{ px: 1.5, py: 1.25 }} data-testid="opex-waiting-row">
      <Box sx={{ flex: 1, minWidth: 0, cursor: "pointer" }} onClick={() => openExpense(o.expenseId)}>
        <Typography sx={{ fontSize: 14, fontWeight: 500 }}>{o.name}</Typography>
        <Muted sx={{ fontSize: 12 }}>
          {dateLabel(o.date, me.today.slice(0, 4))} · {categoryName(o.categoryId)} · estimated {money(o.amount)}
          {o.estimate ? ` (${(ESTIMATE_LABEL as Record<string, string>)[o.estimate.method] || o.estimate.method})` : ""}
        </Muted>
      </Box>
      <Stack direction="row" spacing={1} alignItems="flex-start">
        <TextField
          size="small"
          placeholder={centsToInput(o.amount)}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setErr(null);
          }}
          onKeyDown={(e) => e.key === "Enter" && save()}
          error={!!err}
          helperText={err || undefined}
          InputProps={{ startAdornment: <InputAdornment position="start">$</InputAdornment> }}
          inputProps={{ inputMode: "decimal", "aria-label": `Amount paid for ${o.name} on ${o.date}`, "data-testid": "opex-waiting-amount" }}
          sx={{ width: mobile ? "100%" : 150 }}
          disabled={!me.canEdit}
        />
        {me.canEdit && (
          <Button variant="contained" disableElevation onClick={save} disabled={busy || !value.trim()} data-testid="opex-waiting-save">
            Save
          </Button>
        )}
      </Stack>
      {dialog}
    </Stack>
  );
};

const WaitingList = () => {
  const { me, version } = useOpex();
  const mobile = useMediaQuery("(max-width:700px)");
  // Loaded once per visit (and after a change made elsewhere); a saved row leaves the list at once.
  const { data, error, loading, reload } = useLoad(() => api.occurrences({ status: "estimated", to: me.today }), [version]);
  const [done, setDone] = useState<Set<string>>(new Set());
  const [versions, setVersions] = useState<Map<number, number>>(new Map());
  useEffect(() => {
    setDone(new Set());
    setVersions(new Map());
  }, [data]);
  const items = (data?.items || []).filter((o) => !done.has(occurrenceKey(o)));
  const total = items.reduce((s, o) => s + o.amount, 0);
  return (
    <Stack spacing={2}>
      <Box>
        <Typography sx={{ fontSize: 15, fontWeight: 600 }}>
          {items.length ? `${items.length} ${items.length === 1 ? "amount" : "amounts"} to fill in` : "Nothing waiting"}
        </Typography>
        <Muted>
          {items.length ? `Variable costs already due are counted at their estimate (${money(total)} in all) until you enter what was paid. Entering an amount for an ended month is noted in the history.` : "Every variable cost that is due has its amount."}
        </Muted>
      </Box>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {items.length > 0 && (
        <Card pad={0.5} testId="opex-waiting">
          {items.map((o, i) => (
            <Box key={occurrenceKey(o)} sx={{ borderTop: i ? `1px solid ${C.line}` : "none" }}>
              <WaitingRow
                o={o}
                mobile={mobile}
                rowVersion={versions.get(o.expenseId) ?? o.rowVersion}
                onSaved={(expenseId, rv) => {
                  setVersions((m) => new Map(m).set(expenseId, rv));
                  setDone((d) => new Set(d).add(occurrenceKey(o)));
                }}
              />
            </Box>
          ))}
        </Card>
      )}
    </Stack>
  );
};

const UpcomingList = () => {
  const { me, version, openExpense } = useOpex();
  const [days, setDays] = useState(30);
  const { data, error, loading, reload } = useLoad(() => api.occurrences({ status: "upcoming", from: addDays(me.today, 1), to: addDays(me.today, days) }), [days, version]);
  const groups = useMemo(() => groupByDate(data?.items || []), [data]);
  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
        {[7, 30, 90].map((d) => (
          <Chip key={d} label={`Next ${d} days`} onClick={() => setDays(d)} color={days === d ? "primary" : "default"} variant={days === d ? "filled" : "outlined"} />
        ))}
        {data && (
          <Typography sx={{ ml: "auto !important", fontWeight: 650, fontVariantNumeric: "tabular-nums" }}>
            {money(data.total)}
          </Typography>
        )}
      </Stack>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !groups.length && <Empty>Nothing scheduled.</Empty>}
      {groups.map((g) => (
        <Card key={g.date} pad={1}>
          <Stack direction="row" justifyContent="space-between" sx={{ px: 1.5, pt: 0.5 }}>
            <Muted sx={{ fontWeight: 600, color: "#3a4555" }}>
              {weekday(g.date)}, {dateLabel(g.date, me.today.slice(0, 4))}
            </Muted>
            <Muted>{money(g.total)}</Muted>
          </Stack>
          {g.items.map((o) => (
            <OccurrenceRow key={occurrenceKey(o)} o={o} onOpen={() => openExpense(o.expenseId)} />
          ))}
        </Card>
      ))}
    </Stack>
  );
};

const ExpenseRow = ({ e }: { e: ExpenseSummary }) => {
  const { categoryName, openExpense, me } = useOpex();
  const thisYear = me.today.slice(0, 4);
  let main = money(e.amount);
  let sub = "";
  if (e.kind === "recurring") {
    main = `${money(e.amount)}${e.frequency ? FREQUENCY_SHORT[e.frequency] : ""}`;
    sub = e.state === "running" ? `Next ${dateLabel(e.nextDate, thisYear)}${e.endsOn ? ` · ends ${dateLabel(e.endsOn, thisYear)}` : ""}` : e.endedOn ? `Ended ${dateLabel(e.endedOn, thisYear)}` : "";
  } else if (e.kind === "allocated" && e.allocation) {
    main = `${money(e.allocation.monthly)}/month`;
    sub = `${money(e.allocation.total)} paid · ${e.allocation.monthsDone} of ${e.allocation.months} months`;
  } else if (e.kind === "one_time") {
    sub = dateLabel(e.date, thisYear);
  }
  return (
    <Stack direction="row" alignItems="center" spacing={1.5} onClick={() => openExpense(e.id)} sx={{ px: 1.5, py: 1.1, cursor: "pointer", "&:hover": { bgcolor: "#f5f7fb" } }} data-testid="opex-expense-row">
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography sx={{ fontSize: 14, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.name}</Typography>
          {e.waiting > 0 && <ToneChip tone="warn" label={`${e.waiting} to fill in`} />}
        </Stack>
        <Muted sx={{ fontSize: 12 }}>
          {KIND_LABEL[e.kind]}
          {e.isVariable ? " (varies)" : ""} · {categoryName(e.categoryId)}
          {sub ? ` · ${sub}` : ""}
        </Muted>
      </Box>
      {e.state !== "running" && e.state !== "recorded" && <ToneChip tone={e.state === "deleted" ? "bad" : "neutral"} label={STATE_LABEL[e.state] || e.state} />}
      <Typography sx={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{main}</Typography>
    </Stack>
  );
};

const AllList = ({ deleted }: { deleted: boolean }) => {
  const { version } = useOpex();
  const [q, setQ] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [kind, setKind] = useState("");
  const [state, setState] = useState(deleted ? "deleted" : "");
  useEffect(() => setState(deleted ? "deleted" : ""), [deleted]);
  const { data, error, loading, reload } = useLoad(() => api.expenses({ q: q.trim() || undefined, categoryId: categoryId || undefined, kind: kind || undefined, state: state || undefined }), [q, categoryId, kind, state, version]);
  const items = data?.items || [];
  const order = (e: ExpenseSummary) => (e.state === "running" ? 0 : e.state === "not_started" || e.state === "upcoming" ? 1 : e.state === "recorded" ? 2 : 3);
  const sorted = [...items].sort((a, b) => order(a) - order(b) || (b.monthly ?? b.amount) - (a.monthly ?? a.amount) || a.name.localeCompare(b.name));
  return (
    <Stack spacing={2}>
      <Filters q={q} setQ={setQ} categoryId={categoryId} setCategoryId={setCategoryId} kind={kind} setKind={setKind} kinds={[{ value: "recurring", label: "Repeating" }, { value: "allocated", label: "Spread" }, { value: "one_time", label: "One-time" }]} />
      {!deleted && (
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          {[
            ["", "All"],
            ["running", "Running"],
            ["ended", "Ended"],
            ["not_started", "Starts later"],
            ["finished", "Fully spread"],
          ].map(([v, l]) => (
            <Chip key={v} label={l} size="small" onClick={() => setState(v)} color={state === v ? "primary" : "default"} variant={state === v ? "filled" : "outlined"} />
          ))}
        </Stack>
      )}
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data && !sorted.length && <Empty>{deleted ? "No deleted expenses." : "No expenses yet. Add the first one with Add expense."}</Empty>}
      {sorted.length > 0 && (
        <Card pad={0.5}>
          {sorted.map((e, i) => (
            <Box key={e.id} sx={{ borderTop: i ? `1px solid ${C.line}` : "none" }}>
              <ExpenseRow e={e} />
            </Box>
          ))}
        </Card>
      )}
    </Stack>
  );
};

export const ExpensesPage = ({ month, setMonth }: { month: string; setMonth: (m: string) => void }) => {
  const [params, setParams] = useSearchParams();
  const { openExpense } = useOpex();
  const view = (params.get("view") as View) || "month";
  const openId = params.get("open");
  const monthParam = params.get("month");
  useEffect(() => {
    if (monthParam && /^\d{4}-\d{2}$/.test(monthParam) && monthParam !== month) setMonth(monthParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthParam]);
  useEffect(() => {
    if (openId && /^\d+$/.test(openId)) {
      openExpense(Number(openId));
      const next = new URLSearchParams(params);
      next.delete("open");
      setParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);
  const setView = (v: View) => setParams(v === "month" ? {} : { view: v }, { replace: true });
  const narrow = useMediaQuery("(max-width:700px)");
  return (
    <Stack spacing={2}>
      <Tabs value={view} onChange={(_, v) => setView(v)} variant="scrollable" scrollButtons={false} sx={{ minHeight: 40, "& .MuiTab-root": { minHeight: 40, textTransform: "none", fontWeight: 500, minWidth: 0, px: { xs: 1.25, sm: 2 } } }}>
        {VIEWS.map((v) => (
          <Tab key={v.key} value={v.key} label={narrow ? v.short : v.label} data-testid={`opex-view-${v.key}`} />
        ))}
      </Tabs>
      {view === "month" && <MonthList month={month} setMonth={(m) => { setMonth(m); if (monthParam) { const n = new URLSearchParams(params); n.delete("month"); setParams(n, { replace: true }); } }} />}
      {view === "waiting" && <WaitingList />}
      {view === "upcoming" && <UpcomingList />}
      {view === "all" && <AllList deleted={false} />}
      {view === "deleted" && <AllList deleted />}
    </Stack>
  );
};

