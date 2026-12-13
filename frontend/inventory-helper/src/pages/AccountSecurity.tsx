import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from "@mui/material";
import { useAuth } from "../context/AuthContext";
import AddFactor from "../components/security/AddFactor";
import BackupCodes from "../components/security/BackupCodes";
import { AddedFactor, errorText, Factor, securityApi, SecurityEvent, SecurityStatus } from "../services/securityApi";

const when = (value: string | null) => (value ? new Date(value).toLocaleString() : "Never");

const EVENT_TEXT: Record<string, string> = {
  sign_in: "Signed in",
  sign_in_failed: "Wrong password typed",
  sign_in_refused: "Sign-in refused: account turned off",
  sign_out: "Signed out",
  sessions_ended_all: "Signed out everywhere",
  mfa_confirmed: "Confirmed with key or code",
  mfa_failed: "Wrong key or code",
  mfa_factor_added: "Added a key or app",
  mfa_factor_removed: "Removed a key or app",
  mfa_backup_codes_replaced: "Made new backup codes",
  mfa_reset: "Two-step sign-in reset by the owner",
  owner_recovery_code_issued: "Owner recovery code made in the server console",
  owner_password_set: "Owner password set in the server console",
  owner_set: "Made the owner",
};

const eventText = (e: SecurityEvent) => {
  if (EVENT_TEXT[e.event]) {
    const name = e.details && typeof e.details.name === "string" ? ` (${e.details.name})` : "";
    return `${EVENT_TEXT[e.event]}${name}`;
  }
  if (e.event.startsWith("user_")) return `Account change: ${e.event.slice(5).replace(/_/g, " ")}`;
  return e.event.replace(/_/g, " ");
};

