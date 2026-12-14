import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Container,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  Switch,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Typography,
} from "@mui/material";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import KeyboardArrowUpIcon from "@mui/icons-material/KeyboardArrowUp";
import { Link as RouterLink } from "react-router-dom";
import {
  accessApi,
  AccessException,
  Assignment,
  Catalog,
  EnforceMode,
  EnforcementView,
  Grant,
  Overview,
  PersonDetail,
  RoleDef,
  Row,
  ScreenAccess,
  ScreenUse,
  SecurityEvent,
  ShadowReport,
} from "../services/accessApi";
import { errorText } from "../services/securityApi";
import { PersonChange, ReasonDialog, RoleChange } from "../components/AccessChange";

// /access-review: the owner's page for the new access system (permissions redesign, checkpoints 2 and 3). People get
// roles and exceptions here, the page compares them with what they can do today, and the owner approves every gain and
// lets go of every loss. Checkpoint 3 adds the switch: a person whose review is done can be switched over, and from
// then on their roles and exceptions decide (today's ticks are kept but don't count); Everyone switches all but the
// owner; Off switches everyone back. Every change shows what it gives or takes away before it is saved.

const when = (v: string | null | undefined) => (v ? new Date(v).toLocaleString() : "");
const day = (v: string | null | undefined) => (v ? new Date(v).toLocaleDateString() : "");

const STATUS: Record<Row["status"], { label: string; color: "default" | "success" | "warning" | "error" | "info" }> = {
  same: { label: "Same", color: "default" },
  gain: { label: "Gains", color: "warning" },
  loss: { label: "Loses", color: "error" },
  carriedOver: { label: "Kept (carried over)", color: "info" },
  none: { label: "No", color: "default" },
  later: { label: "Later checkpoint", color: "default" },
};
const TODAY: Record<Row["today"], string> = { yes: "Yes", some: "Some pages", no: "No", none: "No", later: "Not compared yet" };
const CONFLICT: Record<string, string> = {
  dependencyDenied: "is off because it needs something that is set to never allow:",
  dependencyMissing: "is off because it also needs:",
  unknownPermission: "is not a permission Inventoz knows (removed or misspelled), so it gives nothing",
  ownerControlled: "only counts when the owner gives it (Operating Expenses and similar)",
};
const EVENT: Record<string, string> = {
  "access.role.assigned": "Role given",
  "access.role.removed": "Role taken away",
  "access.exception.added": "Exception added",
  "access.exception.ended": "Exception ended",
  "access.decision": "Decided",
  "access.switch.on": "Switched over to the new rules",
  "access.switch.off": "Switched back to today's checks",
  "access.switch.mode": "Switch moved",
  "access.grant.added": "May now give a role",
  "access.grant.ended": "May no longer give a role",
  "access.roleDef.created": "Role made",
  "access.roleDef.changed": "Role changed",
  "access.roleDef.retired": "Role retired",
  "access.roleDef.restored": "Role restored",
};
const MODE: Record<EnforceMode, { label: string; text: string; color: "default" | "warning" | "success" }> = {
  off: { label: "Off", text: "Today's checks decide for everyone.", color: "default" },
  some: { label: "Some people", text: "The new rules decide for the people listed here; today's checks for everyone else.", color: "warning" },
  all: { label: "Everyone", text: "The new rules decide for every account except the owner, who holds everything either way.", color: "success" },
};
const OUTCOME: Record<string, string> = {
  oldDenyNewAllow: "Refused today, new rules would let in",
  oldAllowNewDeny: "Let in today, new rules would refuse",
  unmapped: "Route without a rule",
  error: "Check failed",
};

/** One permission row: today, draft, where the draft comes from, the decision, and the pages behind it. */
const SCREEN_STATUS: Record<ScreenAccess["status"], "success" | "warning" | "default"> = {
  opens: "success",
  partly: "warning",
  notInMenu: "default",
  admin: "default",
  noAccess: "default",
};

/** Names and screens per permission, from the catalog (a key it doesn't know is shown as it is). */
const catalogLookup = (catalog: Catalog | null) => {
  const byKey = new Map((catalog?.permissions || []).map((e) => [e.key, e]));
  const labelOf = (key: string) => (key === "owner" ? "being the owner" : byKey.get(key)?.label || key);
  const usesOf = (key: string) => byKey.get(key)?.screens;
  return { labelOf, usesOf };
};

/** "Products (menu), Packing (2 parts)": the screens a permission is used on. */
const usesText = (uses: ScreenUse[] | undefined) =>
  !uses || uses.length === 0
    ? "No screen yet (used in the background, by other tools, or field by field later)"
    : uses.map((u) => `${u.name}${u.menu ? " (puts it in the menu)" : ` (${u.parts} part${u.parts === 1 ? "" : "s"})`}`).join(", ");

