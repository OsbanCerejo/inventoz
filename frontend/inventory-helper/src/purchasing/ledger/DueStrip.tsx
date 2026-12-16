// "When it is due" on the Overview: everything outstanding as one bar, split by when it falls due, with each amount
// under it. Thin, so the vendor table below keeps the page; narrow when it shares the row with the weekly chart.
import { Box, Tooltip, Typography } from "@mui/material";
import { formatCents, tokens } from "../ui";
import { BUCKETS, BUCKET_LABELS } from "./format";
import type { DueBucket } from "./types";

// Late and today carry the warning colours; what is still to come goes from dark to light blue; no date is grey.
const COLORS: Record<DueBucket, string> = {
  overdue: tokens.tone.bad.fg,
  today: "#c77700",
  d7: "#1f3f99",
  d30: "#4a6fd0",
  later: "#86a2e8",
  nodate: "#98a3b5",
};

export function DueStrip({ buckets, totalCents, narrow = false }: { buckets: Record<DueBucket, number>; totalCents: number; narrow?: boolean }) {
  const share = (cents: number) => (totalCents > 0 ? `${Math.round((cents / totalCents) * 1000) / 10}%` : "0%");
  const parts = BUCKETS.filter((b) => buckets[b] > 0);
  return (
    <Box
      component="section"
      aria-label="When it is due"
      data-testid="due-strip"
      sx={{ border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, bgcolor: tokens.color.surface, px: 2, py: 1.5 }}
    >
      <Typography component="h3" sx={{ fontWeight: 600, fontSize: "1rem", mb: 1 }}>
        When it is due
      </Typography>
      {parts.length > 0 && (
        <Box aria-hidden sx={{ display: "flex", gap: "2px", height: 10, mb: 1.25, borderRadius: "5px", overflow: "hidden" }}>
          {parts.map((b) => (
            <Tooltip key={b} title={`${BUCKET_LABELS[b]}: ${formatCents(buckets[b])}, ${share(buckets[b])} of what is owed`} arrow>
              <Box sx={{ flex: `${buckets[b]} 1 0`, minWidth: 4, bgcolor: COLORS[b] }} />
            </Tooltip>
          ))}
        </Box>
      )}
      <Box component="dl" sx={{ m: 0, display: "grid", columnGap: 2, rowGap: 1, gridTemplateColumns: { xs: "repeat(2, minmax(0, 1fr))", sm: "repeat(3, minmax(0, 1fr))", md: "repeat(6, minmax(0, 1fr))", ...(narrow ? { lg: "repeat(3, minmax(0, 1fr))" } : {}) } }}>
        {BUCKETS.map((b) => (
          <Box key={b} data-bucket={b}>
            <Typography component="dt" variant="caption" sx={{ display: "flex", alignItems: "center", gap: 0.75, color: tokens.color.muted }}>
              <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: "2px", bgcolor: COLORS[b], flex: "none" }} />
              {BUCKET_LABELS[b]}
            </Typography>
            <Typography
              component="dd"
              variant="body2"
              sx={{ m: 0, fontVariantNumeric: "tabular-nums", fontWeight: buckets[b] ? 600 : 400, color: !buckets[b] ? tokens.color.muted : b === "overdue" ? tokens.tone.bad.fg : tokens.color.ink }}
            >
              {formatCents(buckets[b])}
            </Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
