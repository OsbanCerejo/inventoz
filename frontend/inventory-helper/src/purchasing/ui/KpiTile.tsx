import type { ReactNode } from "react";
import { Box, ButtonBase, Typography } from "@mui/material";
import { tokens, type Tone } from "./tokens";

export interface KpiTileProps {
  label: string;
  value: string;
  /** One short line under the value: what it covers, or its change. */
  note?: string;
  tone?: Tone;
  /** Opens the rows behind the figure; every figure must be explainable. */
  onClick?: () => void;
}

/** A headline figure. Clickable tiles open the lines that add up to it. */
export function KpiTile({ label, value, note, tone, onClick }: KpiTileProps) {
  const accent = tone ? tokens.tone[tone].fg : tokens.color.ink;
  const body = (
    <Box sx={{ p: 2, width: "100%", textAlign: "left" }}>
      <Typography variant="body2" sx={{ color: tokens.color.muted, fontWeight: 500 }}>
        {label}
      </Typography>
      <Typography
        sx={{ fontSize: "1.5rem", fontWeight: 600, color: accent, fontVariantNumeric: "tabular-nums", lineHeight: 1.3, mt: 0.5 }}
      >
        {value}
      </Typography>
      {note && (
        <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 0.5 }}>
          {note}
        </Typography>
      )}
    </Box>
  );
  const frame = {
    flex: "1 1 180px",
    minWidth: 0,
    border: `1px solid ${tokens.color.line}`,
    borderRadius: `${tokens.radius}px`,
    bgcolor: tokens.color.surface,
    borderTop: tone ? `3px solid ${tokens.tone[tone].fg}` : `1px solid ${tokens.color.line}`,
  } as const;
  return onClick ? (
    <ButtonBase onClick={onClick} sx={{ ...frame, display: "flex", alignItems: "flex-start", "&:focus-visible": { outline: `2px solid ${tokens.color.accent}` } }}>
      {body}
    </ButtonBase>
  ) : (
    <Box sx={frame}>{body}</Box>
  );
}

/**
 * A row of tiles that wraps; no empty grid cells at any width. `seven`: for seven tiles, one row where they fit and
 * four and three below that, so the last one never has a row to itself.
 */
export function KpiRow({ children, seven = false }: { children: ReactNode; seven?: boolean }) {
  const tiles = { "@media (min-width: 900px)": { flexBasis: "22%" }, "@media (min-width: 1340px)": { flexBasis: "168px" } };
  return <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1.5, ...(seven ? { "& > .MuiBox-root, & > .MuiButtonBase-root": tiles } : {}) }}>{children}</Box>;
}
