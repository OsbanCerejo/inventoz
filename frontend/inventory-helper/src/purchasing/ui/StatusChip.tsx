import { Box } from "@mui/material";
import { tokens, type Tone } from "./tokens";

export interface StatusChipProps {
  tone: Tone;
  label: string;
  /** Longer explanation shown on hover and read by screen readers. */
  title?: string;
}

/** A status label. The text always carries the meaning; colour only supports it. */
export function StatusChip({ tone, label, title }: StatusChipProps) {
  const t = tokens.tone[tone];
  return (
    <Box
      component="span"
      title={title}
      aria-label={title ? `${label}: ${title}` : undefined}
      sx={{
        display: "inline-flex",
        alignItems: "center",
        px: 1,
        py: "2px",
        borderRadius: 999,
        fontSize: "0.75rem",
        fontWeight: 600,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
        color: t.fg,
        bgcolor: t.bg,
      }}
    >
      {label}
    </Box>
  );
}
