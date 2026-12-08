// Release 5.1: show or hide old data (entered before Dec 8, 2026) for everyone in Purchasing. One step: the change
// is a view of the same records, nothing is deleted, and it can be switched back at any time. A reason is required
// and kept in the settings history (OD-6).
import { useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer } from "../ui";
import { TextInput } from "../shared/fields";
import { SaveError } from "../shared/states";
import { formatDate, shortDay } from "../shared/dates";
import { useOpenReset } from "../shared/useOpenReset";
import { toApiError, type ApiError } from "../http";
import { settingsApi, type OldDataSetting } from "./settingsApi";

const MIN_REASON = 5;

export function OldDataDrawer({
  open,
  setting,
  onClose,
  onSaved,
}: {
  open: boolean;
  setting: OldDataSetting | null;
  onClose: () => void;
  onSaved: (show: boolean) => void;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setReason("");
    setBusy(false);
    setError(null);
  });

  const show = !(setting?.show ?? true); // what saving switches to
  const day = formatDate(setting?.before ?? "2026-12-08");
  const tooShort = reason.trim().length < MIN_REASON;

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await settingsApi.setOldData({ show, reason: reason.trim() });
      onSaved(show);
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
      title={show ? "Show old data" : "Hide old data"}
      subtitle={`Now: old data is ${setting?.show ?? true ? "shown" : "hidden"}`}
      dirty={reason.trim() !== "" && !busy}
      onClose={onClose}
      width={520}
      actions={
        <Button variant="contained" disabled={busy || tooShort} onClick={save}>
          {busy ? "Saving…" : show ? "Show old data" : "Hide old data"}
        </Button>
      }
    >
      <SaveError error={error} />
      <Box sx={{ display: "grid", gap: 1.5 }}>
        {show ? (
          <Alert severity="info">
            Everyone will see invoices entered before {day} again, with a grey &quot;Before {shortDay(setting?.before)}&quot; tag. Totals, vendor balances,
            reports and exports will include them.
          </Alert>
        ) : (
          <Alert severity="warning">
            For everyone, Purchasing will leave out invoices entered before {day} (the Invoice Tracker&apos;s), and the payments, credits and holds that
            belong only to them: lists, receiving, totals, vendor balances, statements, reports and exports. Nothing is deleted; an old invoice still
            opens from a link, and the integrity checks still cover everything.
          </Alert>
        )}
        <TextInput
          label="Reason"
          required
          value={reason}
          onChange={setReason}
          multiline
          minRows={2}
          inputProps={{ maxLength: 500 }}
          helperText={`At least ${MIN_REASON} characters, e.g. start with a clean slate in Purchasing. Kept in the settings history.`}
        />
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          The change reaches every screen within seconds (on the next load). You can switch it back at any time.
        </Typography>
      </Box>
    </SideDrawer>
  );
}
