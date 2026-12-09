// Change who sees one Purchasing area (or the bank-details capability). Turning something off is one step;
// anything else is reviewed on a second step in the panel before it is saved. A reason is always required.
import { useMemo, useState } from "react";
import { Alert, Autocomplete, Box, Button, TextField, Typography } from "@mui/material";
import { SideDrawer } from "../ui";
import { FormGrid, SelectField, TextInput } from "../shared/fields";
import { SaveError } from "../shared/states";
import { useOpenReset } from "../shared/useOpenReset";
import { toApiError, type ApiError } from "../http";
import { AUDIENCE_HELP, AUDIENCE_LABELS, MODE_HELP, MODE_LABELS, type SettingRow } from "./format";
import { settingsApi, type AppUser, type Audience, type Flag, type Mode } from "./settingsApi";

const MIN_REASON = 5;

const describe = (mode: Mode, audience: Audience, names: string[]): string =>
  mode === "off" ? "Off for everyone" : `${MODE_LABELS[mode]} for ${audience === "named" ? names.join(", ") || "nobody" : AUDIENCE_LABELS[audience].toLowerCase()}`;

export function FlagDrawer({
  open,
  row,
  flag,
  users,
  usersError,
  startOff,
  onClose,
  onSaved,
}: {
  open: boolean;
  row: SettingRow | null;
  flag: Flag | null;
  users: AppUser[];
  usersError: ApiError | null;
  /** Opened from "Turn off": starts with Off chosen. */
  startOff: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [mode, setMode] = useState<Mode>("off");
  const [audience, setAudience] = useState<Audience>("admins");
  const [named, setNamed] = useState<number[]>([]);
  const [reason, setReason] = useState("");
  const [step, setStep] = useState<1 | 2>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setMode(startOff ? "off" : flag?.mode ?? "off");
    setAudience(row?.adminsOnly ? "admins" : flag?.audience ?? "admins");
    setNamed(flag?.namedUserIds ?? []);
    setReason("");
    setStep(1);
    setBusy(false);
    setError(null);
  });

  const byId = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const nameOf = (id: number) => byId.get(id)?.name ?? `User ${id}`;
  const options = users.filter((u) => u.isActive || named.includes(u.id));
  const before = flag ? describe(flag.mode, flag.audience, flag.namedUserIds.map(nameOf)) : "";
  const after = describe(mode, audience, named.map(nameOf));
  const sameIds = (a: number[], b: number[]) => JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));
  const changed = Boolean(flag) && (mode !== flag?.mode || (mode !== "off" && (audience !== flag?.audience || (audience === "named" && !sameIds(named, flag?.namedUserIds ?? [])))));
  const dirty = changed || reason.trim() !== "";
  const turningOff = mode === "off";

  let problem: string | null = null;
  if (!changed) problem = turningOff ? "This is already off." : "Nothing changes yet. Pick another state or audience.";
  else if (!turningOff && audience === "named" && named.length === 0) problem = "Choose at least one person.";
  else if (reason.trim().length < MIN_REASON) problem = `Write a reason of at least ${MIN_REASON} characters.`;

  const save = async () => {
    if (!row) return;
    setBusy(true);
    setError(null);
    try {
      await settingsApi.setFlag(row.key, {
        mode,
        audience,
        ...(audience === "named" ? { namedUserIds: named } : {}),
        reason: reason.trim(),
      });
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
      setStep(1);
    } finally {
      setBusy(false);
    }
  };

  const label = row?.label ?? "";
  return (
    <SideDrawer
      open={open}
      title={turningOff && step === 1 && flag?.mode !== "off" ? `Turn off ${label}` : `Change ${label}`}
      subtitle={`Now: ${before}`}
      dirty={dirty && !busy}
      onClose={onClose}
      width={520}
      actions={
        step === 2 ? (
          <>
            <Button onClick={() => setStep(1)} disabled={busy}>
              Back
            </Button>
            <Button variant="contained" disabled={busy} onClick={save}>
              {busy ? "Saving…" : "Confirm change"}
            </Button>
          </>
        ) : turningOff ? (
          <Button variant="contained" color="error" disabled={busy || Boolean(problem)} onClick={save}>
            {busy ? "Saving…" : "Turn off"}
          </Button>
        ) : (
          <Button variant="contained" disabled={Boolean(problem)} onClick={() => setStep(2)}>
            Review change
          </Button>
        )
      }
    >
      <SaveError error={error} />
      {step === 1 ? (
        <FormGrid>
          <Box className="span">
            <SelectField
              label="State"
              value={mode}
              onChange={(v) => setMode(v as Mode)}
              options={(Object.keys(MODE_LABELS) as Mode[]).map((m) => ({ value: m, label: MODE_LABELS[m] }))}
              helperText={MODE_HELP[mode]}
            />
          </Box>
          {!turningOff && (
            <Box className="span">
              <SelectField
                label="Who sees it"
                value={audience}
                onChange={(v) => setAudience(v as Audience)}
                options={(row?.adminsOnly ? (["admins"] as Audience[]) : (Object.keys(AUDIENCE_LABELS) as Audience[])).map((a) => ({ value: a, label: AUDIENCE_LABELS[a] }))}
                disabled={row?.adminsOnly}
                helperText={row?.adminsOnly ? "This area is always for admins only." : AUDIENCE_HELP[audience]}
              />
            </Box>
          )}
          {!turningOff && audience === "named" && (
            <Box className="span">
              {usersError ? (
                <Alert severity="error">The list of people could not be loaded. {usersError.message}</Alert>
              ) : (
                <Autocomplete
                  multiple
                  options={options}
                  value={named.map((id) => byId.get(id) ?? { id, name: `User ${id}`, username: "", email: "", role: "", isActive: false })}
                  getOptionLabel={(u) => (u.email ? `${u.name} (${u.email})` : u.name)}
                  isOptionEqualToValue={(a, b) => a.id === b.id}
                  onChange={(_, list) => setNamed(list.map((u) => u.id))}
                  renderInput={(params) => <TextField {...params} label="People" size="small" helperText="Only these people see it. Their permissions still apply." />}
                />
              )}
            </Box>
          )}
          <Box className="span">
            <TextInput
              label="Reason"
              required
              value={reason}
              onChange={setReason}
              multiline
              minRows={2}
              inputProps={{ maxLength: 500 }}
              helperText={`At least ${MIN_REASON} characters, e.g. pilot with the accounts team. Kept in the settings history.`}
            />
          </Box>
          {problem && changed && (
            <Typography variant="body2" className="span" sx={{ color: "error.main" }}>
              {problem}
            </Typography>
          )}
          {turningOff && changed && (
            <Alert severity="info" className="span">
              Turning off is saved at once. Screens hide and requests are refused within seconds; no data is removed.
            </Alert>
          )}
        </FormGrid>
      ) : (
        <Box sx={{ display: "grid", gap: 1.5 }} aria-live="polite">
          <Alert severity="warning">
            {label} will be {after.charAt(0).toLowerCase() + after.slice(1)}.
          </Alert>
          <Typography variant="body2">Before: {before}.</Typography>
          <Typography variant="body2">Reason: {reason.trim()}</Typography>
          <Typography variant="body2" sx={{ color: "text.secondary" }}>
            The change takes effect within seconds for everyone it affects. You can turn it off again at any time.
          </Typography>
        </Box>
      )}
    </SideDrawer>
  );
}
