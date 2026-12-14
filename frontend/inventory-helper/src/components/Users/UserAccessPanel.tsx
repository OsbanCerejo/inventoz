import { useCallback, useEffect, useState } from "react";
import { Link as RouterLink } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { usersAccessApi, UserAccess } from "../../services/accessApi";
import { errorText } from "../../services/securityApi";
import { PersonChange, ReasonDialog } from "../AccessChange";

// The Users page's view of one person's access (permissions redesign, checkpoint 3, plan section 2): whether the new
// rules decide for them, their roles (with dates), their exceptions, what they can do by module, and giving or taking
// back a role with a preview before saving. The owner gives any role; others only the roles in their grant authority,
// and only to people whose whole access is within it. Exceptions, the switch and grant authority are the owner's, on
// the Access review page.

const when = (v: string | null) => (v ? new Date(v).toLocaleString() : "");

const UserAccessPanel = ({ userId, onClose }: { userId: number | null; onClose: () => void }) => {
  const [data, setData] = useState<UserAccess | null>(null);
  const [error, setError] = useState("");
  const [roleId, setRoleId] = useState<number | "">("");
  const [giving, setGiving] = useState(false);
  const [ending, setEnding] = useState<UserAccess["roles"][number] | null>(null);

  const load = useCallback(async () => {
    if (userId === null) return;
    try {
      setData(await usersAccessApi.person(userId));
      setError("");
    } catch (e) {
      setError(errorText(e, "Couldn't load this person's access."));
    }
  }, [userId]);
  useEffect(() => {
    setData(null);
    setRoleId("");
    load();
  }, [load]);

  const name = data ? data.person.name || data.person.username : "";
  const mayChange = Boolean(data && (data.viewerIsOwner || data.youMayManage.ok));
  return (
    <Dialog open={userId !== null} onClose={onClose} fullWidth maxWidth="md">
      <DialogTitle>Access{name ? ` — ${name}` : ""}</DialogTitle>
      <DialogContent dividers>
        {error && <Alert severity="error">{error}</Alert>}
        {!data && !error && <CircularProgress size={24} />}
        {data && (
          <Stack spacing={2} data-testid="user-access-panel">
            {data.person.owner ? (
              <Alert severity="info">The owner holds everything; roles don&apos;t apply.</Alert>
            ) : data.switched ? (
              <Alert severity="success">
                The new rules decide for {name}: the roles and exceptions below are what they can do. Their old permission ticks are kept for reference only.
              </Alert>
            ) : (
              <Alert severity="info">
                Today&apos;s permission ticks still decide for {name}. The roles below are prepared for when the owner switches them over to the new rules.
              </Alert>
            )}

            {!data.person.owner && (
              <Box>
                <Typography variant="subtitle1" gutterBottom>
                  Roles
                </Typography>
                {data.roles.length === 0 && <Typography variant="body2">No role yet (No Access).</Typography>}
                {data.roles.map((r) => (
                  <Stack key={r.id} direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap">
                    <Chip label={r.name} />
                    <Typography variant="caption">
                      {r.startsAt ? `from ${when(r.startsAt)} ` : ""}
                      {r.expiresAt ? `until ${when(r.expiresAt)} ` : ""}· {r.reason}
                      {r.assignedByName ? ` · given by ${r.assignedByName}` : ""}
                    </Typography>
                    {mayChange && (data.viewerIsOwner || data.givable.some((g) => g.id === r.roleId)) && (
                      <Button size="small" color="error" onClick={() => setEnding(r)}>
                        Take back
                      </Button>
                    )}
                  </Stack>
                ))}
                {!mayChange && data.youMayManage.why && (
                  <Alert severity="info" sx={{ mt: 1 }}>
                    {data.youMayManage.why}
                  </Alert>
                )}
                {mayChange && data.givable.length > 0 && (
                  <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 1 }}>
                    <TextField select size="small" label="Role" value={roleId} onChange={(e) => setRoleId(Number(e.target.value))} sx={{ minWidth: 240 }}>
                      {data.givable
                        .filter((g) => !data.roles.some((r) => r.roleId === g.id))
                        .map((g) => (
                          <MenuItem key={g.id} value={g.id}>
                            {g.name}
                          </MenuItem>
                        ))}
                    </TextField>
                    <Button variant="outlined" disabled={roleId === ""} onClick={() => setGiving(true)}>
                      Give role
                    </Button>
                  </Stack>
                )}
                {mayChange && data.givable.length === 0 && !data.viewerIsOwner && (
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                    You may not give any role yet. The owner can let you give some.
                  </Typography>
                )}
              </Box>
            )}

            {!data.person.owner && (
              <Box>
                <Typography variant="subtitle1" gutterBottom>
                  Exceptions
                </Typography>
                {data.exceptions.length === 0 && <Typography variant="body2">None.</Typography>}
                {data.exceptions.map((e) => (
                  <Typography key={e.id} variant="body2">
                    <Chip size="small" color={e.effect === "deny" ? "error" : "success"} label={e.effect === "deny" ? "Never allow" : "Also allow"} sx={{ mr: 1 }} />
                    {e.label} · {e.reason}
                    {e.expiresAt ? ` · until ${when(e.expiresAt)}` : ""}
                  </Typography>
                ))}
                {data.viewerIsOwner && (
                  <Button size="small" component={RouterLink} to="/access-review" sx={{ mt: 1 }}>
                    Change exceptions or switch on the Access review page
                  </Button>
                )}
              </Box>
            )}

            <Box>
              <Typography variant="subtitle1" gutterBottom>
                What {name} can do {data.switched || data.person.owner ? "" : "once switched over"}
              </Typography>
              {data.canDo.length === 0 && <Typography variant="body2">Nothing (No Access).</Typography>}
              {data.canDo.map((m) => (
                <Typography key={m.module} variant="body2" sx={{ mb: 0.5 }}>
                  <b>{m.label}:</b> {m.permissions.map((p) => p.label).join(", ")}
                </Typography>
              ))}
              {data.conflicts.length > 0 && (
                <Alert severity="warning" sx={{ mt: 1 }}>
                  {data.conflicts.length} permission{data.conflicts.length === 1 ? "" : "s"} can&apos;t work as set up (each needs something else). The owner can see why on the Access review page.
                </Alert>
              )}
            </Box>
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
      {data && userId !== null && (
        <>
          <ReasonDialog
            open={giving}
            title={`Give ${data.givable.find((g) => g.id === roleId)?.name || "role"} to ${name}`}
            text="Leave the dates empty for a lasting role. A role with an end date stops on its own."
            withDates
            confirm="Give role"
            preview={async () => <PersonChange who={name} preview={await usersAccessApi.preview(userId, { addRole: { roleId: Number(roleId) } })} />}
            onClose={() => setGiving(false)}
            onSubmit={async (reason, startsAt, expiresAt) => {
              await usersAccessApi.giveRole(userId, { roleId: Number(roleId), reason, startsAt, expiresAt });
              setRoleId("");
              await load();
            }}
          />
          <ReasonDialog
            open={Boolean(ending)}
            title={`Take ${ending?.name || ""} back from ${name}`}
            confirm="Take back"
            preview={async () => <PersonChange who={name} preview={await usersAccessApi.preview(userId, { removeAssignment: ending ? ending.id : 0 })} />}
            onClose={() => setEnding(null)}
            onSubmit={async (reason) => {
              if (ending) await usersAccessApi.endRole(userId, ending.id, reason);
              await load();
            }}
          />
        </>
      )}
    </Dialog>
  );
};

export default UserAccessPanel;
