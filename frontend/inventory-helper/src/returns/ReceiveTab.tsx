// The scan station: scan the return label, say where it came from, open the box now or later (RT-9), add the items.
import { useRef, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import { Alert, Box, Button, Checkbox, CircularProgress, FormControlLabel, Link, MenuItem, Paper, Stack, TextField, Typography } from "@mui/material";
import { returnsApi, toApiError, type ApiError, type Match, type Meta, type PackageInput, type ReturnDetail } from "./api";
import { BoxWorkspace } from "./BoxWorkspace";
import { PackageFields } from "./BoxParts";
import { ErrorNote } from "./parts";
import { fmtDateTime } from "./logic";

type Phase = { kind: "scan" } | { kind: "new"; trackingNumber: string | null; carrier: string | null } | { kind: "box"; detail: ReturnDetail };

export const ReceiveTab = ({ meta, onCountsChanged }: { meta: Meta; onCountsChanged: () => void }) => {
  const [phase, setPhase] = useState<Phase>({ kind: "scan" });
  const [label, setLabel] = useState("");
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [form, setForm] = useState<PackageInput>({});
  const [noTracking, setNoTracking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const scanRef = useRef<HTMLInputElement | null>(null);

  const backToScan = (msg?: string) => {
    setPhase({ kind: "scan" });
    setLabel("");
    setMatches(null);
    setForm({});
    setNoTracking(false);
    setError(null);
    setMessage(msg || null);
    onCountsChanged();
    setTimeout(() => scanRef.current?.focus(), 80);
  };

  const scan = async () => {
    const t = label.trim();
    if (!t) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const r = await returnsApi.scan(t);
      if (r.matches.length) setMatches(r.matches);
      else {
        setMatches(null);
        setForm({ trackingNumber: r.trackingNumber });
        setPhase({ kind: "new", trackingNumber: r.trackingNumber, carrier: r.carrier });
      }
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  const openExisting = async (m: Match) => {
    setBusy(true);
    setError(null);
    try {
      const d = m.status === "waiting" && meta.can.receive ? await returnsApi.open(m.id) : await returnsApi.detail(m.id);
      setMatches(null);
      setPhase({ kind: "box", detail: d });
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async (openNow: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const d = await returnsApi.create({ ...form, trackingNumber: noTracking ? null : form.trackingNumber, noTrackingReason: noTracking ? form.noTrackingReason : null, openNow });
      if (openNow) {
        setPhase({ kind: "box", detail: d });
        setMessage(null);
        onCountsChanged();
      } else backToScan(`${d.returnNumber} saved. It waits in "Waiting to open".`);
    } catch (e) {
      const err = toApiError(e);
      if (err.code === "already_received" && err.details?.matches) {
        setMatches(err.details.matches);
        setPhase({ kind: "scan" });
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  if (phase.kind === "box") {
    return (
      <Stack spacing={2}>
        <Box>
          <Button variant="outlined" onClick={() => backToScan()} data-testid="returns-next-label">
            Scan the next label
          </Button>
        </Box>
        <BoxWorkspace
          detail={phase.detail}
          meta={meta}
          onChange={(d) => {
            setPhase({ kind: "box", detail: d });
            onCountsChanged();
          }}
          onClosed={() => backToScan("Return finished. Scan the next label.")}
        />
      </Stack>
    );
  }

  if (phase.kind === "new") {
    const ready = !!form.channel && (noTracking ? !!form.noTrackingReason && (form.noTrackingReason !== "other" || !!(form.notes || "").trim()) : !!form.trackingNumber);
    return (
      <Paper variant="outlined" sx={{ p: 2, maxWidth: 720 }}>
        <Typography variant="h6" fontWeight={700} sx={{ mb: 1 }}>
          New return
        </Typography>
        {noTracking ? (
          <TextField
            select
            fullWidth
            size="small"
            sx={{ mb: 1.5 }}
            label="Why there is no tracking number"
            value={form.noTrackingReason || ""}
            onChange={(e) => setForm({ ...form, noTrackingReason: e.target.value })}
            inputProps={{ "data-testid": "returns-no-tracking-reason" }}
          >
            {meta.noTrackingReasons.map((r) => (
              <MenuItem key={r.code} value={r.code}>
                {r.label}
              </MenuItem>
            ))}
          </TextField>
        ) : (
          <Typography sx={{ mb: 1.5 }}>
            Tracking <b>{phase.trackingNumber}</b>
            {phase.carrier ? ` (${phase.carrier})` : ""}
          </Typography>
        )}
        <PackageFields meta={meta} value={form} onChange={setForm} error={error} />
        <ErrorNote error={error} />
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
          <Button variant="contained" disabled={!ready || busy} onClick={() => save(true)} data-testid="returns-open-now">
            {busy ? <CircularProgress size={18} /> : "Open the box now"}
          </Button>
          <Button variant="outlined" disabled={!ready || busy} onClick={() => save(false)} data-testid="returns-open-later">
            Save, open later
          </Button>
          <Button disabled={busy} onClick={() => backToScan()}>
            Cancel
          </Button>
        </Stack>
      </Paper>
    );
  }

  return (
    <Stack spacing={2} sx={{ maxWidth: 720 }}>
      {message && (
        <Alert severity="success" onClose={() => setMessage(null)} data-testid="returns-message">
          {message}
        </Alert>
      )}
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="h6" fontWeight={700} sx={{ mb: 1 }}>
          Scan the return label
        </Typography>
        <Stack direction="row" spacing={1}>
          <TextField
            fullWidth
            autoFocus
            inputRef={scanRef}
            label="Tracking number"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                scan();
              }
            }}
            inputProps={{ "data-testid": "returns-scan-label" }}
          />
          <Button variant="contained" onClick={scan} disabled={busy || !label.trim()}>
            {busy ? <CircularProgress size={18} /> : "Go"}
          </Button>
        </Stack>
        <FormControlLabel
          sx={{ mt: 1 }}
          control={
            <Checkbox
              checked={noTracking}
              onChange={(e) => {
                setNoTracking(e.target.checked);
                if (e.target.checked) {
                  setForm({});
                  setMatches(null);
                  setPhase({ kind: "new", trackingNumber: null, carrier: null });
                }
              }}
              inputProps={{ "aria-label": "No tracking number" }}
            />
          }
          label="No tracking number (dropped off, label missing or damaged)"
        />
        <ErrorNote error={error} />
      </Paper>
      {matches && (
        <Alert severity="warning" data-testid="returns-already-received">
          <Typography fontWeight={700}>This label was already received.</Typography>
          {matches.map((m) => (
            <Stack key={m.id} direction="row" spacing={1} alignItems="center" sx={{ mt: 1 }}>
              <Typography variant="body2">
                <Link component={RouterLink} to={`/returns/${m.id}`}>
                  {m.returnNumber}
                </Link>
                , {fmtDateTime(m.receivedAt)}
                {m.receivedByName ? ` by ${m.receivedByName}` : ""} · {m.statusLabel}
              </Typography>
              {m.status !== "done" && (
                <Button size="small" variant="contained" disabled={busy} onClick={() => openExisting(m)}>
                  {m.status === "waiting" ? "Open it now" : "Continue"}
                </Button>
              )}
            </Stack>
          ))}
        </Alert>
      )}
    </Stack>
  );
};
