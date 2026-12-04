// Notices for ledger screens: the calm "still in the Invoice Tracker" banner, and a write's error in plain words.
import type { ReactNode } from "react";
import { Alert, AlertTitle, Box } from "@mui/material";
import type { ApiError } from "../http";
import { NOT_MOVED, isNotMoved, useAuthority, type WriteType } from "./authority";

/** Shown while the server says this kind of write is still recorded in the Invoice Tracker. */
export function NotMovedBanner({ writeType, sx }: { writeType: WriteType; sx?: object }) {
  const { owner } = useAuthority();
  if (owner(writeType) !== "legacy") return null;
  return <NotMovedAlert writeType={writeType} sx={sx} />;
}

export function NotMovedAlert({ writeType, sx }: { writeType: WriteType; sx?: object }) {
  return (
    <Alert severity="info" sx={{ mb: 2, ...sx }} data-testid="not-moved">
      <AlertTitle>{NOT_MOVED[writeType].title}</AlertTitle>
      {NOT_MOVED[writeType].body}
    </Alert>
  );
}

/** A refused write: the not-moved refusal as the calm banner, anything else as an error. */
export function WriteError({ error, writeType }: { error: ApiError | null; writeType: WriteType | null }) {
  if (!error) return null;
  if (writeType && isNotMoved(error)) return <NotMovedAlert writeType={writeType} />;
  return (
    <Alert severity="error" sx={{ mb: 2 }} role="alert">
      {error.message}
    </Alert>
  );
}

/** Makes every field inside read-only at once (the browser disables controls in a disabled fieldset). */
export function ReadOnlyWhen({ locked, children }: { locked: boolean; children: ReactNode }) {
  return (
    <Box component="fieldset" disabled={locked} sx={{ border: 0, p: 0, m: 0, minWidth: 0 }}>
      {children}
    </Box>
  );
}
