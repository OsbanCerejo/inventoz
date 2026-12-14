import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  CircularProgress,
  Container,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import { Link as RouterLink } from "react-router-dom";
import { accessApi, ChainCheck, SecurityEvent } from "../services/accessApi";
import { errorText } from "../services/securityApi";
import { getServerUrl } from "../config/api";

// /security-history (owner only; permissions redesign checkpoint 3, plan section 5): everything recorded in the
// security history since checkpoint 1 (sign-ins, two-step sign-in, sessions, account changes, access changes and the
// switch), newest first, with filters by person, kind and date, and the chain check that shows whether any row was
// changed or removed outside the app.

const KINDS: { value: string; label: string }[] = [
  { value: "", label: "Everything" },
  { value: "sign_", label: "Sign-ins and sign-outs" },
  { value: "sessions", label: "Sessions ended" },
  { value: "mfa_", label: "Two-step sign-in" },
  { value: "owner_", label: "Owner recovery" },
  { value: "user_", label: "Account changes" },
  { value: "access.", label: "Access changes (all)" },
  { value: "access.switch", label: "The switch" },
  { value: "access.role.", label: "Roles given or taken back" },
  { value: "access.roleDef", label: "Roles made or changed" },
  { value: "access.exception", label: "Exceptions" },
  { value: "access.grant", label: "Grant authority" },
  { value: "access.decision", label: "Review decisions" },
  { value: "access.shadow", label: "Shadow mode" },
];

const LABEL: Record<string, string> = {
  sign_in: "Signed in",
  sign_in_failed: "Sign-in failed",
  sign_in_refused: "Sign-in refused",
  sign_out: "Signed out",
  sessions_ended_all: "All sessions ended",
  mfa_failed: "Two-step code wrong",
  mfa_confirmed: "Two-step sign-in confirmed",
  mfa_factor_added: "Two-step sign-in set up",
  mfa_factor_removed: "Two-step sign-in removed",
  mfa_backup_codes_replaced: "Backup codes replaced",
  mfa_reset: "Two-step sign-in reset",
  owner_recovery_code_issued: "Owner recovery code made",
  "access.role.assigned": "Role given",
  "access.role.removed": "Role taken back",
  "access.exception.added": "Exception added",
  "access.exception.ended": "Exception ended",
  "access.decision": "Review decided",
  "access.switch.on": "Switched over to the new rules",
  "access.switch.off": "Switched back to today's checks",
  "access.switch.mode": "Switch moved",
  "access.grant.added": "May now give a role",
  "access.grant.ended": "May no longer give a role",
  "access.roleDef.created": "Role made",
  "access.roleDef.changed": "Role changed",
  "access.roleDef.retired": "Role retired",
  "access.roleDef.restored": "Role restored",
  "access.shadow.on": "Shadow mode on",
  "access.shadow.off": "Shadow mode off",
};
const labelOf = (event: string) => LABEL[event] || (event.startsWith("user_") ? `Account: ${event.slice(5).replace(/_/g, " ")}` : event);
const when = (v: string) => new Date(v).toLocaleString();
const toIso = (local: string) => (local ? new Date(local).toISOString() : undefined);

/**
 * A short line from the details: the role, permission, mode or what changed. Permissions are shown as recorded; one
 * merged into a job on Dec 14 says which job it is part of now.
 */
const detailText = (e: SecurityEvent, retired: Record<string, string>) => {
  const d = e.details || {};
  const parts: string[] = [];
  const key = (k: string) => (retired[k] ? `${k} (now part of ${retired[k]})` : k);
  if (typeof d.role === "string") parts.push(d.role);
  if (typeof d.permission === "string") parts.push(key(d.permission));
  if (typeof d.key === "string") parts.push(key(d.key));
  if (typeof d.name === "string" && e.targetType === "role") parts.push(d.name);
  if (typeof d.from === "string" && typeof d.to === "string") parts.push(`${d.from} → ${d.to}`);
  if (Array.isArray(d.added) && d.added.length) parts.push(`added ${(d.added as string[]).map(key).join(", ")}`);
  if (Array.isArray(d.removed) && d.removed.length) parts.push(`took out ${(d.removed as string[]).map(key).join(", ")}`);
  if (typeof d.enforced === "boolean") parts.push(d.enforced ? "in effect" : "draft");
  return parts.join(" · ");
};

const PAGE = 100;

