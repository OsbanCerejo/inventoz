import type { ReactNode } from "react";
import { Box, Typography } from "@mui/material";
import { tokens } from "./tokens";

export interface PageHeaderProps {
  title: string;
  /** One sentence: what this page answers. */
  description?: string;
  actions?: ReactNode;
}

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", gap: 2, mb: 2 }}>
      <Box sx={{ flex: "1 1 320px", minWidth: 0 }}>
        <Typography variant="h1" component="h1">
          {title}
        </Typography>
        {description && (
          <Typography sx={{ color: tokens.color.muted, mt: 0.5, maxWidth: "70ch" }}>{description}</Typography>
        )}
      </Box>
      {actions && <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>{actions}</Box>}
    </Box>
  );
}