/** Each screen for a role or person: in the menu or not, and the parts that stay closed (with what they need). */
const ScreensTable = ({ screens, labelOf, testId }: { screens: ScreenAccess[]; labelOf: (key: string) => string; testId: string }) => {
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const shown = showAll ? screens : screens.filter((s) => s.status === "opens" || s.status === "partly");
  const needsText = (needs: string[]) => needs.map((n) => n.split("|").map(labelOf).join(" or ")).join(" and ");
  return (
    <Box data-testid={testId}>
      <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 1 }}>
        <Typography variant="body2">
          Opens {screens.filter((s) => s.status === "opens" || s.status === "partly").length} of {screens.length} screens
          {screens.some((s) => s.status === "partly") ? `; ${screens.filter((s) => s.status === "partly").length} with some parts closed` : ""}.
        </Typography>
        <FormControlLabel control={<Switch size="small" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />} label="Show every screen" />
      </Stack>
      <Box sx={{ overflowX: "auto" }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Screen</TableCell>
              <TableCell>After switching</TableCell>
              <TableCell>Why</TableCell>
              <TableCell padding="checkbox" />
            </TableRow>
          </TableHead>
          <TableBody>
            {shown.map((s) => (
              <Fragment key={s.id}>
                <TableRow hover data-testid={`screen-${s.id}`}>
                  <TableCell>
                    <Typography variant="body2">{s.name}</Typography>
                    <Typography variant="caption" color="text.secondary">
                      {s.id}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Chip size="small" label={s.statusText} color={SCREEN_STATUS[s.status]} variant={s.status === "opens" || s.status === "partly" ? "filled" : "outlined"} />
                  </TableCell>
                  <TableCell>
                    <Typography variant="caption">
                      {s.status === "notInMenu" ? `Needs ${needsText(s.menuMissing)}` : ""}
                      {s.status === "partly" ? `${s.closed.length} of ${s.parts} parts closed` : ""}
                      {s.menuRule ? `${s.status === "notInMenu" || s.status === "partly" ? " · " : ""}${s.menuRule}` : ""}
                    </Typography>
                  </TableCell>
                  <TableCell padding="checkbox">
                    {s.closed.length > 0 && (
                      <IconButton size="small" onClick={() => setOpen(open === s.id ? null : s.id)} aria-label={`Show the closed parts of ${s.name}`}>
                        {open === s.id ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
                      </IconButton>
                    )}
                  </TableCell>
                </TableRow>
                {open === s.id && (
                  <TableRow>
                    <TableCell colSpan={4} sx={{ bgcolor: "action.hover" }}>
                      <Typography variant="caption" display="block" sx={{ mb: 1 }}>
                        Parts of this screen they can't use. Many screens already hide these buttons and panels from people without the
                        permission; a part marked &quot;when it opens&quot; may be loaded as soon as the screen or one of its panels opens.
                      </Typography>
                      <Table size="small">
                        <TableBody>
                          {s.closed.map((c) => (
                            <TableRow key={c.route}>
                              <TableCell sx={{ fontFamily: "monospace", fontSize: 12 }}>{c.route}</TableCell>
                              <TableCell>{c.onOpen ? "when it opens" : "a button"}</TableCell>
                              <TableCell>Needs {needsText(c.needs)}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </TableCell>
                  </TableRow>
                )}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Box>
  );
};

const PermissionRow = ({ row, selected, onSelect, uses }: { row: Row; selected: boolean; onSelect: (on: boolean) => void; uses?: ScreenUse[] }) => {
  const [open, setOpen] = useState(false);
  const s = STATUS[row.status];
  const sources = [
    ...row.sources.roles.map((r) => `Role: ${r}`),
    ...row.sources.allow.map((a) => `${a.carriedOver ? "Carried over" : "Also allow"}${a.expiresAt ? ` until ${day(a.expiresAt)}` : ""}`),
    ...row.sources.deny.map((d) => `Never allow${d.expiresAt ? ` until ${day(d.expiresAt)}` : ""}`),
  ];
  let decision = "";
  if (row.decidedByException) decision = "Decided by the exception";
  else if (row.decision && row.decision.outdated) decision = "Outdated: decide again";
  else if (row.decision && !row.decision.stale) decision = row.decision.decision === "approve" ? "Approved" : "Let go";
  else if (row.needsDecision) decision = row.status === "gain" ? "Needs approval" : "Needs a decision";
  return (
    <Fragment>
      <TableRow hover selected={selected} data-testid={`row-${row.key}`}>
        <TableCell padding="checkbox">
          {row.needsDecision && <Checkbox checked={selected} onChange={(e) => onSelect(e.target.checked)} inputProps={{ "aria-label": `Select ${row.label}` }} />}
        </TableCell>
        <TableCell>
          <Typography variant="body2">{row.label}</Typography>
          <Typography variant="caption" color="text.secondary">
            {row.key}
            {row.sensitive ? ` · sensitive: ${row.sensitive}` : ""}
          </Typography>
        </TableCell>
        <TableCell>
          {TODAY[row.today]}
          {row.today === "some" && (
            <Typography variant="caption" display="block" color="text.secondary">
              {row.todayRoutes.allowed} of {row.todayRoutes.total}
            </Typography>
          )}
        </TableCell>
        <TableCell>{row.status === "later" ? "" : row.proposed ? "Yes" : "No"}</TableCell>
        <TableCell>
          <Typography variant="caption">{sources.join(" · ")}</Typography>
        </TableCell>
        <TableCell>
          <Chip size="small" label={s.label} color={s.color} variant={row.status === "same" || row.status === "none" ? "outlined" : "filled"} />
        </TableCell>
        <TableCell>
          <Typography variant="caption" color={decision.startsWith("Outdated") || decision.startsWith("Needs") ? "warning.main" : "text.primary"}>
            {decision}
          </Typography>
        </TableCell>
        <TableCell padding="checkbox">
          <IconButton size="small" onClick={() => setOpen(!open)} aria-label="Show the pages">
            {open ? <KeyboardArrowUpIcon /> : <KeyboardArrowDownIcon />}
          </IconButton>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow>
          <TableCell colSpan={8} sx={{ bgcolor: "action.hover" }}>
            {row.conflicts.map((c) => (
              <Alert key={c.kind} severity="warning" sx={{ mb: 1 }}>
                {row.label} {CONFLICT[c.kind]} {c.needs.join(", ")}
              </Alert>
            ))}
            {row.requires.length > 0 && <Typography variant="caption" display="block">Needs: {row.requires.join(", ")}</Typography>}
            <Typography variant="caption" display="block" sx={{ mb: 1 }}>
              Used on: {usesText(uses)}
            </Typography>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Page or action (server route)</TableCell>
                  <TableCell>Today</TableCell>
                  <TableCell>Draft</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {row.routes.map((r) => (
                  <TableRow key={r.route}>
                    <TableCell sx={{ fontFamily: "monospace", fontSize: 12 }}>{r.route}</TableCell>
                    <TableCell>{r.today ? "Yes" : "No"}</TableCell>
                    <TableCell>{r.proposed ? "Yes" : "No"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableCell>
        </TableRow>
      )}
    </Fragment>
  );
};

const PersonView = ({ id, catalog, onBack, onSwitched }: { id: number; catalog: Catalog | null; onBack: () => void; onSwitched: () => void }) => {
  const [detail, setDetail] = useState<PersonDetail | null>(null);
  const [error, setError] = useState("");
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [roleId, setRoleId] = useState<number | "">("");
  const [assigning, setAssigning] = useState(false);
  const [removing, setRemoving] = useState<Assignment | null>(null);
  const [exception, setException] = useState<{ key: string; effect: "allow" | "deny"; carriedOver: boolean } | null>(null);
  const [ending, setEnding] = useState<AccessException | null>(null);
  const [addingException, setAddingException] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [switching, setSwitching] = useState<"on" | "off" | null>(null);
  const [grantRole, setGrantRole] = useState<number | "">("");
  const [granting, setGranting] = useState(false);
  const [endingGrant, setEndingGrant] = useState<Grant | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await accessApi.person(id));
      setSelected(new Set());
    } catch (e) {
      setError(errorText(e, "Couldn't load this person. Reload the page."));
    }
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => {
    if (!detail) return [];
    return onlyDifferences ? detail.rows.filter((r) => r.status === "gain" || r.status === "loss" || r.status === "carriedOver" || r.needsDecision || r.conflicts.length) : detail.rows;
  }, [detail, onlyDifferences]);
  const { labelOf, usesOf } = useMemo(() => catalogLookup(catalog), [catalog]);

  if (error) return <Alert severity="error">{error}</Alert>;
  if (!detail) return <CircularProgress />;
  const p = detail.person;
  const activeAssignments = detail.assignments.filter((a) => !a.removedAt);
  const activeExceptions = detail.exceptions.filter((e) => !e.revokedAt);
  const conflicts = detail.rows.filter((r) => r.conflicts.length);
  const pickable = detail.rows.filter((r) => r.needsDecision);
  const selectedRows = detail.rows.filter((r) => selected.has(r.key));
  const toggle = (key: string, on: boolean) => {
    const next = new Set(selected);
    if (on) next.add(key);
    else next.delete(key);
    setSelected(next);
  };

  return (
    <Stack spacing={2}>
      <Box>
        <Button onClick={onBack}>← Everyone</Button>
      </Box>
      <Paper sx={{ p: 2 }}>
        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
          <Typography variant="h6">{p.name || p.username}</Typography>
          <Chip size="small" label={`Today: ${p.oldRole}`} variant="outlined" />
          {!p.active && <Chip size="small" label="Turned off" />}
          {p.owner && <Chip size="small" color="secondary" label="Owner: holds everything" />}
          {p.complete ? <Chip size="small" color="success" label="Review done" /> : p.configured ? <Chip size="small" color="warning" label="Needs review" /> : <Chip size="small" label="Not set up" />}
          {!p.owner && p.switched && <Chip size="small" color="primary" label="Switched over: the new rules decide" data-testid="switched-chip" />}
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Today {p.counts.routesToday} server routes open · in the draft {p.counts.routesProposed} · {p.counts.gains} gains · {p.counts.losses} losses ·{" "}
          {p.counts.pending} waiting for a decision · {p.counts.outdated} outdated
        </Typography>
      </Paper>

      {!p.owner && (
        <Paper sx={{ p: 2 }} data-testid="person-switch">
          {p.switched ? (
            <Alert
              severity="success"
              action={
                detail.enforceMode === "all" ? undefined : (
                  <Button color="inherit" onClick={() => setSwitching("off")}>
                    Switch back
                  </Button>
                )
              }
            >
              The new rules decide for {p.name || p.username}: the roles and exceptions below are in effect. Today&apos;s ticks are kept for reference and don&apos;t count.
              {detail.enforceMode === "all" ? " The switch is on Everyone; to switch one person back, move it to Off first." : ""}
            </Alert>
          ) : p.readyToSwitch ? (
            <Alert
              severity="info"
              action={
                <Button color="inherit" onClick={() => setSwitching("on")} data-testid="switch-on">
                  Switch over
                </Button>
              }
            >
              Review done. Switch {p.name || p.username} over, and the roles and exceptions below decide what they can do from their next click.
            </Alert>
          ) : (
            <Alert severity="info">
              Today&apos;s checks decide for {p.name || p.username}. They can be switched over once the review is done:{" "}
              {!p.configured ? "no roles or exceptions yet" : `${p.counts.pending} to decide, ${p.counts.outdated} outdated, ${p.counts.conflicts} conflicts`}.
            </Alert>
          )}
        </Paper>
      )}

      {!p.owner && (
        <Paper sx={{ p: 2 }}>
          <Typography variant="subtitle1" gutterBottom>
            {p.switched ? "Roles (in effect)" : "Roles in the draft"}
          </Typography>
          {p.suggestion && !activeAssignments.length && (
            <Alert severity="info" sx={{ mb: 2 }} action={<Button onClick={() => setRoleId(p.suggestion!.roleId)}>Pick it</Button>}>
              Suggestion only: <b>{p.suggestion.name}</b> covers {p.suggestion.covers} of the {p.suggestion.of} routes open to them today and adds {p.suggestion.adds}. Nothing is given until you give it.
            </Alert>
          )}
          {activeAssignments.length === 0 && <Typography variant="body2">No role yet.</Typography>}
          {activeAssignments.map((a) => (
            <Stack key={a.id} direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
              <Chip label={a.roleName} />
              <Typography variant="caption">
                {a.startsAt ? `from ${when(a.startsAt)} ` : ""}
                {a.expiresAt ? `until ${when(a.expiresAt)} ` : ""}· {a.reason}
                {a.roleVersion !== a.currentRoleVersion ? ` · the role changed since it was given (v${a.roleVersion} → v${a.currentRoleVersion})` : ""}
              </Typography>
              <Button size="small" color="error" onClick={() => setRemoving(a)}>
                Take away
              </Button>
            </Stack>
          ))}
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1 }}>
            <TextField select size="small" label="Role" value={roleId} onChange={(e) => setRoleId(Number(e.target.value))} sx={{ minWidth: 240 }}>
              {detail.roles
                .filter((r) => r.assignable && !r.retired)
                .map((r) => (
                  <MenuItem key={r.id} value={r.id}>
                    {r.name}
                  </MenuItem>
                ))}
            </TextField>
            <Button variant="outlined" disabled={roleId === ""} onClick={() => setAssigning(true)}>
              Give role
            </Button>
          </Stack>
        </Paper>
      )}

      {!p.owner && (
        <Paper sx={{ p: 2 }}>
          <Typography variant="subtitle1" gutterBottom>
            Exceptions for this person
          </Typography>
          {activeExceptions.length === 0 && <Typography variant="body2">None.</Typography>}
          {activeExceptions.map((e) => (
            <Stack key={e.id} direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
              <Chip size="small" color={e.effect === "deny" ? "error" : "success"} label={e.effect === "deny" ? "Never allow" : e.carriedOver ? "Carried over" : "Also allow"} />
              <Typography variant="body2">{e.key}</Typography>
              <Typography variant="caption">
                {e.startsAt ? `from ${when(e.startsAt)} ` : ""}
                {e.expiresAt ? `until ${when(e.expiresAt)} ` : ""}· {e.reason}
              </Typography>
              <Button size="small" onClick={() => setEnding(e)}>
                End
              </Button>
            </Stack>
          ))}
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1 }} alignItems={{ sm: "center" }}>
            <Autocomplete
              size="small"
              sx={{ minWidth: 320 }}
              options={catalog ? catalog.permissions.map((c) => c.key) : []}
              getOptionLabel={(k) => {
                const c = catalog?.permissions.find((x) => x.key === k);
                return c ? `${c.label} (${k})` : k;
              }}
              value={exception?.key || null}
              onChange={(_, key) => setException(key ? { key, effect: exception?.effect || "allow", carriedOver: false } : null)}
              renderInput={(params) => <TextField {...params} label="Permission" />}
            />
            <TextField select size="small" label="Kind" value={exception?.effect || "allow"} onChange={(e) => exception && setException({ ...exception, effect: e.target.value as "allow" | "deny" })} sx={{ minWidth: 160 }}>
              <MenuItem value="allow">Also allow</MenuItem>
              <MenuItem value="deny">Never allow</MenuItem>
            </TextField>
            {exception?.effect === "allow" && (
              <FormControlLabel control={<Checkbox checked={exception.carriedOver} onChange={(e) => setException({ ...exception, carriedOver: e.target.checked })} />} label="Carried over from today" />
            )}
          </Stack>
          <Box sx={{ mt: 1 }}>
            <Button variant="outlined" disabled={!exception} onClick={() => setAddingException(true)}>
              Add exception
            </Button>
          </Box>
        </Paper>
      )}

      {!p.owner && (
        <Paper sx={{ p: 2 }} data-testid="grant-authority">
          <Typography variant="subtitle1" gutterBottom>
            Roles this person may give (grant authority)
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            They give these roles on the Users page, and only to people whose whole access is within this list. Roles that manage access or are only yours to give can&apos;t be in it.
          </Typography>
          {detail.grants.length === 0 && <Typography variant="body2">None.</Typography>}
          {detail.grants.map((g) => (
            <Stack key={g.id} direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
              <Chip label={g.roleName} />
              <Typography variant="caption">
                since {day(g.grantedAt)} · {g.reason}
              </Typography>
              <Button size="small" onClick={() => setEndingGrant(g)}>
                End
              </Button>
            </Stack>
          ))}
          <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1 }}>
            <TextField select size="small" label="Role" value={grantRole} onChange={(e) => setGrantRole(Number(e.target.value))} sx={{ minWidth: 240 }}>
              {detail.roles
                .filter((r) => r.assignable && !r.retired && !(r.tooPowerful || []).length && !detail.grants.some((g) => g.roleId === r.id))
                .map((r) => (
                  <MenuItem key={r.id} value={r.id}>
                    {r.name}
                  </MenuItem>
                ))}
            </TextField>
            <Button variant="outlined" disabled={grantRole === ""} onClick={() => setGranting(true)}>
              Let them give it
            </Button>
          </Stack>
        </Paper>
      )}

      {conflicts.length > 0 && (
        <Alert severity="warning">
          {conflicts.length} permission{conflicts.length === 1 ? "" : "s"} can't work as set up: {conflicts.map((r) => r.label).join(", ")}. Open a row to see why.
        </Alert>
      )}

      <Paper sx={{ p: 2 }}>
        <Stack direction={{ xs: "column", sm: "row" }} spacing={2} alignItems={{ sm: "center" }} justifyContent="space-between">
          <Typography variant="subtitle1">Today compared with the draft</Typography>
          <Stack direction="row" spacing={1} alignItems="center">
            <FormControlLabel control={<Switch checked={onlyDifferences} onChange={(e) => setOnlyDifferences(e.target.checked)} />} label="Only differences" />
            {pickable.length > 0 && (
              <Button size="small" onClick={() => setSelected(new Set(pickable.map((r) => r.key)))}>
                Select all {pickable.length}
              </Button>
            )}
            <Button variant="contained" size="small" disabled={!selectedRows.length} onClick={() => setDeciding(true)}>
              Decide {selectedRows.length || ""}
            </Button>
          </Stack>
        </Stack>
        <Box sx={{ overflowX: "auto" }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell padding="checkbox" />
                <TableCell>Permission</TableCell>
                <TableCell>Today</TableCell>
                <TableCell>Draft</TableCell>
                <TableCell>From</TableCell>
                <TableCell>Change</TableCell>
                <TableCell>Decision</TableCell>
                <TableCell padding="checkbox" />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((r) => (
                <PermissionRow key={r.key} row={r} selected={selected.has(r.key)} onSelect={(on) => toggle(r.key, on)} uses={usesOf(r.key)} />
              ))}
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8}>No differences.</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Box>
      </Paper>

      {detail.screens && detail.screens.length > 0 && (
        <Paper sx={{ p: 2 }}>
          <Typography variant="subtitle1" gutterBottom>
            Screens after switching
          </Typography>
          <Typography variant="caption" display="block" sx={{ mb: 1 }} color="text.secondary">
            What {p.name || p.username} would open with these roles and exceptions once switched over. Read from the app's code; the browser
            checks open each screen for real.
          </Typography>
          <ScreensTable screens={detail.screens} labelOf={labelOf} testId="person-screens" />
        </Paper>
      )}

      <Paper sx={{ p: 2 }}>
        <Typography variant="subtitle1" gutterBottom>
          History
        </Typography>
        {detail.history.length === 0 && <Typography variant="body2">Nothing yet.</Typography>}
        {detail.switchHistory.map((s) => (
          <Typography key={`switch-${s.id}`} variant="body2" sx={{ mb: 0.5 }}>
            {when(s.startedAt)} · Switched over · “{s.reason}”
            {s.endedAt ? ` · switched back ${when(s.endedAt)}${s.endReason ? ` · “${s.endReason}”` : ""}` : " · still switched over"}
          </Typography>
        ))}
        {detail.history.map((h) => (
          <Typography key={h.seq} variant="body2" sx={{ mb: 0.5 }}>
            {when(h.at)} · {EVENT[h.event] || h.event}
            {h.details && typeof h.details.role === "string" ? `: ${h.details.role}` : ""}
            {h.details && typeof h.details.permission === "string" ? `: ${h.details.permission}` : ""}
            {h.reason ? ` · “${h.reason}”` : ""}
          </Typography>
        ))}
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
          Permission list {detail.versions.catalog} · route rules {detail.versions.policy} · draft change #{detail.versions.config}
        </Typography>
      </Paper>

      <ReasonDialog
        open={assigning}
        title={`Give ${detail.roles.find((r) => r.id === roleId)?.name || "role"}`}
        text="Leave the dates empty for a lasting role. A role with an end date stops on its own."
        withDates
        confirm="Give role"
        preview={async () => <PersonChange preview={await accessApi.previewPerson(id, { addRole: { roleId: Number(roleId) } })} />}
        onClose={() => setAssigning(false)}
        onSubmit={async (reason, startsAt, expiresAt) => {
          await accessApi.assignRole(id, { roleId: Number(roleId), reason, startsAt, expiresAt });
          setRoleId("");
          await load();
        }}
      />
      <ReasonDialog
        open={Boolean(removing)}
        title={`Take away ${removing?.roleName || ""}`}
        confirm="Take away"
        preview={async () => <PersonChange preview={await accessApi.previewPerson(id, { removeAssignment: removing ? removing.id : 0 })} />}
        onClose={() => setRemoving(null)}
        onSubmit={async (reason) => {
          if (removing) await accessApi.removeRole(id, removing.id, reason);
          await load();
        }}
      />
      <ReasonDialog
        open={addingException && Boolean(exception)}
        title={exception?.effect === "deny" ? `Never allow ${exception?.key}` : `Also allow ${exception?.key || ""}`}
        text={exception?.effect === "deny" ? "Never allow wins over every role and every also allow." : "Counts as your approval of this permission."}
        withDates
        confirm="Add exception"
        preview={async () => <PersonChange preview={await accessApi.previewPerson(id, { addException: { key: exception ? exception.key : "", effect: exception ? exception.effect : "allow" } })} />}
        onClose={() => setAddingException(false)}
        onSubmit={async (reason, startsAt, expiresAt) => {
          if (exception) await accessApi.addException(id, { key: exception.key, effect: exception.effect, carriedOver: exception.carriedOver, reason, startsAt, expiresAt });
          setException(null);
          await load();
        }}
      />
      <ReasonDialog
        open={Boolean(ending)}
        title={`End this exception (${ending?.key || ""})`}
        confirm="End it"
        preview={async () => <PersonChange preview={await accessApi.previewPerson(id, { endException: ending ? ending.id : 0 })} />}
        onClose={() => setEnding(null)}
        onSubmit={async (reason) => {
          if (ending) await accessApi.endException(id, ending.id, reason);
          await load();
        }}
      />
      <ReasonDialog
        open={deciding}
        title="Decide"
        text={`Approve ${selectedRows.filter((r) => r.status === "gain").length} gain(s) and let go of ${selectedRows.filter((r) => r.status === "loss").length} loss(es). If what a decision is based on changes later, it turns outdated and asks again.`}
        confirm="Save decisions"
        onClose={() => setDeciding(false)}
        onSubmit={async (reason) => {
          await accessApi.decide(
            id,
            selectedRows.map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" })),
            reason
          );
          await load();
        }}
      />
      <ReasonDialog
        open={switching !== null}
        title={switching === "on" ? `Switch ${p.name || p.username} over to the new rules` : `Switch ${p.name || p.username} back to today's checks`}
        text={
          switching === "on"
            ? "From their next click, their roles and exceptions decide what they can do, and today's ticks stop counting. Their menu changes when their screen next loads their access. You can switch them back at any time."
            : "From their next click, today's ticks decide again. Their roles and exceptions stay as they are."
        }
        confirm={switching === "on" ? "Switch over" : "Switch back"}
        onClose={() => setSwitching(null)}
        onSubmit={async (reason) => {
          if (switching === "on") await accessApi.switchOn(id, reason);
          else await accessApi.switchOff(id, reason);
          await load();
          onSwitched();
        }}
      />
      <ReasonDialog
        open={granting}
        title={`Let ${p.name || p.username} give ${detail.roles.find((r) => r.id === grantRole)?.name || "this role"}`}
        text="They can give it, and take it back, on the Users page. Nothing changes for them otherwise."
        confirm="Let them give it"
        onClose={() => setGranting(false)}
        onSubmit={async (reason) => {
          await accessApi.addGrant(id, Number(grantRole), reason);
          setGrantRole("");
          await load();
        }}
      />
      <ReasonDialog
        open={Boolean(endingGrant)}
        title={`Stop ${p.name || p.username} giving ${endingGrant?.roleName || ""}`}
        text="People they already gave it to keep it."
        confirm="End it"
        onClose={() => setEndingGrant(null)}
        onSubmit={async (reason) => {
          if (endingGrant) await accessApi.endGrant(id, endingGrant.id, reason);
          await load();
        }}
      />
    </Stack>
  );
};

