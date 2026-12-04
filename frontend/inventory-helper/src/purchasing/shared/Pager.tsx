import { Box, Button, Typography } from "@mui/material";
import { tokens } from "../ui";

/** "Showing 26–50 of 132" with previous and next. Pages come from the server; nothing is counted in the browser. */
export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (page: number) => void }) {
  if (total <= 0) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(total, page * pageSize);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 1, mt: 1 }}>
      <Typography variant="body2" sx={{ color: tokens.color.muted }} aria-live="polite">
        Showing {first}–{last} of {total}
      </Typography>
      <Button size="small" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        Previous
      </Button>
      <Button size="small" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        Next
      </Button>
    </Box>
  );
}
