// Overview: what it costs to keep the business running. The typical month (and per day and per year), the chosen
// month (so far / expected, daily so far vs projected daily), needs attention, the last 12 months and 3 ahead, next
// month's forecast, categories against budgets, comparisons and what's coming up. Every figure comes from the server.
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Box, Button, Divider, IconButton, Stack, Table, TableBody, TableCell, TableHead, TableRow, ToggleButton, ToggleButtonGroup, Tooltip, Typography } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from "recharts";
import { addMonths, alertText, changePct, compactMoney, dateLabel, money, monthLabel, monthName, pct, shortMonth, signedMoney } from "./logic";
import { api, type MonthView, type Overview, type Typical } from "./api";
import { Amount, Big, BudgetBar, Card, ErrorNote, Loading, MonthSwitcher, Muted, Row, StatusBar, ToneChip } from "./ui";
import { C, TONES, useLoad, useOpex } from "./core";

const SEVERITY_TONE = { critical: "bad", warning: "warn", info: "info" } as const;

const TypicalCard = ({ t, onOpen }: { t: Typical; onOpen: (id: number) => void }) => {
  const [open, setOpen] = useState(false);
  const { categoryName } = useOpex();
  const line = (label: string, amount: number, hint?: string, list?: Typical["lines"]["fixed"]) => (
    <>
      <Row label={label} value={money(amount)} hint={hint} />
      {open && list && list.length > 0 && (
        <Box sx={{ pl: 2, pb: 0.5 }}>
          {list
            .slice()
            .sort((a, b) => b.amount - a.amount)
            .map((l) => (
              <Row
                key={l.expenseId}
                onClick={() => onOpen(l.expenseId)}
                label={<Box component="span" sx={{ fontSize: 13 }}>{l.name}</Box>}
                hint={`${categoryName(l.categoryId)}${l.part ? ` · part ${l.part.index} of ${l.part.of}` : ""}${l.endsWithin12Months ? ` · ends ${l.endsOn ? dateLabel(l.endsOn) : l.endMonth ? monthLabel(l.endMonth) : ""}` : ""}`}
                value={<Box component="span" sx={{ fontSize: 13 }}>{money(l.amount)}</Box>}
              />
            ))}
        </Box>
      )}
    </>
  );
  return (
    <Card title="Typical month" testId="opex-typical">
      <Big cents={t.total} size={34} whole />
      <Muted sx={{ mt: 0.5 }}>
        About <b style={{ color: C.ink }}>{money(t.perDay)}</b> a day · {money(t.yearlyRate, { whole: true })} a year at this rate
      </Muted>
      <Divider sx={{ my: 1.5 }} />
      {line("Fixed repeating", t.totals.fixed, undefined, t.lines.fixed)}
      {line("Variable repeating", t.totals.variable, "Current estimates", t.lines.variable)}
      {line("Spread purchases", t.totals.allocated, "This month's part", t.lines.allocated)}
      {t.oneOffs.available ? (
        <Row
          label="Usual one-time spending"
          value={money(t.totals.oneOffs)}
          hint={`Average of ${t.oneOffs.months} ${t.oneOffs.months === 1 ? "month" : "months"} (${shortMonth(t.oneOffs.from!)} – ${shortMonth(t.oneOffs.to!)})${t.oneOffs.excluded ? `, ${money(t.oneOffs.excluded)} unusual left out` : ""}`}
        />
      ) : (
        <Row label="Usual one-time spending" value={<Muted>Not enough history</Muted>} hint="Shown once a full month has ended" />
      )}
      {t.endingWithin12Months > 0 && <Muted sx={{ fontSize: 12, mt: 1 }}>{money(t.endingWithin12Months)} of it ends within 12 months.</Muted>}
      <Button size="small" onClick={() => setOpen((o) => !o)} sx={{ textTransform: "none", px: 0, mt: 0.5, whiteSpace: "nowrap" }}>
        {open ? "Hide the expenses" : "Show each expense"}
      </Button>
    </Card>
  );
};

