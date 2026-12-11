// Saving with the protected past: a save that would change an ended month comes back from the server as
// "correction_needed" with the effect on each month. This hook then shows the before/after totals and asks for a
// reason; saving again with the reason makes it a recorded correction. Buttons stay disabled while a save runs, and
// each attempt carries its own request id, so a double click can't save twice.
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from "@mui/material";
import { toast } from "react-toastify";
import { type EffectMonth } from "./logic";
import { effectFromError, toApiError, type ApiError } from "./api";
import { C, useOpex } from "./core";
import { EffectTable } from "./ui";

interface Pending {
  months: EffectMonth[];
  attempt: (reason: string) => Promise<unknown>;
  title: string;
  resolve: (ok: boolean) => void;
}

/**
 * `run(attempt, { success })`: calls attempt(undefined); a correction_needed refusal opens the reason dialog, which
 * calls attempt(reason). Resolves true when saved. Other refusals are shown as a toast (and resolve false).
 */
export const useSaver = (): { run: (attempt: (reason?: string) => Promise<unknown>, opts?: { success?: string; title?: string }) => Promise<boolean>; busy: boolean; dialog: ReactNode; lastError: ApiError | null } => {
  const { me, changed } = useOpex();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [reason, setReason] = useState("");
  const [lastError, setLastError] = useState<ApiError | null>(null);
  const running = useRef(false);

  const run = useCallback(
    async (attempt: (reason?: string) => Promise<unknown>, opts: { success?: string; title?: string } = {}) => {
      if (running.current) return false;
      running.current = true;
      setBusy(true);
      setLastError(null);
      let correction: ApiError | null = null;
      try {
        await attempt(undefined);
        if (opts.success) toast.success(opts.success);
        changed();
        return true;
      } catch (e) {
        const err = toApiError(e);
        if (err.code === "correction_needed") correction = err;
        else {
          setLastError(err);
          toast.error(err.message);
        }
      } finally {
        running.current = false;
        setBusy(false);
      }
      if (!correction) return false;
      const months = effectFromError(correction);
      setReason("");
      return new Promise<boolean>((resolve) => setPending({ months, attempt, title: opts.title || "Correct an ended month", resolve }));
    },
    [changed]
  );

  const confirm = async () => {
    if (!pending || !reason.trim() || running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await pending.attempt(reason.trim());
      toast.success("Corrected. The change is recorded with your reason.");
      changed();
      pending.resolve(true);
      setPending(null);
    } catch (e) {
      const err = toApiError(e);
      setLastError(err);
      toast.error(err.message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    pending?.resolve(false);
    setPending(null);
  };

  const dialog = (
    <Dialog open={!!pending} onClose={cancel} maxWidth="sm" fullWidth aria-labelledby="opex-correction-title">
      <DialogTitle id="opex-correction-title">{pending?.title}</DialogTitle>
      <DialogContent>
        <Typography sx={{ fontSize: 14, color: C.muted, mb: 1.5 }}>
          This changes months that have already ended. Their totals change as shown. Give a reason: it is kept with the change in the history, and the months are marked as corrected.
        </Typography>
        {pending && <EffectTable months={pending.months} currentMonth={me.currentMonth} />}
        <Box sx={{ mt: 2 }}>
          <TextField
            label="Reason for the correction"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            fullWidth
            multiline
            minRows={2}
            inputProps={{ maxLength: 500, "data-testid": "opex-correction-reason" }}
            autoFocus
          />
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={cancel}>Cancel</Button>
        <Button variant="contained" onClick={confirm} disabled={!reason.trim() || busy}>
          Save correction
        </Button>
      </DialogActions>
    </Dialog>
  );

  return { run, busy, dialog, lastError };
};
