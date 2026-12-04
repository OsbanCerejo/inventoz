import type { ReactNode } from "react";
import { Box, Typography } from "@mui/material";
import { tokens } from "../ui";

export interface PanelProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  /** No inner padding (for tables that bring their own border). */
  flush?: boolean;
}

/** A titled white panel: one topic of a page (profile, aliases, history...). */
export function Panel({ title, subtitle, actions, children, flush = false }: PanelProps) {
  return (
    <Box
      component="section"
      aria-label={title}
      sx={{ border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, bgcolor: tokens.color.surface, minWidth: 0 }}
    >
      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 1,
          px: 2,
          py: 1.25,
          borderBottom: `1px solid ${tokens.color.line}`,
        }}
      >
        <Box sx={{ flex: "1 1 200px", minWidth: 0 }}>
          <Typography component="h3" sx={{ fontWeight: 600, fontSize: "1rem" }}>
            {title}
          </Typography>
          {subtitle && (
            <Typography variant="body2" sx={{ color: tokens.color.muted }}>
              {subtitle}
            </Typography>
          )}
        </Box>
        {actions && <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>{actions}</Box>}
      </Box>
      <Box sx={{ p: flush ? 0 : 2 }}>{children}</Box>
    </Box>
  );
}

/** Label and value pairs in two columns that stack on narrow screens. Empty values show a dash. */
export function DetailList({ items }: { items: Array<{ label: string; value: ReactNode }> }) {
  return (
    <Box
      component="dl"
      sx={{
        display: "grid",
        gridTemplateColumns: { xs: "1fr", sm: "minmax(120px, 38%) 1fr" },
        columnGap: 2,
        rowGap: { xs: 0.25, sm: 1 },
        m: 0,
      }}
    >
      {items.map((item) => (
        <Box key={item.label} sx={{ display: "contents" }}>
          <Typography component="dt" variant="body2" sx={{ color: tokens.color.muted, mt: { xs: 1, sm: 0 } }}>
            {item.label}
          </Typography>
          <Typography component="dd" variant="body2" sx={{ m: 0, minWidth: 0, overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {item.value === null || item.value === undefined || item.value === "" ? "—" : item.value}
          </Typography>
        </Box>
      ))}
    </Box>
  );
}

/** A heading inside a section page, below the Purchasing tabs, with the page's main actions on the right. */
export function SectionHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 1.5, mb: 2 }}>
      <Box sx={{ flex: "1 1 280px", minWidth: 0 }}>
        <Typography variant="h2" component="h2">
          {title}
        </Typography>
        {description && (
          <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 0.5, maxWidth: "75ch" }}>
            {description}
          </Typography>
        )}
      </Box>
      {actions && <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>{actions}</Box>}
    </Box>
  );
}
