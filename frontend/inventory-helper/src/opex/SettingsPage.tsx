// Settings: categories, alerts and the change history (edit level), the records start and who has access (owner
// only). Only the owner manages access; admins of Inventoz have no say here.
import { useEffect, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import EditIcon from "@mui/icons-material/EditOutlined";
import { toast } from "react-toastify";
import { monthLabel } from "./logic";
import { api, toApiError, type AlertSetting, type Category, type Settings } from "./api";
import { Card, ErrorNote, Loading, Muted, ToneChip } from "./ui";
import { C, useLoad, useOpex } from "./core";
import { HistoryList } from "./ExpenseDrawer";

const ALERT_LABELS: Record<string, { title: string; field?: "percent" | "days"; unit?: string; text?: string }> = {
  waiting: { title: "Amounts to fill in", text: "Variable costs already due without their amount." },
  budget: { title: "Budget warnings", field: "percent", unit: "% of the budget projected" },
  dueSoon: { title: "Payments due soon", field: "days", unit: "days ahead" },
  renewals: { title: "Quarterly and yearly renewals", field: "days", unit: "days ahead" },
  amountUp: { title: "A repeating cost went up", field: "percent", unit: "% or more" },
  categoryUp: { title: "A category is higher than usual", field: "percent", unit: "% above its 3-month average" },
  allocationEnding: { title: "A spread purchase's last month", text: "When a purchase spread over months reaches its final part." },
};

const CategoriesCard = ({ categories }: { categories: Category[] }) => {
  const { me, changed, reloadCategories } = useOpex();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<Category | null>(null);
  const [newName, setNewName] = useState("");
  const [moveTo, setMoveTo] = useState("");
  const done = () => {
    reloadCategories();
    changed();
  };
  const call = async (fn: () => Promise<unknown>, ok: string) => {
    if (busy) return false;
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      done();
      return true;
    } catch (e) {
      toast.error(toApiError(e).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    if (!name.trim()) return;
    if (await call(() => api.createCategory(name.trim()), `Added ${name.trim()}.`)) setName("");
  };
  const open = (c: Category) => {
    setEdit(c);
    setNewName(c.name);
    setMoveTo("");
  };
  const active = categories.filter((c) => !c.archivedAt);
  const archived = categories.filter((c) => c.archivedAt);
  return (
    <Card title="Categories" testId="opex-categories-settings">
      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
        {active.map((c) => (
          <Chip key={c.id} label={c.name} onClick={me.canEdit ? () => open(c) : undefined} onDelete={me.canEdit ? () => open(c) : undefined} deleteIcon={<EditIcon />} variant="outlined" />
        ))}
      </Stack>
      {archived.length > 0 && (
        <>
          <Muted sx={{ mt: 2, mb: 1 }}>Archived (kept for history, not offered for new expenses)</Muted>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {archived.map((c) => (
              <Chip key={c.id} label={c.name} onClick={me.canEdit ? () => open(c) : undefined} sx={{ color: C.muted }} />
            ))}
          </Stack>
        </>
      )}
      {me.canEdit && (
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
          <TextField size="small" placeholder="New category" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} inputProps={{ maxLength: 80, "aria-label": "New category" }} sx={{ flex: 1 }} />
          <Button variant="outlined" onClick={add} disabled={busy || !name.trim()}>
            Add
          </Button>
        </Stack>
      )}
      <Dialog open={!!edit} onClose={() => setEdit(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{edit?.name}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Stack direction="row" spacing={1}>
              <TextField label="Name" value={newName} onChange={(e) => setNewName(e.target.value)} fullWidth inputProps={{ maxLength: 80 }} />
              <Button onClick={async () => edit && (await call(() => api.updateCategory(edit.id, edit.rowVersion, { name: newName }), "Renamed.")) && setEdit(null)} disabled={busy || !newName.trim() || newName.trim() === edit?.name}>
                Rename
              </Button>
            </Stack>
            <Muted>Renaming changes the label everywhere; amounts don't change.</Muted>
            {edit && !edit.archivedAt && (
              <>
                <Stack direction="row" spacing={1}>
                  <TextField select label="Move its running expenses to" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} fullWidth>
                    {active
                      .filter((c) => c.id !== edit.id)
                      .map((c) => (
                        <MenuItem key={c.id} value={String(c.id)}>
                          {c.name}
                        </MenuItem>
                      ))}
                  </TextField>
                  <Button
                    disabled={busy || !moveTo}
                    onClick={async () => {
                      try {
                        setBusy(true);
                        const r = await api.moveCategoryExpenses(edit.id, Number(moveTo));
                        toast.success(r.moved.length ? `Moved ${r.moved.length} from the 1st of this month.` : "No running expenses to move.");
                        done();
                      } catch (e) {
                        toast.error(toApiError(e).message);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Move
                  </Button>
                </Stack>
                <Muted>From the 1st of this month on; earlier months keep their category.</Muted>
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {edit && (
            <Button color={edit.archivedAt ? "primary" : "warning"} onClick={async () => (await call(() => api.updateCategory(edit.id, edit.rowVersion, { archived: !edit.archivedAt }), edit.archivedAt ? "Back in use." : "Archived.")) && setEdit(null)} disabled={busy}>
              {edit.archivedAt ? "Use again" : "Archive"}
            </Button>
          )}
          <Button onClick={() => setEdit(null)}>Close</Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
};

const AlertsCard = ({ settings, reload }: { settings: Settings; reload: () => void }) => {
  const { me, changed } = useOpex();
  const [draft, setDraft] = useState<Record<string, AlertSetting>>(settings.alerts);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(settings.alerts), [settings]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.alerts);
  const save = async () => {
    setBusy(true);
    try {
      await api.setAlerts(draft, settings.rowVersion);
      toast.success("Alert settings saved.");
      reload();
      changed();
    } catch (e) {
      toast.error(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Alerts" action={me.canEdit && dirty ? <Button variant="contained" size="small" disableElevation onClick={save} disabled={busy}>Save</Button> : undefined}>
      <Stack spacing={1.25}>
        {Object.entries(ALERT_LABELS).map(([key, l]) => {
          const a = draft[key] || { on: false };
          return (
            <Stack key={key} direction="row" alignItems="center" spacing={1.5}>
              <Switch checked={!!a.on} onChange={(e) => setDraft((d) => ({ ...d, [key]: { ...a, on: e.target.checked } }))} disabled={!me.canEdit} inputProps={{ "aria-label": l.title }} />
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography sx={{ fontSize: 14 }}>{l.title}</Typography>
                {l.text && <Muted sx={{ fontSize: 12 }}>{l.text}</Muted>}
              </Box>
              {l.field && (
                <Stack direction="row" alignItems="center" spacing={1}>
                  <TextField
                    size="small"
                    value={a[l.field] ?? ""}
                    onChange={(e) => setDraft((d) => ({ ...d, [key]: { ...a, [l.field!]: Number(e.target.value.replace(/[^0-9]/g, "")) || 0 } }))}
                    sx={{ width: 64 }}
                    inputProps={{ inputMode: "numeric", "aria-label": `${l.title} ${l.unit}` }}
                    disabled={!me.canEdit || !a.on}
                  />
                  <Muted sx={{ fontSize: 12, maxWidth: 130, display: { xs: "none", sm: "block" } }}>{l.unit}</Muted>
                </Stack>
              )}
            </Stack>
          );
        })}
      </Stack>
    </Card>
  );
};

const RecordsStartCard = ({ settings, reload }: { settings: Settings; reload: () => void }) => {
  const { me, changed } = useOpex();
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(settings.recordsStart);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.setRecordsStart(month, reason.trim(), settings.rowVersion);
      toast.success(`Records now start in ${monthLabel(r.recordsStart)}.${r.hiddenOneTimeExpenses ? ` ${r.hiddenOneTimeExpenses} one-time expenses before it no longer count.` : ""}`);
      setOpen(false);
      setReason("");
      reload();
      changed();
    } catch (e) {
      toast.error(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Records start">
      <Typography sx={{ fontSize: 22, fontWeight: 600 }}>{monthLabel(settings.recordsStart)}</Typography>
      <Muted sx={{ mt: 0.5 }}>Months before it are not counted in any total. Moving it changes ended months, so it is recorded as a correction with your reason.</Muted>
      {me.isOwner && (
        <Button sx={{ mt: 1.5, textTransform: "none" }} variant="outlined" onClick={() => setOpen(true)}>
          Change the records start
        </Button>
      )}
      <Dialog open={open} onClose={() => setOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Change the records start</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <TextField label="First month counted" type="month" value={month} onChange={(e) => setMonth(e.target.value)} InputLabelProps={{ shrink: true }} inputProps={{ max: me.currentMonth }} />
            <TextField label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} multiline minRows={2} inputProps={{ maxLength: 500 }} />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="contained" disableElevation onClick={save} disabled={busy || !reason.trim() || month === settings.recordsStart}>
            Change
          </Button>
        </DialogActions>
      </Dialog>
    </Card>
  );
};

const AccessCard = () => {
  const { version } = useOpex();
  const [tick, setTick] = useState(0);
  const { data, error, reload } = useLoad(() => api.access(), [version, tick]);
  const [who, setWho] = useState("");
  const [level, setLevel] = useState<"view" | "edit">("view");
  const [busy, setBusy] = useState(false);
  const call = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      setTick((t) => t + 1);
    } catch (e) {
      toast.error(toApiError(e).message);
    } finally {
      setBusy(false);
    }
  };
  if (error) return <ErrorNote error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  return (
    <Card title="Who can see Operating Expenses" testId="opex-access">
      <Muted sx={{ mb: 1.5 }}>Only people listed here can open this section. Being an Inventoz admin doesn't give access.</Muted>
      <Stack spacing={1}>
        {data.items.map((u) => (
          <Stack key={u.userId} direction="row" alignItems="center" spacing={1.5} sx={{ py: 0.5 }}>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography sx={{ fontSize: 14 }}>
                {u.name || u.username} {!u.isActive && <ToneChip tone="neutral" label="Inactive user" />}
              </Typography>
              <Muted sx={{ fontSize: 12 }}>{u.username}</Muted>
            </Box>
            {u.level === "owner" ? (
              <ToneChip tone="info" label="Owner" />
            ) : (
              <>
                <TextField select size="small" value={u.level} onChange={(e) => call(() => api.grantAccess(u.userId, e.target.value as "view" | "edit"), "Access changed.")} disabled={busy} sx={{ width: 140 }} inputProps={{ "aria-label": `Access for ${u.username}` }}>
                  <MenuItem value="view">Can view</MenuItem>
                  <MenuItem value="edit">Can edit</MenuItem>
                </TextField>
                <Tooltip title="Remove access">
                  <IconButton aria-label={`Remove access for ${u.username}`} onClick={() => call(() => api.revokeAccess(u.userId), "Access removed.")} disabled={busy}>
                    ×
                  </IconButton>
                </Tooltip>
              </>
            )}
          </Stack>
        ))}
      </Stack>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ mt: 2 }}>
        <TextField select size="small" label="Add a person" value={who} onChange={(e) => setWho(e.target.value)} sx={{ flex: 1 }}>
          {data.candidates.map((c) => (
            <MenuItem key={c.userId} value={String(c.userId)}>
              {c.name || c.username} ({c.username})
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" value={level} onChange={(e) => setLevel(e.target.value as "view" | "edit")} sx={{ width: 140 }} inputProps={{ "aria-label": "Level" }}>
          <MenuItem value="view">Can view</MenuItem>
          <MenuItem value="edit">Can edit</MenuItem>
        </TextField>
        <Button
          variant="outlined"
          disabled={busy || !who}
          onClick={() =>
            call(async () => {
              await api.grantAccess(Number(who), level);
              setWho("");
            }, "Access given.")
          }
        >
          Give access
        </Button>
      </Stack>
    </Card>
  );
};

const HistoryCard = () => {
  const { version } = useOpex();
  const [kind, setKind] = useState("");
  const { data } = useLoad(() => api.history({ kind: kind || undefined, limit: 100 }), [kind, version]);
  return (
    <Card
      title="Change history"
      action={
        <TextField select size="small" value={kind} onChange={(e) => setKind(e.target.value)} SelectProps={{ displayEmpty: true }} inputProps={{ "aria-label": "Which changes" }} sx={{ minWidth: 150 }}>
          <MenuItem value="">All changes</MenuItem>
          <MenuItem value="correction">Corrections</MenuItem>
          <MenuItem value="late_entry">Added to ended months</MenuItem>
        </TextField>
      }
      testId="opex-history"
    >
      {!data && <Loading />}
      {data && !data.items.length && <Muted>Nothing yet.</Muted>}
      {data && <HistoryList items={data.items} showName />}
    </Card>
  );
};

export const SettingsPage = () => {
  const { me, version } = useOpex();
  const { data, error, reload } = useLoad(() => api.settings(), [version]);
  if (error && !data) return <ErrorNote error={error} onRetry={reload} />;
  if (!data) return <Loading />;
  return (
    <Box sx={{ display: "grid", gap: 2.5, gridTemplateColumns: { xs: "minmax(0, 1fr)", md: "repeat(2, minmax(0, 1fr))" }, alignItems: "start" }}>
      <Stack spacing={2.5}>
        <CategoriesCard categories={data.categories} />
        <AlertsCard settings={data} reload={reload} />
        <RecordsStartCard settings={data} reload={reload} />
        {me.isOwner && <AccessCard />}
      </Stack>
      <HistoryCard />
    </Box>
  );
};
