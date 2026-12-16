// "What to pay each week" on the Overview: one column for what is overdue, then one per week (Monday to Sunday, from
// today). Pointing at a column, or moving to it with the keyboard, lists the vendors in it. Amounts on hold or without
// a due date have no week, so they are named beside the title instead.
import { Box, Tooltip, Typography } from "@mui/material";
import { compactCents, formatCents, tokens } from "../ui";
import { notInWeeks, payColumns, type PayColumn } from "./dueWords";
import type { PayWeeks } from "./types";

const PLOT = 84;
const MOST_VENDORS = 6;

function ColumnVendors({ column, nameOf }: { column: PayColumn; nameOf: (vendorId: number) => string }) {
  const shown = column.vendors.slice(0, MOST_VENDORS);
  const rest = column.vendors.slice(MOST_VENDORS);
  return (
    <Box sx={{ fontVariantNumeric: "tabular-nums", py: 0.25 }}>
      <Box sx={{ fontWeight: 600, mb: 0.5 }}>
        {column.title}: {formatCents(column.cents)}
      </Box>
      {shown.map((v) => (
        <Box key={v.vendorId} sx={{ display: "flex", justifyContent: "space-between", gap: 2 }}>
          <span>{nameOf(v.vendorId)}</span>
          <span>{formatCents(v.cents)}</span>
        </Box>
      ))}
      {rest.length > 0 && (
        <Box sx={{ display: "flex", justifyContent: "space-between", gap: 2 }}>
          <span>{rest.length} more</span>
          <span>{formatCents(rest.reduce((s, v) => s + v.cents, 0))}</span>
        </Box>
      )}
    </Box>
  );
}

export function PayWeeksChart({ weeks, nameOf }: { weeks: PayWeeks; nameOf: (vendorId: number) => string }) {
  const columns = payColumns(weeks);
  const most = Math.max(...columns.map((c) => c.cents));
  const apart = notInWeeks(weeks);
  return (
    <Box
      component="section"
      aria-label="What to pay each week"
      data-testid="pay-weeks"
      sx={{ border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, bgcolor: tokens.color.surface, px: 2, py: 1.5, minWidth: 0 }}
    >
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", columnGap: 2, mb: 1 }}>
        <Typography component="h3" sx={{ fontWeight: 600, fontSize: "1rem" }}>
          What to pay each week
        </Typography>
        {apart && (
          <Typography variant="caption" data-testid="pay-weeks-apart" sx={{ color: tokens.color.muted }}>
            {apart}
          </Typography>
        )}
      </Box>
      <Box role="list" sx={{ display: "grid", gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
        {columns.map((c) => {
          const words = [`${c.title}: ${formatCents(c.cents)}`, ...c.vendors.map((v) => `${nameOf(v.vendorId)} ${formatCents(v.cents)}`)].join(", ");
          return (
            <Tooltip key={c.key} title={c.cents > 0 ? <ColumnVendors column={c} nameOf={nameOf} /> : ""} arrow enterTouchDelay={0} slotProps={{ tooltip: { sx: { maxWidth: 360 } } }}>
              <Box
                role="listitem"
                data-week={c.key}
                aria-label={words}
                tabIndex={c.cents > 0 ? 0 : undefined}
                sx={{ textAlign: "center", minWidth: 0, borderRadius: "4px", "&:hover": c.cents > 0 ? { bgcolor: tokens.color.surface2 } : undefined, "&:focus-visible": { outline: `2px solid ${tokens.color.accent}` } }}
              >
                {/* The columns stand on one shared baseline; the amount sits on top of its column. */}
                <Box sx={{ height: PLOT + 20, display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "center", borderBottom: `1px solid ${tokens.color.line}` }}>
                  <Typography
                    variant="caption"
                    data-amount={c.cents}
                    sx={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", fontWeight: c.cents > 0 ? 600 : 400, color: c.cents === 0 ? tokens.color.muted : c.late ? tokens.tone.bad.fg : tokens.color.ink }}
                  >
                    {c.cents === 0 ? (
                      "—"
                    ) : (
                      <>
                        <Box component="span" sx={{ display: { xs: "none", md: "inline" } }}>
                          {formatCents(c.cents)}
                        </Box>
                        <Box component="span" sx={{ display: { xs: "inline", md: "none" } }}>
                          {compactCents(c.cents)}
                        </Box>
                      </>
                    )}
                  </Typography>
                  {c.cents > 0 && (
                    <Box sx={{ width: 24, height: Math.max(3, Math.round((c.cents / most) * PLOT)), borderRadius: "4px 4px 0 0", bgcolor: c.late ? tokens.tone.bad.fg : "#4a6fd0" }} />
                  )}
                </Box>
                <Typography variant="caption" sx={{ display: "block", lineHeight: 1.3, mt: 0.5, color: tokens.color.ink }}>
                  {c.label}
                </Typography>
                {c.sub && (
                  <Typography variant="caption" sx={{ display: "block", lineHeight: 1.3, color: tokens.color.muted }}>
                    {c.sub}
                  </Typography>
                )}
              </Box>
            </Tooltip>
          );
        })}
      </Box>
    </Box>
  );
}
