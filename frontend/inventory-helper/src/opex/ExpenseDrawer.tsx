// One expense, opened from any list: what it costs now, its spread (for purchases spread over months), its schedule
// over time, its payments (enter amounts, move, skip) and its history. Actions: Edit, Change from a date, End or
// Restart, Duplicate, Correct past, Delete or Restore. Editing needs the edit level.
import { useState } from "react";
import { Box, Button, Chip, Divider, Drawer, IconButton, LinearProgress, Menu, MenuItem, Stack, Tab, Tabs, Typography, useMediaQuery } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import { ACTION_LABEL, dateLabel, ESTIMATE_LABEL, FREQUENCY_LABEL, FREQUENCY_SHORT, KIND_LABEL, money, monthLabel, shortMonth, STATE_LABEL, type Occurrence } from "./logic";
import { api, type ExpenseDetail, type HistoryItem, type Version } from "./api";
import { Amount, Card, ErrorNote, Loading, Muted, Row, StatusChip, ToneChip } from "./ui";
import { C, TONES, useLoad, useOpex } from "./core";
import { ChangeDialog, type ChangeMode } from "./ChangeDialog";


export const HistoryList = ({ items, showName = false }: { items: HistoryItem[]; showName?: boolean }) => (
  <Stack divider={<Divider flexItem />} spacing={1}>
    {items.map((h) => (
      <Box key={h.id} sx={{ py: 0.5 }}>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <Typography sx={{ fontSize: 14, fontWeight: 500 }}>{ACTION_LABEL[h.action] || h.action}{showName && h.expenseName ? `: ${h.expenseName}` : ""}</Typography>
          {h.changeKind === "correction" && <ToneChip tone="warn" label="Correction" />}
          {h.changeKind === "late_entry" && <ToneChip tone="info" label="Added to an ended month" />}
        </Stack>
        <Muted sx={{ fontSize: 12 }}>
          {h.occurredAt} · {h.userName}
          {h.affectedMonths.length ? ` · ${h.affectedMonths.length > 3 ? `${shortMonth(h.affectedMonths[0])} – ${shortMonth(h.affectedMonths[h.affectedMonths.length - 1])}` : h.affectedMonths.map(shortMonth).join(", ")}` : ""}
        </Muted>
        {h.reason && <Typography sx={{ fontSize: 13, mt: 0.5 }}>“{h.reason}”</Typography>}
        {h.effect && h.effect.some((m) => m.ended) && (
          <Muted sx={{ fontSize: 12 }}>
            {h.effect
              .filter((m) => m.ended)
              .slice(0, 4)
              .map((m) => `${shortMonth(m.month)}: ${money(m.before)} → ${money(m.after)}`)
              .join(" · ")}
          </Muted>
        )}
      </Box>
    ))}
  </Stack>
);

