import { ReactNode, useEffect, useState } from "react";
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from "@mui/material";
import { Change, PersonPreview, RolePreview } from "../services/accessApi";
import { errorText } from "../services/securityApi";

// Pieces shared by the Access review page and the Users page (permissions redesign, checkpoints 2 and 3): the dialog
// that asks for a reason before a change, and the preview of what a change gives or takes away.

const toIso = (local: string) => (local ? new Date(local).toISOString() : null);

const names = (list: Change[]) => list.map((c) => c.label).join(", ");

/** "After this change Maria gains: See products. Loses: nothing." */
export const PersonChange = ({ preview, who }: { preview: PersonPreview; who?: string }) => {
  const name = who || preview.person.name || "this person";
  if (preview.owner) return <Typography variant="body2">The owner holds everything; nothing changes for them.</Typography>;
  return (
    <Box data-testid="change-preview">
      <Typography variant="body2">
        After this change {name} <b>gains</b>: {preview.gains.length ? names(preview.gains) : "nothing"}.
      </Typography>
      <Typography variant="body2">
        {name} <b>loses</b>: {preview.losses.length ? names(preview.losses) : "nothing"}.
      </Typography>
      {preview.conflictsAfter ? (
        <Typography variant="caption" color="warning.main" display="block">
          {preview.conflictsAfter} permission{preview.conflictsAfter === 1 ? "" : "s"} would need something else to work.
        </Typography>
      ) : null}
    </Box>
  );
};

/** Who gains and who loses what if a role changes. */
export const RoleChange = ({ preview }: { preview: RolePreview }) => {
  const affected = preview.people.filter((p) => p.gains.length || p.losses.length);
  return (
    <Box data-testid="role-change-preview">
      <Typography variant="body2" gutterBottom>
        {preview.holders === 0
          ? `Nobody has ${preview.role.name} now, so this changes nobody's access today.`
          : `${preview.holders} ${preview.holders === 1 ? "person has" : "people have"} ${preview.role.name}.`}
        {preview.holders > 0 && affected.length === 0 ? " None of them gains or loses anything (they have it from elsewhere)." : ""}
      </Typography>
      {affected.map((p) => (
        <Typography key={p.id} variant="body2">
          <b>{p.name}</b>: gains {p.gains.length ? names(p.gains) : "nothing"}; loses {p.losses.length ? names(p.losses) : "nothing"}.
        </Typography>
      ))}
    </Box>
  );
};

/**
 * Asks for a reason (and optionally dates) before a change; every change is kept in the security history. preview,
 * when given, loads what the change would do and shows it above the reason.
 */
export const ReasonDialog = ({
  open,
  title,
  text,
  withDates = false,
  confirm = "Save",
  preview,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  text?: string;
  withDates?: boolean;
  confirm?: string;
  preview?: () => Promise<ReactNode>;
  onClose: () => void;
  onSubmit: (reason: string, startsAt: string | null, expiresAt: string | null) => Promise<void>;
}) => {
  const [reason, setReason] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<ReactNode>(null);
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    setReason("");
    setStartsAt("");
    setExpiresAt("");
    setError("");
    setShown(null);
    let live = true;
    if (preview) {
      setPreviewing(true);
      preview()
        .then((node) => live && setShown(node))
        .catch((e) => live && setShown(<Alert severity="warning">Couldn&apos;t preview this change: {errorText(e)}</Alert>))
        .finally(() => live && setPreviewing(false));
    }
    return () => {
      live = false;
    };
    // The preview is loaded once each time the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await onSubmit(reason.trim(), toIso(startsAt), toIso(expiresAt));
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {text && <Typography variant="body2">{text}</Typography>}
          {preview && (previewing ? <CircularProgress size={20} /> : shown)}
          <TextField label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus fullWidth inputProps={{ maxLength: 255 }} />
          {withDates && (
            <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
              <TextField label="Starts (optional)" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} InputLabelProps={{ shrink: true }} fullWidth />
              <TextField label="Ends (optional)" type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} InputLabelProps={{ shrink: true }} fullWidth />
            </Stack>
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={submit} disabled={busy || reason.trim().length < 3}>
          {confirm}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
