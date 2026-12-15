// A side panel for one audited action that needs a reason (deactivate, reject, delete...). It uses the kit's
// SideDrawer, so a typed reason is never lost by an accidental close, and shows the server's refusal in words.
import { useEffect, useState, type ReactNode } from "react";
import { Box, Button, TextField, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../ui";
import { toApiError, type ApiError } from "../http";
import { SaveError } from "./states";

export interface ActionDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  /** What happens, in one or two sentences. */
  description?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** Keeps the action's button off, for example while what it does is still loading. */
  confirmDisabled?: boolean;
  /** "required": at least 5 characters (the server's rule); "optional"; "none": no reason field. */
  reason?: "required" | "optional" | "none";
  reasonLabel?: string;
  reasonHelp?: string;
  children?: ReactNode;
  onClose: () => void;
  /** Runs the action. Resolve to close the panel; throw to show the error and keep it open. */
  onConfirm: (reason: string) => Promise<void>;
}

export function ActionDrawer({
  open,
  title,
  subtitle,
  description,
  confirmLabel,
  danger = false,
  confirmDisabled = false,
  reason = "required",
  reasonLabel = "Reason",
  reasonHelp,
  children,
  onClose,
  onConfirm,
}: ActionDrawerProps) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (open) {
      setText("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const tooShort = reason === "required" && text.trim().length < 5;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(text.trim());
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SideDrawer
      open={open}
      title={title}
      subtitle={subtitle}
      dirty={text.trim() !== "" && !busy}
      onClose={onClose}
      width={460}
      actions={
        <Button variant="contained" color={danger ? "error" : "primary"} disabled={busy || tooShort || confirmDisabled} onClick={submit}>
          {busy ? "Working…" : confirmLabel}
        </Button>
      }
    >
      <SaveError error={error} />
      {description && <Box sx={{ mb: 2, color: tokens.color.ink, typography: "body2" }}>{description}</Box>}
      {children}
      {reason !== "none" && (
        <TextField
          label={reasonLabel}
          required={reason === "required"}
          value={text}
          onChange={(e) => setText(e.target.value)}
          multiline
          minRows={2}
          fullWidth
          size="small"
          inputProps={{ maxLength: 500 }}
          helperText={reasonHelp ?? (reason === "required" ? "At least 5 characters. Kept in the vendor's history." : "Kept in the vendor's history.")}
        />
      )}
      {reason === "required" && tooShort && text.trim() !== "" && (
        <Typography variant="caption" sx={{ color: tokens.color.muted }}>
          {5 - text.trim().length} more characters needed.
        </Typography>
      )}
    </SideDrawer>
  );
}
