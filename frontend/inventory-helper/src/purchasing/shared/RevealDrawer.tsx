// Shows a protected value (a full tax ID, full bank details) after the employee gives a reason. The server records
// who looked, when and why. The value lives only inside this panel and is forgotten when it closes.
import { useEffect, useState, type ReactNode } from "react";
import { Alert, Box, Button, TextField } from "@mui/material";
import { SideDrawer } from "../ui";
import { toApiError, type ApiError } from "../http";
import { SaveError } from "./states";

export interface RevealDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** Asks the server; resolves to what to show. */
  onReveal: (reason: string) => Promise<ReactNode>;
}

export function RevealDrawer({ open, title, subtitle, onClose, onReveal }: RevealDrawerProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [shown, setShown] = useState<ReactNode>(null);

  useEffect(() => {
    // Opening or closing forgets everything, the revealed value included.
    setReason("");
    setError(null);
    setBusy(false);
    setShown(null);
  }, [open]);

  const reveal = async () => {
    setBusy(true);
    setError(null);
    try {
      setShown(await onReveal(reason.trim()));
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SideDrawer
      open={open}
      title={title}
      subtitle={subtitle}
      dirty={!shown && reason.trim() !== "" && !busy}
      onClose={onClose}
      cancelLabel={shown ? "Close" : "Cancel"}
      width={460}
      actions={
        shown ? undefined : (
          <Button variant="contained" disabled={busy || reason.trim().length < 5} onClick={reveal}>
            {busy ? "Checking…" : "Show"}
          </Button>
        )
      }
    >
      <SaveError error={error} />
      {shown ? (
        <>
          <Alert severity="warning" sx={{ mb: 2 }}>
            Your view was recorded. Don&apos;t copy these details into email or chat. Close this panel when you are done.
          </Alert>
          <Box>{shown}</Box>
        </>
      ) : (
        <>
          <Alert severity="info" sx={{ mb: 2 }}>
            Every view is recorded with your name and the reason.
          </Alert>
          <TextField
            label="Why do you need to see this?"
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            multiline
            minRows={2}
            fullWidth
            size="small"
            inputProps={{ maxLength: 500 }}
            helperText="At least 5 characters, for example: confirming details before a wire."
          />
        </>
      )}
    </SideDrawer>
  );
}
