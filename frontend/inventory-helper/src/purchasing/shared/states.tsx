// Loading, error and empty states used by every Purchasing screen, so each one says what is happening in words.
import type { ReactNode } from "react";
import { Alert, Box, Button, CircularProgress, Typography } from "@mui/material";
import { tokens } from "../ui";
import type { ApiError } from "../http";

export function LoadingState({ label = "Loading" }: { label?: string }) {
  return (
    <Box role="status" sx={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 1.5, py: 6, color: tokens.color.muted }}>
      <CircularProgress size={22} aria-hidden />
      <Typography variant="body2">{label}…</Typography>
    </Box>
  );
}

/** A failed load, with the reason in plain words and a way to try again. */
export function ErrorState({ error, onRetry, title = "This could not be loaded." }: { error: ApiError; onRetry?: () => void; title?: string }) {
  return (
    <Alert
      severity={error.status === 403 || error.status === 404 ? "warning" : "error"}
      action={
        onRetry ? (
          <Button color="inherit" size="small" onClick={onRetry}>
            Try again
          </Button>
        ) : undefined
      }
      sx={{ my: 1 }}
    >
      <strong>{title}</strong> {error.message}
    </Alert>
  );
}

/** Nothing to show yet: say what is missing and what to do. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Box
      sx={{
        border: `1px dashed ${tokens.color.line}`,
        borderRadius: `${tokens.radius}px`,
        p: 3,
        textAlign: "center",
        color: tokens.color.muted,
        bgcolor: tokens.color.surface,
      }}
    >
      <Typography sx={{ fontWeight: 600, color: tokens.color.ink }}>{title}</Typography>
      {children && (
        <Typography variant="body2" sx={{ mt: 0.5, maxWidth: "60ch", mx: "auto" }}>
          {children}
        </Typography>
      )}
      {action && <Box sx={{ mt: 1.5 }}>{action}</Box>}
    </Box>
  );
}

/** A refused save, shown inside the form that was sent. */
export function SaveError({ error }: { error: ApiError | null }) {
  if (!error) return null;
  return (
    <Alert severity="error" sx={{ mb: 2 }} role="alert">
      {error.message}
    </Alert>
  );
}