const PeopleTab = ({ overview, onOpen }: { overview: Overview; onOpen: (id: number) => void }) => (
  <Paper sx={{ p: 2 }}>
    <Typography variant="body2" sx={{ mb: 2 }}>
      {overview.totals.active} active people · {overview.totals.configured} set up · {overview.totals.complete} reviewed · {overview.totals.pending} decisions waiting ·{" "}
      {overview.totals.outdated} outdated
    </Typography>
    <Box sx={{ overflowX: "auto" }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Person</TableCell>
            <TableCell>Today</TableCell>
            <TableCell>Draft roles</TableCell>
            <TableCell>Gains / losses</TableCell>
            <TableCell>Waiting</TableCell>
            <TableCell>Review</TableCell>
            <TableCell>New rules</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {overview.people.map((p) => (
            <TableRow key={p.id} hover sx={{ cursor: "pointer", opacity: p.active ? 1 : 0.6 }} onClick={() => onOpen(p.id)} data-testid={`person-${p.id}`}>
              <TableCell>
                {p.name || p.username}
                {!p.active && " (turned off)"}
              </TableCell>
              <TableCell>{p.owner ? "Owner" : p.oldRole}</TableCell>
              <TableCell>
                {p.roles.map((r) => r.name).join(", ")}
                {!p.roles.length && p.suggestion && (
                  <Typography variant="caption" color="text.secondary">
                    Suggested: {p.suggestion.name}
                  </Typography>
                )}
              </TableCell>
              <TableCell>
                {p.counts.gains} / {p.counts.losses}
              </TableCell>
              <TableCell>
                {p.counts.pending}
                {p.counts.outdated ? ` (+${p.counts.outdated} outdated)` : ""}
              </TableCell>
              <TableCell>
                {p.complete ? <Chip size="small" color="success" label="Done" /> : p.configured ? <Chip size="small" color="warning" label="Needs review" /> : <Chip size="small" label="Not set up" />}
                {p.counts.conflicts > 0 && <Chip size="small" color="warning" variant="outlined" label={`${p.counts.conflicts} conflict(s)`} sx={{ ml: 1 }} />}
              </TableCell>
              <TableCell>
                {p.owner ? "" : p.switched ? <Chip size="small" color="primary" label="Switched over" /> : p.readyToSwitch ? <Chip size="small" variant="outlined" label="Ready" /> : ""}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Box>
  </Paper>
);

const RolesTab = ({ catalog }: { catalog: Catalog | null }) => {
  const [roles, setRoles] = useState<RoleDef[] | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<RoleDef | null>(null);
  const [keys, setKeys] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [copyFrom, setCopyFrom] = useState<number | "">("");
  const [retiring, setRetiring] = useState<RoleDef | null>(null);
  const [restoring, setRestoring] = useState<RoleDef | null>(null);
  const [renaming, setRenaming] = useState<RoleDef | null>(null);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [historyOf, setHistoryOf] = useState<RoleDef | null>(null);
  const [history, setHistory] = useState<SecurityEvent[] | null>(null);
  const [screensOf, setScreensOf] = useState<RoleDef | null>(null);
  const { labelOf } = useMemo(() => catalogLookup(catalog), [catalog]);

  const load = useCallback(async () => {
    try {
      setRoles((await accessApi.roles()).roles);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (error) return <Alert severity="error">{error}</Alert>;
  if (!roles) return <CircularProgress />;

  const startEdit = (r: RoleDef) => {
    setEditing(r);
    setKeys(new Set(r.permissions.map((p) => p.key)));
  };
  const before = new Set(editing ? editing.permissions.map((p) => p.key) : []);
  const add = [...keys].filter((k) => !before.has(k));
  const remove = [...before].filter((k) => !keys.has(k));

  return (
    <Stack spacing={2}>
      <Paper sx={{ p: 2 }}>
        <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
          <TextField size="small" label="New role name" value={name} onChange={(e) => setName(e.target.value)} />
          <TextField select size="small" label="Copy from (optional)" value={copyFrom} onChange={(e) => setCopyFrom(e.target.value === "" ? "" : Number(e.target.value))} sx={{ minWidth: 220 }}>
            <MenuItem value="">Start empty</MenuItem>
            {roles
              .filter((r) => !r.isSystem && !r.retiredAt)
              .map((r) => (
                <MenuItem key={r.id} value={r.id}>
                  {r.name}
                </MenuItem>
              ))}
          </TextField>
          <Button variant="outlined" disabled={name.trim().length < 2} onClick={() => setCreating(true)}>
            Make role
          </Button>
        </Stack>
      </Paper>
      <Paper sx={{ p: 2 }}>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Role</TableCell>
              <TableCell>Permissions</TableCell>
              <TableCell>People</TableCell>
              <TableCell>Version</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {roles.map((r) => (
              <TableRow key={r.id} sx={{ opacity: r.retiredAt ? 0.6 : 1 }} data-testid={`role-${r.id}`}>
                <TableCell>
                  {r.name}
                  {r.retiredAt && <Chip size="small" label={`Retired ${day(r.retiredAt)}`} sx={{ ml: 1 }} />}
                  {(r.tooPowerful || []).length > 0 && (
                    <Typography variant="caption" display="block" color="text.secondary">
                      Manages access or holds something only you give: can&apos;t be in anyone&apos;s grant authority.
                    </Typography>
                  )}
                  {r.description && (
                    <Typography variant="caption" display="block" color="text.secondary">
                      {r.description}
                    </Typography>
                  )}
                  {r.unknown.length > 0 && <Alert severity="warning">Names permissions that no longer exist: {r.unknown.join(", ")}</Alert>}
                </TableCell>
                <TableCell>
                  {r.isSystem ? "Everything (built in)" : r.permissions.length}
                  {!r.isSystem && r.screens && (
                    <Typography variant="caption" display="block" color="text.secondary">
                      Opens {r.screens.filter((s) => s.status === "opens" || s.status === "partly").length} screens
                    </Typography>
                  )}
                </TableCell>
                <TableCell>{r.people}</TableCell>
                <TableCell>{r.version}</TableCell>
                <TableCell sx={{ whiteSpace: "nowrap" }}>
                  {!r.isSystem && !r.retiredAt && (
                    <Button size="small" onClick={() => startEdit(r)}>
                      Change
                    </Button>
                  )}
                  {!r.isSystem && !r.retiredAt && (
                    <Button
                      size="small"
                      onClick={() => {
                        setRenaming(r);
                        setNewName(r.name);
                        setNewDescription(r.description || "");
                      }}
                    >
                      Rename
                    </Button>
                  )}
                  {!r.isSystem && !r.retiredAt && (
                    <Button size="small" color="error" disabled={r.people > 0} title={r.people > 0 ? "Take it back from everyone first" : ""} onClick={() => setRetiring(r)}>
                      Retire
                    </Button>
                  )}
                  {r.retiredAt && (
                    <Button size="small" onClick={() => setRestoring(r)}>
                      Restore
                    </Button>
                  )}
                  {!r.isSystem && r.screens && (
                    <Button size="small" onClick={() => setScreensOf(r)}>
                      Screens
                    </Button>
                  )}
                  <Button
                    size="small"
                    onClick={async () => {
                      setHistoryOf(r);
                      setHistory(null);
                      try {
                        setHistory((await accessApi.roleHistory(r.id)).rows);
                      } catch (e) {
                        setError(errorText(e));
                      }
                    }}
                  >
                    History
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Paper>

      <Dialog open={Boolean(screensOf)} onClose={() => setScreensOf(null)} fullWidth maxWidth="md">
        <DialogTitle>Screens {screensOf?.name} opens</DialogTitle>
        <DialogContent>
          <Typography variant="caption" display="block" sx={{ mb: 1 }} color="text.secondary">
            This role on its own, for a person switched over. Another role or an exception can add to it; an Administrator also gets the admins-only
            screens from their role on the Users page.
          </Typography>
          {screensOf?.screens && <ScreensTable screens={screensOf.screens} labelOf={labelOf} testId="role-screens" />}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setScreensOf(null)}>Close</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={Boolean(editing)} onClose={() => setEditing(null)} fullWidth maxWidth="md">
        <DialogTitle>Change {editing?.name}</DialogTitle>
        <DialogContent>
          {catalog &&
            Object.entries(catalog.modules).map(([module, label]) => {
              const entries = catalog.permissions.filter((c) => c.module === module);
              if (!entries.length) return null;
              return (
                <Box key={module} sx={{ mb: 2 }}>
                  <Typography variant="subtitle2">{label}</Typography>
                  {entries.map((c) => (
                    <FormControlLabel
                      key={c.key}
                      sx={{ display: "block", ml: 1 }}
                      control={
                        <Checkbox
                          size="small"
                          checked={keys.has(c.key)}
                          onChange={(e) => {
                            const next = new Set(keys);
                            if (e.target.checked) next.add(c.key);
                            else next.delete(c.key);
                            setKeys(next);
                          }}
                        />
                      }
                      label={
                        <span>
                          {c.label}{" "}
                          <Typography component="span" variant="caption" color="text.secondary">
                            {c.key}
                            {c.ownerControlled ? " · only counts when the owner gives it" : ""}
                            {c.requires.length ? ` · needs ${c.requires.map(labelOf).join(", ")}` : ""}
                          </Typography>
                          <Typography component="span" variant="caption" display="block" color="text.secondary">
                            Used on: {usesText(c.screens)}
                          </Typography>
                        </span>
                      }
                    />
                  ))}
                </Box>
              );
            })}
        </DialogContent>
        <DialogActions>
          <Typography variant="caption" sx={{ mr: "auto", ml: 2 }}>
            {add.length} to add · {remove.length} to take out. Approvals based on this role turn outdated. For people switched over, it counts from their next click.
          </Typography>
          <Button onClick={() => setEditing(null)}>Cancel</Button>
          <Button variant="contained" disabled={!add.length && !remove.length} onClick={() => setSaving(true)}>
            Save
          </Button>
        </DialogActions>
      </Dialog>
      <ReasonDialog
        open={saving}
        title={`Save ${editing?.name || ""}`}
        preview={async () => (editing ? <RoleChange preview={await accessApi.previewRole(editing.id, { add, remove })} /> : null)}
        onClose={() => setSaving(false)}
        onSubmit={async (reason) => {
          if (editing) await accessApi.updateRole(editing.id, { version: editing.version, add, remove, reason });
          setEditing(null);
          await load();
        }}
      />
      <ReasonDialog
        open={creating}
        title={`Make the role ${name}`}
        confirm="Make role"
        onClose={() => setCreating(false)}
        onSubmit={async (reason) => {
          await accessApi.createRole({ name: name.trim(), copyFromRoleId: copyFrom === "" ? null : copyFrom, reason });
          setName("");
          setCopyFrom("");
          await load();
        }}
      />
      <Dialog open={Boolean(renaming)} onClose={() => setRenaming(null)} fullWidth maxWidth="sm">
        <DialogTitle>Rename or describe {renaming?.name}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Name" value={newName} onChange={(e) => setNewName(e.target.value)} fullWidth inputProps={{ maxLength: 64 }} />
            <TextField label="What it is for" value={newDescription} onChange={(e) => setNewDescription(e.target.value)} fullWidth multiline minRows={2} inputProps={{ maxLength: 255 }} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRenaming(null)}>Cancel</Button>
          <Button variant="contained" disabled={newName.trim().length < 2} onClick={() => setSavingName(true)}>
            Save
          </Button>
        </DialogActions>
      </Dialog>
      <ReasonDialog
        open={savingName}
        title={`Save the name of ${renaming?.name || ""}`}
        text="A new name or description changes nobody's access."
        onClose={() => setSavingName(false)}
        onSubmit={async (reason) => {
          if (renaming) await accessApi.updateRole(renaming.id, { version: renaming.version, name: newName.trim(), description: newDescription.trim(), reason });
          setRenaming(null);
          await load();
        }}
      />
      <ReasonDialog
        open={Boolean(retiring)}
        title={`Retire ${retiring?.name || ""}`}
        text="Nobody has it now. A retired role can't be given, and anyone's grant authority for it ends. You can restore it later."
        confirm="Retire"
        onClose={() => setRetiring(null)}
        onSubmit={async (reason) => {
          if (retiring) await accessApi.retireRole(retiring.id, reason);
          await load();
        }}
      />
      <ReasonDialog
        open={Boolean(restoring)}
        title={`Restore ${restoring?.name || ""}`}
        text="It can be given again. Grant authority that ended when it was retired stays ended."
        confirm="Restore"
        onClose={() => setRestoring(null)}
        onSubmit={async (reason) => {
          if (restoring) await accessApi.restoreRole(restoring.id, reason);
          await load();
        }}
      />
      <Dialog open={Boolean(historyOf)} onClose={() => setHistoryOf(null)} fullWidth maxWidth="md">
        <DialogTitle>History of {historyOf?.name}</DialogTitle>
        <DialogContent>
          {!history && <CircularProgress />}
          {history && history.length === 0 && <Typography variant="body2">Nothing recorded yet.</Typography>}
          {history?.map((h) => (
            <Typography key={h.seq} variant="body2" sx={{ mb: 0.5 }}>
              {when(h.at)} · {EVENT[h.event] || h.event}
              {h.actorName ? ` by ${h.actorName}` : ""}
              {h.details && Array.isArray(h.details.added) && h.details.added.length ? ` · added ${(h.details.added as string[]).join(", ")}` : ""}
              {h.details && Array.isArray(h.details.removed) && h.details.removed.length ? ` · took out ${(h.details.removed as string[]).join(", ")}` : ""}
              {h.details && typeof h.details.renamedFrom === "string" ? ` · was called ${h.details.renamedFrom}` : ""}
              {h.reason ? ` · “${h.reason}”` : ""}
            </Typography>
          ))}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setHistoryOf(null)}>Close</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};

const SHADOW_STATUS: Record<ShadowReport["status"], { label: string; severity: "success" | "info" | "warning" | "error" }> = {
  off: { label: "Off. Nothing is being compared.", severity: "info" },
  starting: { label: "On, starting: waiting for the server processes' first report (within a minute).", severity: "info" },
  healthy: { label: "On and healthy on every server process.", severity: "success" },
  problems: { label: "On, with problems to look at (failures, dropped counts or routes without a rule). A period with problems isn't a clean period.", severity: "warning" },
  notReporting: { label: "On, but no server process has reported for over 3 minutes. Counts are not coming in.", severity: "error" },
  tablesMissing: { label: "The tables aren't there. Run the migrations.", severity: "error" },
};

const ShadowTab = () => {
  const [report, setReport] = useState<ShadowReport | null>(null);
  const [days, setDays] = useState(7);
  const [error, setError] = useState("");
  const [turningOn, setTurningOn] = useState(false);
  const [showUnused, setShowUnused] = useState(false);
  const load = useCallback(async () => {
    try {
      setReport(await accessApi.shadow(days));
    } catch (e) {
      setError(errorText(e));
    }
  }, [days]);
  useEffect(() => {
    load();
  }, [load]);
  if (error) return <Alert severity="error">{error}</Alert>;
  if (!report) return <CircularProgress />;
  const t = report.totals || {};
  const s = SHADOW_STATUS[report.status];
  const on = report.shadowMode === "on";
  return (
    <Stack spacing={2}>
      <Alert severity={s.severity} data-testid="shadow-status">
        {s.label}
        {report.forcedOff && " It is held off on the server (ACCESS_SHADOW=off)."}
      </Alert>
      <Paper sx={{ p: 2 }}>
        <Stack direction={{ xs: "column", sm: "row" }} spacing={2} alignItems={{ sm: "center" }}>
          <FormControlLabel
            control={
              <Switch
                checked={on}
                onChange={async (e) => {
                  if (e.target.checked) setTurningOn(true);
                  else {
                    try {
                      await accessApi.setShadow(false, "");
                      await load();
                    } catch (err) {
                      setError(errorText(err));
                    }
                  }
                }}
              />
            }
            label={on ? "Shadow mode on" : "Shadow mode off"}
          />
          <TextField select size="small" label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[1, 7, 14, 30].map((d) => (
              <MenuItem key={d} value={d}>
                Last {d} day{d === 1 ? "" : "s"}
              </MenuItem>
            ))}
          </TextField>
          <Button onClick={load}>Refresh</Button>
        </Stack>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
          Shadow mode only watches: after each request is answered, it works out what the new rules would have said and counts it. It never changes an answer. Turning it off takes effect at once on this
          server process and within 10 seconds on the others. {report.onSince ? `On since ${when(report.onSince)}.` : ""} Kept for {report.retentionDays || 30} days.
        </Typography>
      </Paper>

      {report.ready && (
        <Paper sx={{ p: 2 }}>
          <Stack direction="row" spacing={3} flexWrap="wrap" useFlexGap>
            {[
              ["Requests compared", t.evaluated],
              ["Same answer", report.matched],
              ["Refused today, new would let in", t.oldDenyNewAllow],
              ["Let in today, new would refuse", t.oldAllowNewDeny],
              ["Of those, refused inside the action", t.refusedInAction],
              ["Checks that failed", t.errors],
              ["Routes without a rule", t.unmapped],
              ["Counts not saved", (t.flushFailures || 0) + (t.dropped || 0)],
            ].map(([label, value]) => (
              <Box key={String(label)}>
                <Typography variant="h6">{Number(value || 0).toLocaleString()}</Typography>
                <Typography variant="caption">{label}</Typography>
              </Box>
            ))}
          </Stack>
          {report.overhead && (
            <Typography variant="body2" sx={{ mt: 2 }}>
              Time it costs: {report.overhead.averageBeforeAnswerMicros} µs before the answer and {report.overhead.averageAfterAnswerMicros} µs after it, per request on average (slowest{" "}
              {report.overhead.maxAfterAnswerMicros} µs, after the answer). 1,000 µs = 1 millisecond.
            </Typography>
          )}
          {report.coverage && (
            <Typography variant="body2">
              Coverage: {report.coverage.exercised} of {report.coverage.routes} routes used in this period.{" "}
              <Button size="small" onClick={() => setShowUnused(!showUnused)}>
                {showUnused ? "Hide" : "Show"} the {report.coverage.unexercised.length} never used
              </Button>
            </Typography>
          )}
          {report.live && (report.live.unmapped.length > 0 || report.live.stale.length > 0) && (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {report.live.unmapped.length > 0 && <div>Routes in the running server without a rule: {report.live.unmapped.join(", ")}</div>}
              {report.live.stale.length > 0 && <div>Rules for routes the running server doesn't have: {report.live.stale.join(", ")}</div>}
            </Alert>
          )}
          {report.processes && report.processes.length > 0 && (
            <Typography variant="caption" display="block" sx={{ mt: 1 }}>
              Server processes:{" "}
              {report.processes.map((p) => `${p.process} (last report ${when(p.lastSeenAt)}${p.reporting ? "" : ", NOT REPORTING"}${p.errors ? `, ${p.errors} failures` : ""})`).join("; ")}
            </Typography>
          )}
          <Typography variant="caption" color="text.secondary" display="block">
            Permission list {report.versions.catalog} · route rules {report.versions.policy} · draft change #{report.versions.config}
          </Typography>
        </Paper>
      )}

      {showUnused && report.coverage && (
        <Paper sx={{ p: 2 }}>
          <Typography variant="subtitle2" gutterBottom>
            Never used in this period. A quiet week proves nothing about these: the marked ones get tested on their own before checkpoint 3.
          </Typography>
          <Table size="small">
            <TableBody>
              {report.coverage.unexercised.map((u) => (
                <TableRow key={u.route}>
                  <TableCell sx={{ fontFamily: "monospace", fontSize: 12 }}>{u.route}</TableCell>
                  <TableCell>{u.permissions.join(", ") || u.kind}</TableCell>
                  <TableCell>
                    {u.why.map((w) => (
                      <Chip key={w} size="small" label={w} sx={{ mr: 0.5 }} color={w.startsWith("sensitive") || w === "owner-controlled" ? "warning" : "default"} variant="outlined" />
                    ))}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Paper>
      )}

      {report.discrepancies && (
        <Paper sx={{ p: 2 }}>
          <Typography variant="subtitle1" gutterBottom>
            Differences ({report.discrepancies.length})
          </Typography>
          <Box sx={{ overflowX: "auto" }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>What</TableCell>
                  <TableCell>Person</TableCell>
                  <TableCell>Route</TableCell>
                  <TableCell>Detail</TableCell>
                  <TableCell>Times</TableCell>
                  <TableCell>First / last</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {report.discrepancies.map((d) => (
                  <TableRow key={`${d.outcome}|${d.person ? d.person.id : 0}|${d.route}|${d.detail || ""}`}>
                    <TableCell>
                      {OUTCOME[d.outcome]}
                      {!d.configured && d.outcome !== "unmapped" && (
                        <Typography variant="caption" display="block" color="text.secondary">
                          not set up in the draft yet
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>{d.person ? d.person.name : "Not signed in"}</TableCell>
                    <TableCell sx={{ fontFamily: "monospace", fontSize: 12 }}>{d.route}</TableCell>
                    <TableCell>
                      <Typography variant="caption">{d.detail}</Typography>
                    </TableCell>
                    <TableCell>{d.count}</TableCell>
                    <TableCell>
                      <Typography variant="caption">
                        {when(d.firstAt)}
                        <br />
                        {when(d.lastAt)}
                      </Typography>
                    </TableCell>
                  </TableRow>
                ))}
                {report.discrepancies.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6}>No differences in this period.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Box>
        </Paper>
      )}

      <ReasonDialog
        open={turningOn}
        title="Turn shadow mode on"
        text="It only watches and counts; nobody's access changes. You can turn it off here at any time."
        confirm="Turn on"
        onClose={() => setTurningOn(false)}
        onSubmit={async (reason) => {
          await accessApi.setShadow(true, reason);
          await load();
        }}
      />
    </Stack>
  );
};

/** The switch (checkpoint 3): who the new rules decide for, the last day's checks, and Everyone / Off. */
const SwitchPanel = ({ refresh, onChange }: { refresh: number; onChange: () => void }) => {
  const [view, setView] = useState<EnforcementView | null>(null);
  const [error, setError] = useState("");
  const [moving, setMoving] = useState<EnforceMode | null>(null);
  const [back, setBack] = useState<EnforcementView["people"][number] | null>(null);
  const load = useCallback(async () => {
    try {
      setView(await accessApi.enforcement());
      setError("");
    } catch (e) {
      setError(errorText(e, "Couldn't load the switch."));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load, refresh]);
  if (error) return <Alert severity="error">{error}</Alert>;
  if (!view) return null;
  if (!view.ready) {
    return (
      <Alert severity="info" sx={{ mb: 2 }}>
        The switch needs the checkpoint 3 database change. Until it runs, today&apos;s checks decide for everyone.
      </Alert>
    );
  }
  const mode = MODE[view.mode];
  const h = view.health;
  return (
    <Paper sx={{ p: 2, mb: 2 }} data-testid="switch-panel">
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1} alignItems={{ sm: "center" }} justifyContent="space-between">
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography variant="subtitle1">The switch</Typography>
          <Chip size="small" color={mode.color} label={mode.label} data-testid="switch-mode" />
        </Stack>
        <Stack direction="row" spacing={1}>
          {view.mode !== "all" && (
            <Button size="small" variant="outlined" onClick={() => setMoving("all")}>
              Switch everyone
            </Button>
          )}
          {view.mode !== "off" && (
            <Button size="small" variant="outlined" color="error" onClick={() => setMoving("off")}>
              Switch everyone back
            </Button>
          )}
        </Stack>
      </Stack>
      <Typography variant="body2" sx={{ mt: 1 }}>
        {mode.text} {view.mode === "off" ? "Open a person whose review is done to switch them over." : ""}
      </Typography>
      {view.forcedOff && (
        <Alert severity="warning" sx={{ mt: 1 }}>
          ACCESS_ENFORCE=off is set on the server, so today&apos;s checks decide for everyone whatever this page shows. Take it out and restart the backend to use the switch.
        </Alert>
      )}
      {view.mode === "some" && view.people.length > 0 && (
        <Box sx={{ mt: 1 }}>
          {view.people.map((p) => (
            <Stack key={p.id} direction="row" spacing={1} alignItems="center" flexWrap="wrap">
              <Typography variant="body2">
                <b>{p.name || p.username}</b> since {when(p.startedAt)}
                {p.startedByName ? ` by ${p.startedByName}` : ""} · “{p.reason}”
              </Typography>
              <Button size="small" onClick={() => setBack(p)}>
                Switch back
              </Button>
            </Stack>
          ))}
        </Box>
      )}
      {h && view.mode !== "off" && (
        <Typography variant="caption" color={h.failures ? "error" : "text.secondary"} display="block" sx={{ mt: 1 }}>
          Last 24 hours: {h.allowed} requests let in and {h.refused} refused by the new rules
          {h.failures ? ` · ${h.failures} checks couldn't be made (answered "try again")` : " · no failed checks"}
          {h.lastSeenAt ? ` · last report ${when(h.lastSeenAt)}` : ""}.
        </Typography>
      )}
      {h && h.errors.length > 0 && (
        <Alert severity="warning" sx={{ mt: 1 }}>
          Recent check failures: {h.errors.map((e) => `${when(e.lastSeenAt)} ${e.lastError}`).join(" · ")}
        </Alert>
      )}
      <ReasonDialog
        open={moving !== null}
        title={moving === "all" ? "Switch everyone over" : "Switch everyone back to today's checks"}
        text={
          moving === "all"
            ? "From their next click the new rules decide for every account except you. Only possible when everyone's review is done; the page tells you who isn't ready."
            : "From their next click today's ticks decide for everyone again, and each person's switch ends. Roles, exceptions and decisions stay."
        }
        confirm={moving === "all" ? "Switch everyone" : "Switch everyone back"}
        onClose={() => setMoving(null)}
        onSubmit={async (reason) => {
          if (moving) await accessApi.setMode(moving, reason);
          await load();
          onChange();
        }}
      />
      <ReasonDialog
        open={Boolean(back)}
        title={`Switch ${back?.name || back?.username || ""} back to today's checks`}
        text="From their next click today's ticks decide for them again. Their roles and exceptions stay."
        confirm="Switch back"
        onClose={() => setBack(null)}
        onSubmit={async (reason) => {
          if (back) await accessApi.switchOff(back.userId, reason);
          await load();
          onChange();
        }}
      />
    </Paper>
  );
};

/** /access-review (owner only). */
const AccessReview = () => {
  const [tab, setTab] = useState(0);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [personId, setPersonId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);

  const load = useCallback(async () => {
    try {
      const [o, c] = await Promise.all([accessApi.overview(), accessApi.catalog()]);
      setOverview(o);
      setCatalog(c);
      setError("");
    } catch (e) {
      setError(errorText(e, "Couldn't load the access review."));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <Container maxWidth="lg" sx={{ py: 3 }}>
      <Stack direction="row" justifyContent="space-between" alignItems="center">
        <Typography variant="h5" gutterBottom>
          Access review
        </Typography>
        <Button component={RouterLink} to="/security-history" size="small">
          Security history
        </Button>
      </Stack>
      {(!overview || overview.enforceMode === "off") && (
        <Alert severity="info" sx={{ mb: 2 }} data-testid="draft-banner">
          Draft, not in effect. Everything here is a plan for the new access system. Today&apos;s settings on the Users page still decide what everyone can do, until you switch someone over
          below.
        </Alert>
      )}
      {overview && overview.enforceMode === "some" && (
        <Alert severity="warning" sx={{ mb: 2 }} data-testid="draft-banner">
          In effect for {overview.totals.switched} {overview.totals.switched === 1 ? "person" : "people"} switched over: their roles and exceptions decide what they can do. For everyone
          else this is still a draft and today&apos;s settings on the Users page decide.
        </Alert>
      )}
      {overview && overview.enforceMode === "all" && (
        <Alert severity="success" sx={{ mb: 2 }} data-testid="draft-banner">
          In effect for everyone: roles and exceptions decide what each person can do. Today&apos;s ticks are kept for reference only.
        </Alert>
      )}
      <SwitchPanel
        refresh={refresh}
        onChange={() => {
          load();
          setPersonId(null);
        }}
      />
      {error && <Alert severity="error">{error}</Alert>}
      <Tabs
        value={tab}
        onChange={(_, v) => {
          setTab(v);
          setPersonId(null);
          if (v === 0) load();
        }}
        sx={{ mb: 2 }}
      >
        <Tab label="People" />
        <Tab label="Roles" />
        <Tab label="Shadow mode" />
      </Tabs>
      {tab === 0 && personId !== null && (
        <PersonView
          id={personId}
          catalog={catalog}
          onBack={() => {
            setPersonId(null);
            load();
          }}
          onSwitched={() => {
            load();
            setRefresh((n) => n + 1);
          }}
        />
      )}
      {tab === 0 && personId === null && (overview ? <PeopleTab overview={overview} onOpen={setPersonId} /> : !error && <CircularProgress />)}
      {tab === 1 && <RolesTab catalog={catalog} />}
      {tab === 2 && <ShadowTab />}
    </Container>
  );
};

export default AccessReview;
