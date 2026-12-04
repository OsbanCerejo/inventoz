// A side panel for one ledger action (release a hold, undo an application, update a schedule...). It sends one
// request id per opening, shows refusals in plain words, and turns read-only while the write type is still in the
// Invoice Tracker.
import { useState, type ReactNode } from "react";
import { Box, Button, TextField, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../../ui";
import { useOpenReset } from "../../shared/useOpenReset";
import { useWrite } from "../useWrite";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import type { WriteType } from "../authority";

export function LedgerActionDrawer({
  open,
  title,
  subtitle,
  description,
  confirmLabel,
  danger = false,
  reason = "none",
  reasonLabel = "Reason",
  minReason = 3,
  writeType,
  children,
  dirty = false,
  canConfirm = true,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  description?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  reason?: "required" | "none";
  reasonLabel?: string;
  minReason?: number;
  writeType: WriteType | null;
  children?: ReactNode;
  /** Whether extra fields (children) hold typed changes. */
  dirty?: boolean;
  canConfirm?: boolean;
  onClose: () => void;
  /** Sends the request with this panel's request id. Resolve to close; throw to show the error. */
  onConfirm: (reason: string, requestKey: string) => Promise<unknown>;
}) {
  const [text, setText] = useState("");
  const form = useWrite(open, writeType);
  useOpenReset(open, () => setText(""));
  const short = reason === "required" && text.trim().length < minReason;
  const submit = async () => {
    if (await form.run((key) => onConfirm(text.trim(), key))) onClose();
  };
  return (
    <SideDrawer
      open={open}
      title={title}
      subtitle={subtitle}
      dirty={(text.trim() !== "" || dirty) && !form.busy && !form.locked}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" color={danger ? "error" : "primary"} disabled={form.busy || form.locked || short || !canConfirm} onClick={submit}>
          {form.busy ? "Working…" : confirmLabel}
        </Button>
      }
    >
      {writeType && <NotMovedBanner writeType={writeType} />}
      {!(writeType && form.locked && form.error?.code === "not_moved_to_purchasing") && <WriteError error={form.error} writeType={writeType} />}
      {description && <Box sx={{ mb: 2, typography: "body2", color: tokens.color.ink }}>{description}</Box>}
      <ReadOnlyWhen locked={form.locked}>
        <Box sx={{ display: "grid", gap: 2 }}>
          {children}
          {reason === "required" && (
            <TextField
              label={reasonLabel}
              required
              value={text}
              onChange={(e) => setText(e.target.value)}
              multiline
              minRows={2}
              fullWidth
              size="small"
              inputProps={{ maxLength: 500 }}
              helperText={`At least ${minReason} characters. Kept in the history.`}
            />
          )}
        </Box>
      </ReadOnlyWhen>
      {reason === "required" && short && text.trim() !== "" && (
        <Typography variant="caption" sx={{ color: tokens.color.muted }}>
          {minReason - text.trim().length} more characters needed.
        </Typography>
      )}
    </SideDrawer>
  );
}