const MonthCard = ({ v, o }: { v: MonthView; o: Overview }) => {
  const name = monthName(v.month);
  const usual = v.usualOneOffs;
  return (
    <Card title={v.phase === "current" ? `${name} so far` : v.phase === "past" ? `${monthLabel(v.month)}` : `${monthLabel(v.month)} forecast`} testId="opex-month-card">
      {v.phase === "current" && (
        <>
          <Big cents={v.toDate} size={34} whole />
          <Muted sx={{ mt: 0.5 }}>
            Expected by month-end: <b style={{ color: C.ink }}>{money(v.expected)}</b>
          </Muted>
          <Box sx={{ my: 1.5 }}>
            <StatusBar recorded={v.recorded} estimated={v.estimated} upcoming={v.upcoming} />
          </Box>
          <Row label="Recorded" value={money(v.recorded)} />
          {v.estimated !== 0 && <Row label="Estimated (amounts to fill in)" value={money(v.estimated)} />}
          <Row label="Still scheduled" value={money(v.upcoming)} />
          {usual.available ? (
            <Row label="Usual one-time still expected" value={money(usual.amount)} hint={usual.enteredAhead ? `${money(usual.share)} for ${usual.daysLeft} days left, less ${money(usual.enteredAhead)} already entered` : `For the ${usual.daysLeft} days left`} />
          ) : (
            <Row label="Usual one-time still expected" value={<Muted>Not enough history</Muted>} />
          )}
          <Divider sx={{ my: 1 }} />
          <Row label="Per day so far" value={money(v.daily.soFar)} hint={`${money(v.toDate)} over ${v.daily.daysElapsed} ${v.daily.daysElapsed === 1 ? "day" : "days"}`} strong />
          <Row label="Projected per day, whole month" value={money(v.daily.projected)} hint={`${money(v.expected)} over ${v.days} days`} />
        </>
      )}
      {v.phase === "past" && (
        <>
          <Big cents={v.scheduled} size={34} whole />
          <Muted sx={{ mt: 0.5 }}>
            {money(v.daily.month)} a day over {v.days} days
          </Muted>
          <Box sx={{ my: 1.5 }}>
            <StatusBar recorded={v.recorded} estimated={v.estimated} upcoming={0} />
          </Box>
          <Row label="Recorded" value={money(v.recorded)} />
          {v.estimated !== 0 && <Row label="Estimated (amounts to fill in)" value={money(v.estimated)} />}
          {(o.corrections > 0 || o.lateEntries > 0) && (
            <Box sx={{ mt: 1 }}>
              <ToneChip tone="warn" label={`Changed after it ended: ${[o.corrections && `${o.corrections} ${o.corrections === 1 ? "correction" : "corrections"}`, o.lateEntries && `${o.lateEntries} added late`].filter(Boolean).join(", ")}`} />
            </Box>
          )}
        </>
      )}
      {v.phase === "future" && <ForecastLines v={v} />}
    </Card>
  );
};

/** Next month (or any future month): commitments, estimates, then the usual one-offs on their own line. */
const ForecastLines = ({ v }: { v: MonthView }) => {
  const usual = v.usualOneOffs;
  const estimatedVariable = v.lines.variable.amount;
  return (
    <>
      <Big cents={v.expected} size={30} whole />
      <Muted sx={{ mt: 0.5, mb: 1 }}>Expected, usual one-time spending included</Muted>
      <Row label="Fixed repeating" value={money(v.lines.fixed.amount)} />
      <Row label="Variable repeating" value={money(estimatedVariable)} hint={v.lines.variable.estimated ? "Estimated" : undefined} />
      <Row label="Spread purchases" value={money(v.lines.allocated.amount)} />
      {v.lines.oneTime.count > 0 && <Row label="One-time already entered" value={money(v.lines.oneTime.amount)} />}
      <Divider sx={{ my: 0.75 }} />
      <Row label="Scheduled and estimated" value={money(v.scheduled)} strong />
      {usual.available ? (
        <Row label="Usual one-time spending" value={money(usual.amount)} hint={usual.enteredAhead ? `${money(usual.share)} average, less ${money(usual.enteredAhead)} already entered` : `Average of ${usual.months} ${usual.months === 1 ? "month" : "months"}`} />
      ) : (
        <Row label="Usual one-time spending" value={<Muted>Not enough history</Muted>} />
      )}
      <Divider sx={{ my: 0.75 }} />
      <Row label="Expected total" value={money(v.expected)} strong />
      <Muted sx={{ mt: 0.5, fontSize: 12 }}>{money(v.daily.projected)} a day</Muted>
    </>
  );
};