/** /account/security: everyone's own two-step sign-in, backup codes, sessions and recent sign-in history. */
const AccountSecurity = () => {
  const { logout } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState<Factor | null>(null);
  const [confirmEverywhere, setConfirmEverywhere] = useState(false);
  const [confirmNewCodes, setConfirmNewCodes] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, h] = await Promise.all([securityApi.status(), securityApi.history().catch(() => [])]);
      setStatus(s);
      setEvents(h);
    } catch (e) {
      setError(errorText(e, "Couldn't load your security settings. Reload the page."));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const added = (result: AddedFactor) => {
    if (result.backupCodes && result.backupCodes.length) setCodes(result.backupCodes);
    setNotice("Added.");
    load();
  };

  if (!status) {
    return (
      <Container maxWidth="md" sx={{ py: 4 }}>
        {error ? <Alert severity="error">{error}</Alert> : <CircularProgress />}
      </Container>
    );
  }

  return (
    <Container maxWidth="md" sx={{ py: 3 }}>
      <Typography variant="h4" component="h1" gutterBottom>
        Security
      </Typography>
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError("")}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice("")}>
          {notice}
        </Alert>
      )}

      {codes && (
        <Paper sx={{ p: 3, mb: 3 }}>
          <Typography variant="h6" gutterBottom>
            Your new backup codes
          </Typography>
          <BackupCodes codes={codes} continueLabel="Done" onContinue={() => setCodes(null)} />
        </Paper>
      )}

      <Paper sx={{ p: 3, mb: 3 }}>
        <Stack direction="row" spacing={1} alignItems="center" mb={1}>
          <Typography variant="h6">Two-step sign-in</Typography>
          <Chip size="small" color={status.enabled ? "success" : "default"} label={status.enabled ? "On" : "Off"} />
          {status.isOwner && <Chip size="small" color="secondary" label="Owner" />}
        </Stack>
        {/* Optional for everyone while MFA_ENFORCEMENT is off (owner, Dec 13): the warning shows only once it is required. */}
        {status.enforced && status.required && !status.enabled && (
          <Alert severity="warning" sx={{ mb: 2 }}>
            Your account can change money, people or customer details, so it needs two-step sign-in. Add a security key
            or an authenticator app below.
          </Alert>
        )}
        {!status.enabled && !(status.enforced && status.required) && (
          <Typography variant="body2" color="text.secondary" mb={2}>
            Optional. When it's on, signing in asks for your security key or a code after the password.
          </Typography>
        )}
        {status.isOwner && status.enabled && status.factors.filter((f) => f.type === "webauthn").length < 2 && (
          <Alert severity="info" sx={{ mb: 2 }}>
            As the owner, keep two security keys: one you carry and a spare kept somewhere safe.
          </Alert>
        )}

        {status.factors.length > 0 && (
          <Table size="small" sx={{ mb: 2 }}>
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Kind</TableCell>
                <TableCell>Added</TableCell>
                <TableCell>Last used</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {status.factors.map((f) => (
                <TableRow key={f.id}>
                  <TableCell>{f.name}</TableCell>
                  <TableCell>{f.type === "webauthn" ? "Security key / passkey" : "Authenticator app"}</TableCell>
                  <TableCell>{when(f.createdAt)}</TableCell>
                  <TableCell>{when(f.lastUsedAt)}</TableCell>
                  <TableCell align="right">
                    <Button size="small" color="error" disabled={busy} onClick={() => setRemoving(f)}>
                      Remove
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <Typography variant="subtitle1" fontWeight={600} mt={1} mb={1}>
          {status.factors.length ? "Add another" : "Turn it on"}
        </Typography>
        <AddFactor appAvailable={status.totpAvailable} onAdded={added} />

        {status.enabled && (
          <Box mt={3}>
            <Typography variant="subtitle1" fontWeight={600}>
              Backup codes
            </Typography>
            <Typography variant="body2" color="text.secondary" mb={1}>
              {status.backupCodesLeft} of 10 unused. Each one works once, if you lose your key or phone.
            </Typography>
            <Button variant="outlined" disabled={busy} onClick={() => setConfirmNewCodes(true)}>
              Make new backup codes
            </Button>
          </Box>
        )}
      </Paper>

      <Paper sx={{ p: 3, mb: 3 }}>
        <Typography variant="h6" gutterBottom>
          Sign out everywhere
        </Typography>
        <Typography variant="body2" color="text.secondary" mb={2}>
          Ends your sign-in on every computer, phone and tab, this one included. Use it if you signed in somewhere you
          shouldn't have, or think someone knows your password (then change it).
        </Typography>
        <Button variant="outlined" color="error" disabled={busy} onClick={() => setConfirmEverywhere(true)}>
          Sign out everywhere
        </Button>
      </Paper>

      <Paper sx={{ p: 3 }}>
        <Typography variant="h6" gutterBottom>
          Recent activity
        </Typography>
        {events.length === 0 ? (
          <Typography variant="body2" color="text.secondary">
            Nothing yet.
          </Typography>
        ) : (
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>When</TableCell>
                <TableCell>What</TableCell>
                <TableCell>Network address</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {events.map((e) => (
                <TableRow key={e.seq}>
                  <TableCell>{when(e.at)}</TableCell>
                  <TableCell>
                    {eventText(e)}
                    {!e.byThisPerson && " (by someone else)"}
                  </TableCell>
                  <TableCell>{e.ip || ""}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Paper>

      <Dialog open={Boolean(removing)} onClose={() => setRemoving(null)}>
        <DialogTitle>Remove "{removing?.name}"?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            It stops working at once.
            {status.factors.length === 1 && !status.required && " It's your only one, so two-step sign-in turns off and your backup codes stop working."}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemoving(null)}>Keep it</Button>
          <Button
            color="error"
            disabled={busy}
            onClick={() =>
              act(async () => {
                const f = removing;
                setRemoving(null);
                if (!f) return;
                const r = await securityApi.removeFactor(f.id);
                setNotice(r.turnedOff ? "Removed. Two-step sign-in is off." : "Removed.");
                await load();
              })
            }
          >
            Remove
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={confirmNewCodes} onClose={() => setConfirmNewCodes(false)}>
        <DialogTitle>Make new backup codes?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">Your old backup codes stop working at once.</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmNewCodes(false)}>Cancel</Button>
          <Button
            variant="contained"
            disabled={busy}
            onClick={() =>
              act(async () => {
                setConfirmNewCodes(false);
                setCodes((await securityApi.newBackupCodes()).backupCodes);
                await load();
              })
            }
          >
            Make new codes
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={confirmEverywhere} onClose={() => setConfirmEverywhere(false)}>
        <DialogTitle>Sign out everywhere?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">You'll need to sign in again here too.</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmEverywhere(false)}>Cancel</Button>
          <Button
            color="error"
            variant="contained"
            disabled={busy}
            onClick={() =>
              act(async () => {
                setConfirmEverywhere(false);
                await securityApi.signOutEverywhere();
                logout();
                navigate("/login", { replace: true });
              })
            }
          >
            Sign out everywhere
          </Button>
        </DialogActions>
      </Dialog>
    </Container>
  );
};

export default AccountSecurity;
