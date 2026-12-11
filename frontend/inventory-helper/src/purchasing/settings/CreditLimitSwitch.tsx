// Release 5.5 Part B: the switch "Credit limit decides what is due" (docs/purchasing/build/CREDIT-BUCKET-PLAN.md).
// Admin only, with a reason kept in the settings history. Switching on applies the rule to every vendor with a credit
// limit at once (all of it is saved, or none of it). Switching off stops new money going oldest first; dates already
// changed stay as they are.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { SideDrawer, StatusChip, formatCents, tokens } from "../ui";
import { TextInput } from "../shared/fields";
import { SaveError } from "../shared/states";
import { formatDate } from "../shared/dates";
import { useLoad } from "../shared/useLoad";
import { useOpenReset } from "../shared/useOpenReset";
import { toApiError, type ApiError } from "../http";
import { settingsApi, type CreditLimitRule, type CreditLimitRuleChange } from "./settingsApi";

const MIN_REASON = 5;

/** One line on what switching on did. */
const switchedOnText = (r: CreditLimitRuleChange): string => {
  const changed = r.vendors.flatMap((v) => v.changed);
  const applied = r.vendors.flatMap((v) => v.applied);
  const over = changed.reduce((s, c) => s + c.overCents, 0);
  if (!changed.length && !applied.length) return "Switched on. Nothing needed to change today.";
  return [
    "Switched on.",
    changed.length ? `${changed.length} ${changed.length === 1 ? "invoice has" : "invoices have"} new dates${over ? ` (${formatCents(over)} over the limit, due on order dates)` : ""}.` : "",
    applied.length ? `${applied.length} ${applied.length === 1 ? "payment or credit" : "payments or credits"} went onto the oldest invoices.` : "",
  ]
    .filter(Boolean)
    .join(" ");
};

export function CreditLimitSwitch({ onChanged }: { onChanged: () => void }) {
  const loader = useCallback(() => settingsApi.creditLimitRule(), []);
  const state = useLoad<CreditLimitRule>(loader);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const s = state.data;
  if (!s) return null;
  if (!s.installed) {
    return (
      <Alert severity="info" data-testid="credit-limit-switch">
        The switch appears here once this server has the Release 5.5 Part B update (migration 150).
      </Alert>
    );
  }
  return (
    <Box data-testid="credit-limit-switch" sx={{ display: "grid", gap: 1 }}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
        <StatusChip tone={s.on ? "ok" : "neutral"} label={s.on ? "Switched on" : "Switched off"} />
        <Typography variant="body2" sx={{ flex: 1, minWidth: 200 }}>
          {s.on
            ? "Each vendor's credit limit decides what is due, and its money goes onto the oldest invoices first."
            : "Dates come from each invoice's terms only; money goes where staff put it."}
        </Typography>
        <Button size="small" variant={s.on ? "outlined" : "contained"} onClick={() => setOpen(true)}>
          {s.on ? "Switch off" : "Switch on"}
        </Button>
      </Box>
      {s.lastChange && (
        <Typography variant="caption" sx={{ color: tokens.color.muted }}>
          Last changed {s.lastChange.at ? formatDate(s.lastChange.at.slice(0, 10)) : ""}: {s.lastChange.reason}
        </Typography>
      )}
      {done && (
        <Alert severity="success" onClose={() => setDone(null)}>
          {done}
        </Alert>
      )}
      <SwitchDrawer
        open={open}
        on={!s.on}
        onClose={() => setOpen(false)}
        onSaved={(r) => {
          setDone(r.after.on ? switchedOnText(r) : "Switched off. Dates already changed stay as they are.");
          state.reload();
          onChanged();
        }}
      />
    </Box>
  );
}

function SwitchDrawer({ open, on, onClose, onSaved }: { open: boolean; on: boolean; onClose: () => void; onSaved: (r: CreditLimitRuleChange) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setReason("");
    setBusy(false);
    setError(null);
  });
  const tooShort = reason.trim().length < MIN_REASON;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await settingsApi.setCreditLimitRule({ on, reason: reason.trim() });
      onSaved(r);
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
      title={on ? "Switch on: credit limit decides what is due" : "Switch off: credit limit decides what is due"}
      dirty={reason.trim() !== "" && !busy}
      onClose={onClose}
      width={520}
      actions={
        <Button variant="contained" disabled={busy || tooShort} onClick={save}>
          {busy ? "Saving…" : on ? "Switch on" : "Switch off"}
        </Button>
      }
    >
      <SaveError error={error} />
      <Box sx={{ display: "grid", gap: 1.5 }}>
        {on ? (
          <Alert severity="warning">
            For every vendor with a credit limit, right away: money not yet on an invoice goes onto the oldest invoices, and the part of an invoice that
            doesn&apos;t fit in the limit becomes due on its order date. From then on every payment, credit and limit change works the same way. Check the
            preview below first. All of it is saved, or none of it.
          </Alert>
        ) : (
          <Alert severity="info">
            New payments and credits go where staff put them again. Dates the rule already changed stay as they are; change them with Change schedule if
            needed.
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
          helperText={`At least ${MIN_REASON} characters. Kept in the settings history.`}
        />
      </Box>
    </SideDrawer>
  );
}