const HatchDefs = () => (
  <defs>
    <pattern id="opex-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="6" height="6" fill={C.barSoft} />
      <rect width="3" height="6" fill={C.bar} />
    </pattern>
  </defs>
);

const MonthsChart = ({ o, month, onPick }: { o: Overview; month: string; onPick: (m: string) => void }) => {
  const [asTable, setAsTable] = useState(false);
  const data = o.chart.map((c) => ({ ...c, label: shortMonth(c.month), upcomingPlain: c.upcoming }));
  const typical = o.typicalNow ?? o.typical.total;
  return (
    <Card
      title="Month by month"
      action={
        <ToggleButtonGroup size="small" exclusive value={asTable ? "table" : "chart"} onChange={(_, v) => v && setAsTable(v === "table")}>
          <ToggleButton value="chart" sx={{ textTransform: "none", py: 0.25 }}>Chart</ToggleButton>
          <ToggleButton value="table" sx={{ textTransform: "none", py: 0.25 }}>Table</ToggleButton>
        </ToggleButtonGroup>
      }
      testId="opex-chart"
    >
      {!asTable ? (
        <>
          <Box sx={{ height: 240, ml: -1 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%" onClick={(e: unknown) => {
                const p = e as { activePayload?: { payload: { month: string } }[] } | null;
                if (p?.activePayload?.[0]) onPick(p.activePayload[0].payload.month);
              }}>
                <HatchDefs />
                <CartesianGrid vertical={false} stroke="#eef1f5" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: C.muted }} interval="preserveStartEnd" />
                <YAxis tickFormatter={(v: number) => compactMoney(v)} tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: C.muted }} width={48} />
                <ChartTooltip
                  cursor={{ fill: "rgba(47,91,211,0.06)" }}
                  content={({ active, payload }) => {
                    if (!active || !payload || !payload.length) return null;
                    const p = payload[0].payload as (typeof data)[number];
                    return (
                      <Box sx={{ bgcolor: "#fff", border: `1px solid ${C.line}`, borderRadius: 2, p: 1.25, boxShadow: "0 4px 16px rgba(20,30,50,0.08)", minWidth: 180 }}>
                        <Typography sx={{ fontWeight: 600, fontSize: 13, mb: 0.5 }}>{monthLabel(p.month)}</Typography>
                        {p.recorded !== 0 && <Row label="Recorded" value={money(p.recorded)} />}
                        {p.estimated !== 0 && <Row label="Estimated" value={money(p.estimated)} />}
                        {p.upcoming !== 0 && <Row label="Scheduled" value={money(p.upcoming)} />}
                        <Row label="Total" value={money(p.total)} strong />
                      </Box>
                    );
                  }}
                />
                <ReferenceLine y={typical} stroke={C.muted} strokeDasharray="4 4" ifOverflow="extendDomain" label={{ value: "Typical", position: "insideTopRight", fontSize: 11, fill: C.muted }} />
                <Bar dataKey="recorded" stackId="m" fill={C.bar} isAnimationActive={false} cursor="pointer">
                  {data.map((d) => (
                    <Cell key={d.month} fillOpacity={d.month === month ? 1 : 0.78} />
                  ))}
                </Bar>
                <Bar dataKey="estimated" stackId="m" fill="url(#opex-hatch)" isAnimationActive={false} cursor="pointer" />
                <Bar dataKey="upcomingPlain" stackId="m" fill={C.barSoft} radius={[4, 4, 0, 0]} isAnimationActive={false} cursor="pointer">
                  {data.map((d) => (
                    <Cell key={d.month} stroke={d.month === month ? C.accent : "none"} strokeWidth={d.month === month ? 1.5 : 0} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </Box>
          <Stack direction="row" spacing={2} sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
            {[
              { label: "Recorded", sw: { bgcolor: C.bar } },
              { label: "Estimated", sw: { background: `repeating-linear-gradient(45deg, ${C.bar} 0 3px, ${C.barSoft} 3px 6px)` } },
              { label: "Scheduled", sw: { bgcolor: C.barSoft } },
              { label: `Typical month ${money(typical, { whole: true })}`, sw: { borderTop: `2px dashed ${C.muted}`, height: 0, mt: 0.75 } },
            ].map((l) => (
              <Stack key={l.label} direction="row" spacing={0.75} alignItems="center">
                <Box sx={{ width: 12, height: 12, borderRadius: 0.5, ...l.sw }} />
                <Muted sx={{ fontSize: 12 }}>{l.label}</Muted>
              </Stack>
            ))}
          </Stack>
          <Muted sx={{ fontSize: 12, mt: 0.5 }}>Click a month to see it. Usual one-time spending is not in the bars.</Muted>
        </>
      ) : (
        <Box sx={{ overflowX: "auto" }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Month</TableCell>
                <TableCell align="right">Recorded</TableCell>
                <TableCell align="right">Estimated</TableCell>
                <TableCell align="right">Scheduled</TableCell>
                <TableCell align="right">Total</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data.map((d) => (
                <TableRow key={d.month} hover selected={d.month === month} onClick={() => onPick(d.month)} sx={{ cursor: "pointer" }}>
                  <TableCell>{monthLabel(d.month)}</TableCell>
                  <TableCell align="right">{money(d.recorded)}</TableCell>
                  <TableCell align="right">{money(d.estimated)}</TableCell>
                  <TableCell align="right">{money(d.upcoming)}</TableCell>
                  <TableCell align="right" sx={{ fontWeight: 600 }}>{money(d.total)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
    </Card>
  );
};

const CategoriesCard = ({ o, onPick }: { o: Overview; onPick: (categoryId: number) => void }) => {
  const { categoryName } = useOpex();
  const v = o.view;
  const total = v.scheduled;
  const rows = o.budget.categories
    .filter((c) => c.projected !== 0 || c.spent !== 0 || c.budget !== null)
    .sort((a, b) => b.projected - a.projected);
  return (
    <Card title="By category" testId="opex-categories">
      {!rows.length && <Muted>Nothing in this month yet.</Muted>}
      <Stack spacing={1.5}>
        {rows.map((c) => (
          <Box key={c.categoryId} onClick={() => onPick(c.categoryId)} sx={{ cursor: "pointer", borderRadius: 1.5, p: 0.5, mx: -0.5, "&:hover": { bgcolor: "#f6f8fb" } }}>
            <Stack direction="row" justifyContent="space-between" alignItems="baseline">
              <Typography sx={{ fontSize: 14 }}>{categoryName(c.categoryId)}</Typography>
              <Typography sx={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                {money(c.projected)}
                {c.budget !== null && <Muted sx={{ display: "inline", fontWeight: 400, ml: 0.5 }}>of {money(c.budget, { whole: true })}</Muted>}
              </Typography>
            </Stack>
            {c.budget !== null ? (
              <Box sx={{ mt: 0.5 }}>
                <BudgetBar budget={c.budget} spent={c.spent} projected={c.projected} compact />
              </Box>
            ) : (
              <Box sx={{ mt: 0.5, height: 6, borderRadius: 99, bgcolor: "#edf0f5", overflow: "hidden" }}>
                <Box sx={{ width: `${total > 0 ? Math.max(0, Math.min(100, (c.projected * 100) / total)) : 0}%`, height: "100%", bgcolor: "#9fb3e6" }} />
              </Box>
            )}
          </Box>
        ))}
      </Stack>
    </Card>
  );
};

const CompareCard = ({ month }: { month: string }) => {
  const { me, version } = useOpex();
  const { data } = useLoad(() => api.compare({ month, from: addMonths(month, -11) < me.recordsStart ? me.recordsStart : addMonths(month, -11), to: month }), [month, version]);
  if (!data) return null;
  const vs = data.versus;
  const line = (label: string, other: number | null, note?: string) =>
    other === null ? (
      <Row label={label} value={<Muted>No data</Muted>} hint={note} />
    ) : (
      <Row
        label={label}
        hint={note ? `${note}: ${money(other)}` : money(other)}
        value={
          <Box component="span" sx={{ color: vs.total > other ? TONES.bad.fg : vs.total < other ? TONES.ok.fg : C.ink }}>
            {signedMoney(vs.total - other)}
            <Muted sx={{ display: "inline", ml: 0.75, fontSize: 12 }}>{pct(changePct(vs.total, other))}</Muted>
          </Box>
        }
      />
    );
  return (
    <Card title={`${monthLabel(month)} compared with`}>
      {line("Last month", vs.lastMonth)}
      {line(`Average of the ${vs.average3Months || 3} months before`, vs.average3)}
      {line("Same month last year", vs.sameMonthLastYear)}
      <Divider sx={{ my: 1 }} />
      <Row label={`${data.yearToDate.year} so far`} value={money(data.yearToDate.total)} hint={`${data.yearToDate.months} ${data.yearToDate.months === 1 ? "month" : "months"}`} />
      {data.averageMonth !== null && <Row label={`Average month (${data.months.length} months)`} value={money(data.averageMonth)} />}
      {data.top.length > 0 && (
        <>
          <Muted sx={{ mt: 1.5, mb: 0.5 }}>Biggest over these months</Muted>
          {data.top.map((t) => (
            <Row key={t.expenseId} label={<Box component="span" sx={{ fontSize: 13 }}>{t.name}</Box>} value={<Box component="span" sx={{ fontSize: 13 }}>{money(t.amount)}</Box>} />
          ))}
        </>
      )}
    </Card>
  );
};

export const OverviewPage = ({ month, setMonth }: { month: string; setMonth: (m: string) => void }) => {
  const { me, version, openExpense } = useOpex();
  const navigate = useNavigate();
  const { data: o, error, loading, reload } = useLoad(() => api.overview(month), [month, version]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const maxMonth = addMonths(me.currentMonth, 12);
  const thisYear = me.today.slice(0, 4);
  const alerts = useMemo(() => (o ? o.alerts.filter((a) => !hidden.has(a.key)) : []), [o, hidden]);

  const dismiss = (key: string, fingerprint: string) => {
    setHidden((h) => new Set(h).add(key));
    api.dismissAlert(key, fingerprint).catch(() => undefined);
  };

  if (error && !o) return <ErrorNote error={error} onRetry={reload} />;
  if (!o) return <Loading />;
  const isCurrent = month === me.currentMonth;

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" useFlexGap spacing={1}>
        <MonthSwitcher month={month} onChange={setMonth} min={me.recordsStart} max={maxMonth} />
        {!isCurrent && (
          <Button size="small" onClick={() => setMonth(me.currentMonth)} sx={{ textTransform: "none" }}>
            Back to this month
          </Button>
        )}
      </Stack>
      {loading && <Box sx={{ height: 0 }}><Loading /></Box>}

      <Box sx={{ display: "grid", gap: 2.5, alignItems: "start", gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))", lg: "repeat(3, minmax(0, 1fr))" } }}>
        <MonthCard v={o.view} o={o} />
        <TypicalCard t={o.typical} onOpen={openExpense} />
        <Stack spacing={2.5}>
          {o.budget.overall.budget !== null && (
            <Card title={`Budget for ${monthName(month)}`} testId="opex-budget">
              <Stack direction="row" alignItems="baseline" spacing={1}>
                <Big cents={o.budget.overall.budget} size={26} whole />
              </Stack>
              <Box sx={{ mt: 1.5 }}>
                <BudgetBar budget={o.budget.overall.budget} spent={o.budget.overall.spent} projected={o.budget.overall.projected} />
              </Box>
              <Muted sx={{ fontSize: 12, mt: 1 }}>Month-end projection includes the usual one-time spending.</Muted>
            </Card>
          )}
          {isCurrent && (
            <Card title="Needs attention" testId="opex-alerts" pad={2}>
              {!alerts.length && <Muted>All clear.</Muted>}
              <Stack spacing={1}>
                {alerts.slice(0, 6).map((a) => {
                  const t = alertText(a, thisYear);
                  return (
                    <Stack key={a.key} direction="row" spacing={1} alignItems="flex-start" sx={{ p: 1, borderRadius: 2, bgcolor: TONES[SEVERITY_TONE[a.severity]].bg }}>
                      <Box sx={{ flex: 1, cursor: t.link ? "pointer" : "default", minWidth: 0 }} onClick={() => t.link && navigate(t.link)}>
                        <Typography sx={{ fontSize: 14, fontWeight: 600, color: TONES[SEVERITY_TONE[a.severity]].fg }}>{t.title}</Typography>
                        <Typography sx={{ fontSize: 13, color: "#36404d" }}>{t.detail}</Typography>
                      </Box>
                      <Tooltip title="Hide until it changes">
                        <IconButton size="small" aria-label="Hide this alert" onClick={() => dismiss(a.key, a.fingerprint)}>
                          <CloseIcon fontSize="small" />
                        </IconButton>
                      </Tooltip>
                    </Stack>
                  );
                })}
              </Stack>
            </Card>
          )}
          {isCurrent && (
            <Card title={`${monthLabel(o.nextMonth.month)}`} testId="opex-next-month">
              <ForecastLines v={o.nextMonth} />
            </Card>
          )}
          {!isCurrent && o.typicalNow !== null && (
            <Card pad={2}>
              <Row label="Typical month today" value={money(o.typicalNow)} hint={`The typical month above is as of ${dateLabel(o.typical.asOf)}`} />
            </Card>
          )}
        </Stack>
      </Box>

      <MonthsChart o={o} month={month} onPick={setMonth} />

      <Box sx={{ display: "grid", gap: 2.5, alignItems: "start", gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))" } }}>
        <CategoriesCard o={o} onPick={(id) => navigate(`list?view=month&month=${month}&categoryId=${id}`)} />
        <CompareCard month={month} />
      </Box>

      <Box sx={{ display: "grid", gap: 2.5, alignItems: "start", gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))" } }}>
        <Card title="Coming up (30 days)" action={<Button size="small" onClick={() => navigate("list?view=upcoming")} sx={{ textTransform: "none" }}>See all</Button>}>
          {!o.comingUp.length && <Muted>Nothing scheduled.</Muted>}
          {o.comingUp.slice(0, 8).map((c) => (
            <Row
              key={`${c.expenseId}:${c.scheduledDate}`}
              onClick={() => openExpense(c.expenseId)}
              label={c.name}
              hint={`${dateLabel(c.date, thisYear)}${c.estimated ? " · estimated" : ""}`}
              value={<Amount cents={c.amount} />}
            />
          ))}
          {o.comingUp.length > 8 && <Muted sx={{ mt: 0.5 }}>and {o.comingUp.length - 8} more</Muted>}
        </Card>
        <Card title="Next 12 months, scheduled">
          <Big cents={o.next12.reduce((s, m) => s + m.scheduled, 0)} size={26} whole />
          <Muted sx={{ mt: 0.5, mb: 1 }}>
            What is already set up, estimates included ({money(o.next12.reduce((s, m) => s + m.estimated, 0), { whole: true })} of it). Usual one-time spending is not included. The yearly rate of the typical month is {money(o.typical.yearlyRate, { whole: true })}.
          </Muted>
          <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))", gap: 0.75 }}>
            {o.next12.map((m) => (
              <Box key={m.month} sx={{ p: 0.75, borderRadius: 1.5, bgcolor: "#f6f8fb", cursor: "pointer" }} onClick={() => setMonth(m.month)}>
                <Muted sx={{ fontSize: 11 }}>{shortMonth(m.month)}</Muted>
                <Typography sx={{ fontSize: 13, fontWeight: 500, fontVariantNumeric: "tabular-nums" }}>{money(m.scheduled, { whole: true })}</Typography>
              </Box>
            ))}
          </Box>
        </Card>
      </Box>
      {o.view.phase !== "past" && o.view.lines.oneTime.count > 0 && (
        <Muted sx={{ fontSize: 12 }}>
          {monthLabel(month)} has {o.view.lines.oneTime.count} one-time {o.view.lines.oneTime.count === 1 ? "expense" : "expenses"} ({money(o.view.lines.oneTime.amount)}).
        </Muted>
      )}
    </Stack>
  );
};