const SecurityHistory = () => {
  const [people, setPeople] = useState<{ id: number; name: string }[]>([]);
  const [person, setPerson] = useState<{ id: number; name: string } | null>(null);
  const [kind, setKind] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rows, setRows] = useState<SecurityEvent[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [check, setCheck] = useState<ChainCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [retired, setRetired] = useState<Record<string, string>>({});

  const query = useCallback(
    (before?: number) => ({ userId: person?.id, event: kind || undefined, from: toIso(from), to: toIso(to), before, limit: PAGE }),
    [person, kind, from, to]
  );
  const load = useCallback(async () => {
    setRows(null);
    try {
      const page = await accessApi.history(query());
      setRows(page.rows);
      setNext(page.rows.length === PAGE ? page.next : null);
      setError("");
    } catch (e) {
      setError(errorText(e, "Couldn't load the security history."));
      setRows([]);
    }
  }, [query]);
  const more = async () => {
    if (next === null) return;
    try {
      const page = await accessApi.history(query(next));
      setRows((r) => [...(r || []), ...page.rows]);
      setNext(page.rows.length === PAGE ? page.next : null);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const runCheck = async () => {
    setChecking(true);
    try {
      setCheck(await accessApi.verifyHistory());
    } catch (e) {
      setError(errorText(e, "Couldn't check the history."));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    accessApi
      .catalog()
      .then((c) => setRetired(Object.fromEntries((c.retired || []).map((r) => [r.key, r.job]))))
      .catch(() => setRetired({}));
  }, []);
  useEffect(() => {
    runCheck();
    axios
      .get(`${getServerUrl()}/api/users`)
      .then((res) => {
        const list = Array.isArray(res.data) ? res.data : res.data.users || [];
        setPeople(list.map((u: { id: number; name?: string; username: string }) => ({ id: u.id, name: u.name || u.username })));
      })
      .catch(() => setPeople([]));
  }, []);

  return (
    <Container maxWidth="lg" sx={{ py: 3 }}>
      <Stack direction="row" justifyContent="space-between" alignItems="center">
        <Typography variant="h5" gutterBottom>
          Security history
        </Typography>
        <Button component={RouterLink} to="/access-review" size="small">
          Access review
        </Button>
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Every sign-in, two-step sign-in change, ended session, account change and access change, newest first. Each row is chained to the one before it, so a row changed or removed outside the app
        shows up in the check below.
      </Typography>

      {checking && !check && <CircularProgress size={20} />}
      {check && (
        <Alert
          severity={check.ok ? "success" : "error"}
          sx={{ mb: 2 }}
          data-testid="chain-check"
          action={
            <Button color="inherit" size="small" onClick={runCheck} disabled={checking}>
              Check again
            </Button>
          }
        >
          {check.ok
            ? `Chain check: all ${check.rows} rows are intact (checked ${when(check.checkedAt)}).`
            : `Chain check failed at row #${check.seq}: ${
                check.problem === "missing" ? "a row is missing" : check.problem === "changed" ? "a row was changed" : "the last row doesn't match the chain's head"
              }. Something changed the history outside the app. Checked ${when(check.checkedAt)}.`}
        </Alert>
      )}

      <Paper sx={{ p: 2, mb: 2 }}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
          <Autocomplete
            size="small"
            sx={{ minWidth: 240 }}
            options={people}
            getOptionLabel={(p) => p.name}
            isOptionEqualToValue={(a, b) => a.id === b.id}
            value={person}
            onChange={(_, v) => setPerson(v)}
            renderInput={(params) => <TextField {...params} label="Person (did it, or it was about them)" />}
          />
          <TextField select size="small" label="Kind" value={kind} onChange={(e) => setKind(e.target.value)} sx={{ minWidth: 220 }}>
            {KINDS.map((k) => (
              <MenuItem key={k.value} value={k.value}>
                {k.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField size="small" label="From" type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} InputLabelProps={{ shrink: true }} />
          <TextField size="small" label="To" type="datetime-local" value={to} onChange={(e) => setTo(e.target.value)} InputLabelProps={{ shrink: true }} />
        </Stack>
      </Paper>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      {!rows && <CircularProgress />}
      {rows && (
        <Paper sx={{ p: 2 }}>
          <Box sx={{ overflowX: "auto" }}>
            <Table size="small" data-testid="history-table">
              <TableHead>
                <TableRow>
                  <TableCell>When</TableCell>
                  <TableCell>What</TableCell>
                  <TableCell>Who</TableCell>
                  <TableCell>About</TableCell>
                  <TableCell>Details</TableCell>
                  <TableCell>Reason</TableCell>
                  <TableCell>From</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((e) => (
                  <TableRow key={e.seq}>
                    <TableCell sx={{ whiteSpace: "nowrap" }}>{when(e.at)}</TableCell>
                    <TableCell>{labelOf(e.event)}</TableCell>
                    <TableCell>{e.actorName || (e.actorUserId ? `#${e.actorUserId}` : "")}</TableCell>
                    <TableCell>{e.targetType === "user" ? e.targetName || `#${e.targetId}` : e.targetType === "role" ? `role #${e.targetId}` : e.targetId || ""}</TableCell>
                    <TableCell>{detailText(e, retired)}</TableCell>
                    <TableCell>{e.reason || ""}</TableCell>
                    <TableCell>{e.ip || ""}</TableCell>
                  </TableRow>
                ))}
                {rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7}>Nothing matches.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Box>
          {next !== null && (
            <Box sx={{ mt: 1 }}>
              <Button onClick={more}>Show older</Button>
            </Box>
          )}
        </Paper>
      )}
    </Container>
  );
};

export default SecurityHistory;
