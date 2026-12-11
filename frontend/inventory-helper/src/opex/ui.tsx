// Small building blocks for the Operating Expenses screens: a calm, personal-budgeting look (white cards on a soft
// background, big numbers, few lines, status always in words as well as colour).
import { type ReactNode } from "react";
import { Box, Button, Chip, IconButton, LinearProgress, Paper, Stack, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from "@mui/material";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import { addMonths, budgetTone, effectRows, money, monthLabel, pct, signedMoney, STATUS_LABEL, STATUS_TONE, type EffectMonth, type Status, type Tone } from "./logic";
import type { ApiError } from "./api";
import { C, TONES } from "./core";

export const Card = ({ children, title, action, sx, pad = 2.5, testId }: { children: ReactNode; title?: ReactNode; action?: ReactNode; sx?: object; pad?: number; testId?: string }) => (
  <Paper elevation={0} data-testid={testId} sx={{ bgcolor: C.card, border: `1px solid ${C.line}`, borderRadius: 3, p: pad, ...sx }}>
    {(title || action) && (
      <Stack direction="row" alignItems="center" justifyContent="space-between" flexWrap="wrap" columnGap={1} rowGap={1} sx={{ mb: 1.5 }}>
        <Typography component="h2" sx={{ fontSize: 15, fontWeight: 600, color: C.ink }}>
          {title}
        </Typography>
        {action}
      </Stack>
    )}
    {children}
  </Paper>
);

export const Big = ({ cents, size = 32, whole = false, color = C.ink }: { cents: number | null | undefined; size?: number; whole?: boolean; color?: string }) => (
  <Typography component="div" sx={{ fontSize: size, fontWeight: 650, letterSpacing: "-0.02em", lineHeight: 1.15, color, fontVariantNumeric: "tabular-nums" }}>
    {money(cents, { whole })}
  </Typography>
);

export const Muted = ({ children, sx }: { children: ReactNode; sx?: object }) => <Typography sx={{ fontSize: 13, color: C.muted, ...sx }}>{children}</Typography>;

export const Amount = ({ cents, strong, muted, sx }: { cents: number | null | undefined; strong?: boolean; muted?: boolean; sx?: object }) => (
  <Box component="span" sx={{ fontVariantNumeric: "tabular-nums", fontWeight: strong ? 600 : 400, color: muted ? C.muted : cents !== null && cents !== undefined && cents < 0 ? TONES.ok.fg : C.ink, whiteSpace: "nowrap", ...sx }}>
    {money(cents)}
  </Box>
);

export const ToneChip = ({ tone, label, small = true }: { tone: Tone; label: string; small?: boolean }) => (
  <Chip label={label} size={small ? "small" : "medium"} sx={{ bgcolor: TONES[tone].bg, color: TONES[tone].fg, fontWeight: 500, height: small ? 22 : 28, "& .MuiChip-label": { px: 1 } }} />
);
export const StatusChip = ({ status }: { status: Status }) => <ToneChip tone={STATUS_TONE[status]} label={STATUS_LABEL[status]} />;

/** A budget bar: spent (solid) and projected (light) against the budget, with the numbers in words. */
export const BudgetBar = ({ budget, spent, projected, compact = false }: { budget: number | null; spent: number; projected: number; compact?: boolean }) => {
  if (budget === null || budget === undefined) return compact ? null : <Muted>No budget set.</Muted>;
  const used = budget > 0 ? (spent * 100) / budget : spent > 0 ? 999 : 0;
  const proj = budget > 0 ? (projected * 100) / budget : projected > 0 ? 999 : 0;
  const tone = budgetTone(proj);
  return (
    <Box>
      <Box sx={{ position: "relative", height: compact ? 6 : 10, borderRadius: 99, bgcolor: "#edf0f5", overflow: "hidden" }} role="img" aria-label={`${pct(Math.round(used))} used, ${pct(Math.round(proj))} projected`}>
        <Box sx={{ position: "absolute", inset: 0, width: `${Math.min(100, proj)}%`, bgcolor: TONES[tone].bar, opacity: 0.3 }} />
        <Box sx={{ position: "absolute", inset: 0, width: `${Math.min(100, used)}%`, bgcolor: TONES[tone].bar }} />
      </Box>
      {!compact && (
        <Stack direction="row" justifyContent="space-between" flexWrap="wrap" columnGap={2} sx={{ mt: 0.75 }}>
          <Muted sx={{ whiteSpace: "nowrap" }}>
            {money(spent)} spent · {pct(Math.round(used))}
          </Muted>
          <Muted sx={{ color: TONES[tone].fg, fontWeight: 500, whiteSpace: "nowrap" }}>
            {projected > budget ? `${money(projected - budget)} over` : `${money(budget - projected)} left`} at month-end
          </Muted>
        </Stack>
      )}
    </Box>
  );
};

/** Split bar of recorded / estimated / upcoming, each with its label. */
export const StatusBar = ({ recorded, estimated, upcoming }: { recorded: number; estimated: number; upcoming: number }) => {
  const total = Math.max(1, Math.abs(recorded) + Math.abs(estimated) + Math.abs(upcoming));
  const seg = (v: number) => `${(Math.max(0, v) * 100) / total}%`;
  return (
    <Box sx={{ display: "flex", height: 10, borderRadius: 99, overflow: "hidden", bgcolor: "#edf0f5", gap: "2px" }} aria-hidden>
      <Box sx={{ width: seg(recorded), bgcolor: C.bar }} />
      <Box sx={{ width: seg(estimated), background: `repeating-linear-gradient(45deg, ${C.bar} 0 3px, ${C.barSoft} 3px 6px)` }} />
      <Box sx={{ width: seg(upcoming), bgcolor: "#fff", boxShadow: `inset 0 0 0 1.5px ${C.barSoft}` }} />
    </Box>
  );
};

export const MonthSwitcher = ({ month, onChange, min, max }: { month: string; onChange: (m: string) => void; min?: string; max?: string }) => (
  <Stack direction="row" alignItems="center" spacing={0.5}>
    <Tooltip title="Previous month">
      <span>
        <IconButton aria-label="Previous month" size="small" disabled={!!min && month <= min} onClick={() => onChange(addMonths(month, -1))}>
          <ChevronLeftIcon />
        </IconButton>
      </span>
    </Tooltip>
    <Typography sx={{ minWidth: 132, textAlign: "center", fontWeight: 600, fontSize: 16 }} data-testid="opex-month">
      {monthLabel(month)}
    </Typography>
    <Tooltip title="Next month">
      <span>
        <IconButton aria-label="Next month" size="small" disabled={!!max && month >= max} onClick={() => onChange(addMonths(month, 1))}>
          <ChevronRightIcon />
        </IconButton>
      </span>
    </Tooltip>
  </Stack>
);

export const ErrorNote = ({ error, onRetry }: { error: ApiError; onRetry?: () => void }) => (
  <Paper elevation={0} sx={{ p: 2, border: `1px solid ${TONES.bad.bg}`, bgcolor: TONES.bad.bg, color: TONES.bad.fg, borderRadius: 2 }} role="alert">
    <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={2}>
      <span>{error.message}</span>
      {onRetry && (
        <Button size="small" onClick={onRetry} sx={{ color: TONES.bad.fg }}>
          Try again
        </Button>
      )}
    </Stack>
  </Paper>
);

export const Loading = () => <LinearProgress sx={{ borderRadius: 99, my: 2 }} aria-label="Loading" />;

export const Empty = ({ children }: { children: ReactNode }) => <Box sx={{ py: 4, textAlign: "center", color: C.muted, fontSize: 14 }}>{children}</Box>;

/** A label/value row inside a card. */
export const Row = ({ label, value, hint, strong, onClick, testId }: { label: ReactNode; value: ReactNode; hint?: ReactNode; strong?: boolean; onClick?: () => void; testId?: string }) => (
  <Stack
    direction="row"
    justifyContent="space-between"
    alignItems="baseline"
    spacing={2}
    data-testid={testId}
    onClick={onClick}
    sx={{ py: 0.6, cursor: onClick ? "pointer" : "default", borderRadius: 1, "&:hover": onClick ? { bgcolor: "#f6f8fb" } : undefined }}
  >
    <Box sx={{ minWidth: 0 }}>
      <Typography sx={{ fontSize: 14, color: strong ? C.ink : "#2d3846", fontWeight: strong ? 600 : 400 }}>{label}</Typography>
      {hint && <Muted sx={{ fontSize: 12 }}>{hint}</Muted>}
    </Box>
    <Typography component="div" sx={{ fontSize: 14, fontWeight: strong ? 650 : 500, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
      {value}
    </Typography>
  </Stack>
);

/** Before/after totals of the months a change touches (ended months first). */
export const EffectTable = ({ months, currentMonth }: { months: EffectMonth[]; currentMonth: string }) => {
  const rows = effectRows(months.map((m) => ({ ...m, ended: m.ended ?? m.month < currentMonth })));
  return (
    <Table size="small" sx={{ "& td, & th": { px: 1 } }}>
      <TableHead>
        <TableRow>
          <TableCell>Month</TableCell>
          <TableCell align="right">Before</TableCell>
          <TableCell align="right">After</TableCell>
          <TableCell align="right">Change</TableCell>
        </TableRow>
      </TableHead>
      <TableBody>
        {rows.slice(0, 24).map((r) => (
          <TableRow key={r.month}>
            <TableCell>
              {monthLabel(r.month)}
              {r.ended && <Typography component="span" sx={{ ml: 1, fontSize: 12, color: TONES.warn.fg }}>ended</Typography>}
            </TableCell>
            <TableCell align="right">{r.before === null ? "—" : money(r.before)}</TableCell>
            <TableCell align="right">{r.after === null ? "—" : money(r.after)}</TableCell>
            <TableCell align="right">{r.before === null || r.after === null ? "" : signedMoney(r.change)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
};
