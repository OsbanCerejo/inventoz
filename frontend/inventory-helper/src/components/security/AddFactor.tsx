import { useState } from "react";
import QRCode from "qrcode";
import { Alert, Box, Button, CircularProgress, Paper, Stack, TextField, Typography } from "@mui/material";
import KeyIcon from "@mui/icons-material/Key";
import PhoneIphoneIcon from "@mui/icons-material/PhoneIphone";
import { AddedFactor, errorText, securityApi, webauthnSupported } from "../../services/securityApi";

interface Props {
  /** Whether authenticator apps can be used (the server has its encryption key). */
  appAvailable: boolean;
  onAdded: (result: AddedFactor) => void;
}

/**
 * Add a security key / passkey (recommended), or an authenticator app (Google Authenticator, Microsoft Authenticator,
 * 1Password and the like). Used on the first-time setup page and on the Security page.
 */
const AddFactor = ({ appAvailable, onAdded }: Props) => {
  const [keyName, setKeyName] = useState("Security key");
  const [appName, setAppName] = useState("Authenticator app");
  const [busy, setBusy] = useState<"" | "key" | "app">("");
  const [error, setError] = useState("");
  const [app, setApp] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState("");

  const addKey = async () => {
    setBusy("key");
    setError("");
    try {
      onAdded(await securityApi.addKey(keyName.trim() || "Security key"));
      setKeyName("Security key");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const startApp = async () => {
    setBusy("app");
    setError("");
    try {
      const { secret, uri } = await securityApi.startApp();
      setApp({ secret, qr: await QRCode.toDataURL(uri, { margin: 1, width: 200 }) });
      setCode("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  const finishApp = async () => {
    setBusy("app");
    setError("");
    try {
      const result = await securityApi.finishApp(code, appName.trim() || "Authenticator app");
      setApp(null);
      setCode("");
      onAdded(result);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <Stack spacing={2}>
      {error && <Alert severity="error">{error}</Alert>}

      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <KeyIcon color="primary" />
          <Typography variant="subtitle1" fontWeight={600}>
            Security key or passkey (recommended)
          </Typography>
        </Stack>
        <Typography variant="body2" color="text.secondary" mb={1.5}>
          A YubiKey or similar key, or the passkey on your phone or computer. It only works on the real Inventoz address,
          so a fake sign-in page can't use it.
        </Typography>
        {webauthnSupported() ? (
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
            <TextField
              size="small"
              label="Name"
              value={keyName}
              onChange={(e) => setKeyName(e.target.value.slice(0, 60))}
              helperText='For example "Blue YubiKey" or "Work laptop"'
              disabled={Boolean(busy)}
            />
            <Box>
              <Button
                variant="contained"
                onClick={addKey}
                disabled={Boolean(busy)}
                startIcon={busy === "key" ? <CircularProgress size={18} color="inherit" /> : <KeyIcon />}
              >
                Add security key
              </Button>
            </Box>
          </Stack>
        ) : (
          <Alert severity="info">This browser can't use security keys. Use an up-to-date Chrome, Edge, Safari or Firefox.</Alert>
        )}
      </Paper>

      {appAvailable && (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Stack direction="row" spacing={1} alignItems="center" mb={1}>
            <PhoneIphoneIcon color="primary" />
            <Typography variant="subtitle1" fontWeight={600}>
              Authenticator app
            </Typography>
          </Stack>
          {!app ? (
            <>
              <Typography variant="body2" color="text.secondary" mb={1.5}>
                A 6-digit code from an app on your phone, such as Google Authenticator or Microsoft Authenticator.
              </Typography>
              <Button
                variant="outlined"
                onClick={startApp}
                disabled={Boolean(busy)}
                startIcon={busy === "app" ? <CircularProgress size={18} /> : <PhoneIphoneIcon />}
              >
                Set up an app
              </Button>
            </>
          ) : (
            <Stack spacing={1.5}>
              <Typography variant="body2">1. In the app, add an account and scan this picture.</Typography>
              <Box component="img" src={app.qr} alt="QR code for your authenticator app" sx={{ width: 200, height: 200 }} />
              <Typography variant="body2" color="text.secondary">
                Can't scan? Type this key in the app instead:{" "}
                <Box component="span" sx={{ fontFamily: "monospace", wordBreak: "break-all" }} data-testid="totp-secret">
                  {app.secret}
                </Box>
              </Typography>
              <Typography variant="body2">2. Type the 6-digit code the app shows.</Typography>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
                <TextField
                  size="small"
                  label="Code"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  inputProps={{ inputMode: "numeric", autoComplete: "one-time-code" }}
                  disabled={Boolean(busy)}
                  autoFocus
                />
                <TextField
                  size="small"
                  label="Name"
                  value={appName}
                  onChange={(e) => setAppName(e.target.value.slice(0, 60))}
                  disabled={Boolean(busy)}
                />
                <Box>
                  <Button variant="contained" onClick={finishApp} disabled={Boolean(busy) || code.length !== 6}>
                    Confirm
                  </Button>
                </Box>
              </Stack>
              <Box>
                <Button size="small" onClick={() => setApp(null)} disabled={Boolean(busy)}>
                  Cancel
                </Button>
              </Box>
            </Stack>
          )}
        </Paper>
      )}
    </Stack>
  );
};

export default AddFactor;