export const ExpenseDrawer = ({ id, onClose }: { id: number | null; onClose: () => void }) => {
  const { me, categoryName, version, openAdd } = useOpex();
  const mobile = useMediaQuery("(max-width:700px)");
  const { data, error, loading, reload } = useLoad(() => (id ? api.expense(id) : Promise.resolve(null)), [id, version]);
  const [tab, setTab] = useState(0);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [dlg, setDlg] = useState<{ mode: ChangeMode; occurrence?: Occurrence | null; version?: Version | null } | null>(null);
  const d = data as ExpenseDetail | null;
  const canEdit = me.canEdit;

  const open = (mode: ChangeMode, extra: { occurrence?: Occurrence | null; version?: Version | null } = {}) => {
    setMenu(null);
    setDlg({ mode, ...extra });
  };

  const s = d?.summary;
  const deleted = !!d?.expense.deletedAt;
  const thisYear = me.today.slice(0, 4);
  const occ = d?.occurrences || [];
  const past = occ.filter((o) => o.status !== "upcoming").reverse();
  const coming = occ.filter((o) => o.status === "upcoming").slice(0, 12);

  return (
    <Drawer anchor="right" open={!!id} onClose={onClose} PaperProps={{ sx: { width: mobile ? "100%" : 520, bgcolor: C.bg } }}>
      <Box sx={{ p: 2.5 }} data-testid="opex-drawer">
        <Stack direction="row" alignItems="flex-start" justifyContent="space-between" spacing={1}>
          <Box sx={{ minWidth: 0 }}>
            <Typography component="h2" sx={{ fontSize: 20, fontWeight: 650, color: C.ink, wordBreak: "break-word" }}>
              {d?.expense.name || "…"}
            </Typography>
            {s && (
              <Stack direction="row" spacing={1} sx={{ mt: 0.5 }} flexWrap="wrap" useFlexGap>
                <Chip size="small" label={KIND_LABEL[s.kind]} />
                <Chip size="small" label={categoryName(s.categoryId)} variant="outlined" />
                <ToneChip tone={deleted ? "bad" : s.state === "running" ? "ok" : "neutral"} label={STATE_LABEL[s.state] || s.state} />
              </Stack>
            )}
          </Box>
          <IconButton aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </IconButton>
        </Stack>
        {loading && !d && <Loading />}
        {error && <ErrorNote error={error} onRetry={reload} />}
        {d && s && (
          <Stack spacing={2} sx={{ mt: 2 }}>
            {canEdit && (
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                {deleted ? (
                  <Button variant="contained" disableElevation onClick={() => open("restore")}>
                    Restore
                  </Button>
                ) : (
                  <>
                    {d.expense.kind === "recurring" && (
                      <Button variant="contained" disableElevation onClick={() => open("fromDate")} data-testid="opex-change-from-date">
                        Change
                      </Button>
                    )}
                    {d.expense.kind === "allocated" && (
                      <Button variant="contained" disableElevation onClick={() => open("respread")}>
                        Change spread
                      </Button>
                    )}
                    {d.expense.kind === "one_time" && (
                      <Button variant="contained" disableElevation onClick={() => open("correct")} data-testid="opex-edit-one-time">
                        Edit
                      </Button>
                    )}
                    {d.expense.kind === "recurring" && s.state !== "ended" && (
                      <Button variant="outlined" onClick={() => open("end")} data-testid="opex-end">
                        End
                      </Button>
                    )}
                    {d.expense.kind === "recurring" && (s.state === "ended" || s.state === "paused") && (
                      <Button variant="outlined" onClick={() => open("restart")}>
                        Restart
                      </Button>
                    )}
                    <Button variant="outlined" onClick={() => openAdd({ fromTemplate: d.template })} data-testid="opex-duplicate">
                      Duplicate
                    </Button>
                    <IconButton aria-label="More actions" onClick={(ev) => setMenu(ev.currentTarget)}>
                      <MoreVertIcon />
                    </IconButton>
                    <Menu anchorEl={menu} open={!!menu} onClose={() => setMenu(null)}>
                      <MenuItem onClick={() => open("details")}>Edit name and notes</MenuItem>
                      {d.expense.kind !== "one_time" && <MenuItem onClick={() => open("correct")}>Correct past…</MenuItem>}
                      {d.expense.kind === "recurring" && s.endsOn && <MenuItem onClick={() => open("end")}>Change the end date</MenuItem>}
                      <MenuItem onClick={() => open("delete")} sx={{ color: TONES.bad.fg }}>
                        Delete…
                      </MenuItem>
                    </Menu>
                  </>
                )}
              </Stack>
            )}
            {deleted && (
              <Card pad={2}>
                <Typography sx={{ fontSize: 14, color: TONES.bad.fg }}>Deleted {d.expense.deletedAt}. It counts in no month.</Typography>
                {d.expense.deleteReason && <Muted>Reason: {d.expense.deleteReason}</Muted>}
              </Card>
            )}

            <Card pad={2}>
              {d.expense.kind === "recurring" && (
                <>
                  <Row label={s.isVariable ? "Estimated each time" : "Each time"} value={<>{money(s.amount)}<Muted sx={{ display: "inline", ml: 0.5 }}>{s.frequency ? FREQUENCY_SHORT[s.frequency] : ""}</Muted></>} hint={s.isVariable && s.estimate ? ESTIMATE_LABEL[s.estimate.method as keyof typeof ESTIMATE_LABEL] : undefined} strong />
                  <Row label="A month, on average" value={money(s.monthly)} />
                  <Row label="How often" value={s.frequency ? FREQUENCY_LABEL[s.frequency] : "—"} />
                  <Row label="Next payment" value={dateLabel(s.nextDate, thisYear)} />
                  {s.endsOn && <Row label="Ends" value={dateLabel(s.endsOn, thisYear)} />}
                  {s.endedOn && <Row label="Ended" value={dateLabel(s.endedOn, thisYear)} />}
                  {s.waiting > 0 && <Row label="Amounts to fill in" value={<ToneChip tone="warn" label={String(s.waiting)} />} />}
                </>
              )}
              {d.expense.kind === "one_time" && (
                <>
                  <Row label={(s.amount || 0) < 0 ? "Credit" : "Amount"} value={<Amount cents={s.amount} strong />} strong />
                  <Row label="Date" value={dateLabel(s.date, thisYear)} />
                  {d.expense.excludeFromTypical && <Muted sx={{ mt: 1 }}>Left out of the typical operating cost (still counted in its month).</Muted>}
                </>
              )}
              {d.allocation && (
                <>
                  <Row label="Paid" value={money(d.allocation.total)} hint={`on ${dateLabel(d.allocation.purchaseDate)}`} strong />
                  <Row label="Each month" value={money(d.allocation.monthly)} />
                  <Row label="Spread" value={`${monthLabel(d.allocation.startMonth)} – ${monthLabel(d.allocation.endMonth)}`} />
                  <Box sx={{ my: 1 }}>
                    <LinearProgress variant="determinate" value={(d.allocation.monthsDone * 100) / Math.max(1, d.allocation.monthsDone + d.allocation.monthsLeft)} sx={{ height: 8, borderRadius: 99 }} aria-label="Months done" />
                  </Box>
                  <Row label={`${d.allocation.monthsDone} months done · ${d.allocation.monthsLeft} left`} value={`${money(d.allocation.remaining)} still to count`} />
                </>
              )}
              {(d.expense.vendor || d.expense.notes) && <Divider sx={{ my: 1 }} />}
              {d.expense.vendor && <Row label="Paid to" value={d.expense.vendor} />}
              {d.expense.notes && <Muted sx={{ mt: 0.5, whiteSpace: "pre-wrap" }}>{d.expense.notes}</Muted>}
            </Card>

            <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="fullWidth" sx={{ minHeight: 40, "& .MuiTab-root": { minHeight: 40, textTransform: "none" } }}>
              <Tab label={d.expense.kind === "allocated" ? "Months" : "Payments"} />
              {d.expense.kind !== "one_time" && <Tab label="Schedule" />}
              <Tab label="History" />
            </Tabs>

            {tab === 0 && (
              <Card pad={1.5}>
                {coming.length > 0 && <Muted sx={{ px: 1, pt: 0.5 }}>Coming up</Muted>}
                {coming.map((o) => (
                  <PaymentRow key={`${o.scheduledDate}`} o={o} thisYear={thisYear} onClick={canEdit && d.expense.kind === "recurring" && !deleted ? () => open("payment", { occurrence: o }) : undefined} />
                ))}
                {past.length > 0 && <Muted sx={{ px: 1, pt: 1 }}>Paid</Muted>}
                {past.slice(0, 60).map((o) => (
                  <PaymentRow key={`${o.scheduledDate}`} o={o} thisYear={thisYear} onClick={canEdit && d.expense.kind === "recurring" && !deleted ? () => open("payment", { occurrence: o }) : undefined} />
                ))}
                {!occ.length && <Muted sx={{ p: 1 }}>Nothing counted since your records start ({monthLabel(d.recordsStart)}).</Muted>}
              </Card>
            )}
            {tab === 1 && d.expense.kind !== "one_time" && (
              <Card pad={2}>
                <Stack spacing={1.25}>
                  {d.expense.versions.map((v, i) => {
                    const next = d.expense.versions[i + 1];
                    const planned = v.effectiveFrom > me.today;
                    return (
                      <Stack key={v.id} direction="row" spacing={1.5} alignItems="flex-start">
                        <Box sx={{ width: 10, height: 10, mt: 0.75, borderRadius: 99, bgcolor: v.active ? (planned ? "#fff" : C.bar) : "#c3cad4", border: `2px solid ${v.active ? C.bar : "#c3cad4"}`, flexShrink: 0 }} />
                        <Box sx={{ flex: 1 }}>
                          <Typography sx={{ fontSize: 14, fontWeight: 500 }}>
                            {v.active
                              ? d.expense.kind === "allocated"
                                ? `${money(v.amount)} over ${v.allocationMonths} months`
                                : `${money(v.amount)} ${v.frequency ? FREQUENCY_LABEL[v.frequency].toLowerCase() : ""}${v.isVariable ? " (varies)" : ""}`
                              : "Stopped"}
                          </Typography>
                          <Muted sx={{ fontSize: 12 }}>
                            From {dateLabel(v.effectiveFrom)}
                            {next ? ` to ${dateLabel(next.effectiveFrom)}` : ""}
                            {v.active ? ` · ${categoryName(v.categoryId)}` : ""}
                            {planned ? " · planned" : ""}
                          </Muted>
                        </Box>
                        {canEdit && planned && i > 0 && !deleted && (
                          <Button size="small" onClick={() => open("removeVersion", { version: v })}>
                            Remove
                          </Button>
                        )}
                      </Stack>
                    );
                  })}
                </Stack>
              </Card>
            )}
            {((tab === 2 && d.expense.kind !== "one_time") || (tab === 1 && d.expense.kind === "one_time")) && (
              <Card pad={2}>
                <HistoryList items={d.history} />
              </Card>
            )}
          </Stack>
        )}
      </Box>
      {d && dlg && <ChangeDialog open mode={dlg.mode} detail={d} occurrence={dlg.occurrence} version={dlg.version} onClose={() => setDlg(null)} />}
    </Drawer>
  );
};

const PaymentRow = ({ o, thisYear, onClick }: { o: Occurrence; thisYear: string; onClick?: () => void }) => (
  <Stack
    direction="row"
    alignItems="center"
    spacing={1}
    onClick={onClick}
    sx={{ px: 1, py: 0.9, borderRadius: 1.5, cursor: onClick ? "pointer" : "default", "&:hover": onClick ? { bgcolor: "#f3f6fa" } : undefined }}
    data-testid="opex-payment-row"
  >
    <Box sx={{ width: 86, flexShrink: 0 }}>
      <Typography sx={{ fontSize: 14 }}>{dateLabel(o.date, thisYear)}</Typography>
      {o.moved && <Muted sx={{ fontSize: 11 }}>due {dateLabel(o.scheduledDate, thisYear)}</Muted>}
    </Box>
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <StatusChip status={o.status} />
      {o.part && <Muted sx={{ display: "inline", ml: 1, fontSize: 12 }}>part {o.part.index} of {o.part.of}</Muted>}
      {o.note && <Muted sx={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.note}</Muted>}
    </Box>
    <Amount cents={o.amount} muted={o.status === "skipped"} sx={{ textDecoration: o.status === "skipped" ? "line-through" : "none" }} />
  </Stack>
);
