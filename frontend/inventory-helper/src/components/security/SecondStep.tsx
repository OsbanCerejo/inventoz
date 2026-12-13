import { useEffect, useState } from "react";
import { Alert, Box, Button, CircularProgress, Link, Stack, TextField, Typography } from "@mui/material";
import KeyIcon from "@mui/icons-material/Key";
import { errorText, securityApi, SecurityStatus, webauthnSupported } from "../../services/securityApi";

interface Props {
  /** Called once the server accepted the key or code. */
  onConfirmed: () => void;
}

/**
 * The second step: the person's security key, a code from their authenticator app, or a backup code. Shows only what
 * the person has set up. Used after the password at sign-in, and in the "Confirm it's you" box for sensitive changes.
 */
const SecondStep = ({ onConfirmed }: Props) => {
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [appCode, setAppCode] = useState("");
  const [backupCode, setBackupCode] = useState("");
  const [showBackup, setShowBackup] = useState(false);

  useEffect(() => {
    securityApi
      .status()
      .then(setStatus)
      .catch((e) => setLoadError(errorText(e, "Couldn't load your sign-in options. Reload the page.")));
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      onConfirmed();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return <Alert severity="error">{loadError}</Alert>;
  if (!status) {
    return (
      <Box display="flex" justifyContent="center" py={3}>
        <CircularProgress size={28} />
      </Box>
    );
  }

  const hasKey = status.factors.some((f) => f.type === "webauthn");
  const hasApp = status.factors.some((f) => f.type === "totp");

  return (
    <Stack spacing={2.5}>
      {error && <Alert severity="error">{error}</Alert>}

      {hasKey && (
        <Box>
          <Button
            variant="contained"
            size="large"
            fullWidth
            startIcon={busy ? <CircularProgress size={18} color="inherit" /> : <KeyIcon />}
            disabled={busy || !webauthnSupported()}
            onClick={() => run(() => securityApi.confirmWithKey())}
          >
            Use my security key
          </Button>
          <Typography variant="body2" color="text.secondary" mt={1}>
            {webauthnSupported()
              ? "Plug in or tap your key (or use your phone or computer's passkey) when the browser asks."
              : "This browser can't use security keys. Use a code instead."}
          </Typography>
        </Box>
      )}

      {hasApp && (
        <Box
          component="form"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => securityApi.confirmWithAppCode(appCode));
          }}
        >
          <Typography variant="subtitle2" gutterBottom>
            Code from your authenticator app
          </Typography>
          <Stack direction="row" spacing={1}>
            <TextField
              size="small"
              value={appCode}
              onChange={(e) => setAppCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="6 digits"
              inputProps={{ inputMode: "numeric", autoComplete: "one-time-code", "aria-label": "Code from your authenticator app" }}
              disabled={busy}
              autoFocus={!hasKey}
            />
            <Button type="submit" variant={hasKey ? "outlined" : "contained"} disabled={busy || appCode.length !== 6}>
              Confirm
            </Button>
          </Stack>
        </Box>
      )}

      {showBackup || (!hasKey && !hasApp) ? (
        <Box
          component="form"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => securityApi.confirmWithBackupCode(backupCode));
          }}
        >
          <Typography variant="subtitle2" gutterBottom>
            Backup code
          </Typography>
          <Typography variant="body2" color="text.secondary" mb={1}>
            One of the 10 codes you printed or saved. Each code works once.
          </Typography>
          <Stack direction="row" spacing={1}>
            <TextField
              size="small"
              value={backupCode}
              onChange={(e) => setBackupCode(e.target.value.toUpperCase().slice(0, 11))}
              placeholder="XXXXX-XXXXX"
              inputProps={{ autoComplete: "off", "aria-label": "Backup code" }}
              disabled={busy}
              autoFocus
            />
            <Button type="submit" variant="outlined" disabled={busy || backupCode.replace(/[^A-Z0-9]/g, "").length < 10}>
              Confirm
            </Button>
          </Stack>
        </Box>
      ) : (
        <Link component="button" type="button" variant="body2" onClick={() => setShowBackup(true)} sx={{ alignSelf: "flex-start" }}>
          Lost your key or phone? Use a backup code
        </Link>
      )}
    </Stack>
  );
};

export default SecondStep;
