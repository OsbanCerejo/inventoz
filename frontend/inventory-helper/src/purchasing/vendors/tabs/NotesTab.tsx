// Notes and activity: free-text notes (pinned first) and the vendor's history of changes, newest first.
import { useCallback, useEffect, useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, IconButton, Tooltip, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import { SideDrawer, StatusChip, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { useLoad } from "../../shared/useLoad";
import { EmptyState, ErrorState, LoadingState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { TextInput } from "../../shared/fields";
import { formatDateTime } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { actionLabel, keyLabel } from "../format";
import type { VendorTabProps } from "../VendorDetail";
import type { ActivityItem, Note } from "../types";

const PAGE = 25;

export function NotesTab({ vendor, canEdit, reloadVendor }: VendorTabProps) {
  const loader = useCallback(() => vendorApi.notes(vendor.id), [vendor.id]);
  const notes = useLoad(loader);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<Note | null>(null);
  const [activityVersion, setActivityVersion] = useState(0);
  const changed = () => {
    notes.reload();
    reloadVendor();
    setActivityVersion((n) => n + 1);
  };

  return (
    <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", lg: "minmax(0, 1fr) minmax(0, 1fr)" }, alignItems: "start" }}>
      <Panel
        title="Notes"
        subtitle="Pinned notes stay on top."
        actions={
          canEdit && (
            <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => setAdding(true)}>
              Add note
            </Button>
          )
        }
      >
        {notes.error && !notes.data ? (
          <ErrorState error={notes.error} onRetry={notes.reload} title="Notes could not be loaded." />
        ) : !notes.data ? (
          <LoadingState label="Loading notes" />
        ) : notes.data.length === 0 ? (
          <EmptyState title="No notes yet">{canEdit ? "Write down what others should know about this vendor." : undefined}</EmptyState>
        ) : (
          <Box component="ul" aria-label="Notes" sx={{ listStyle: "none", m: 0, p: 0, display: "grid", gap: 1.25 }}>
            {notes.data.map((n) => (
              <Box
                component="li"
                key={n.id}
                sx={{ border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, p: 1.5, bgcolor: n.pinned ? tokens.color.surface2 : "transparent" }}
              >
                <Box sx={{ display: "flex", gap: 1, alignItems: "center", mb: 0.5 }}>
                  {n.pinned && <StatusChip tone="info" label="Pinned" />}
                  <Typography variant="caption" sx={{ color: tokens.color.muted, flex: 1 }}>
                    {n.createdByName ?? "Someone"}, {formatDateTime(n.createdAt)}
                  </Typography>
                  {canEdit && (
                    <Tooltip title="Delete note">
                      <IconButton size="small" aria-label="Delete note" onClick={() => setDeleting(n)}>
                        <DeleteOutlineIcon fontSize="small" />
                      </IconButton>
                    </Tooltip>
                  )}
                </Box>
                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {n.body}
                </Typography>
              </Box>
            ))}
          </Box>
        )}
      </Panel>

      <ActivityPanel vendorId={vendor.id} version={activityVersion} />

      <NoteDrawer open={adding} vendorId={vendor.id} onClose={() => setAdding(false)} onSaved={changed} />
      <ActionDrawer
        open={deleting !== null}
        title="Delete note"
        subtitle={deleting ? `${deleting.body.slice(0, 60)}${deleting.body.length > 60 ? "…" : ""}` : undefined}
        description="The note leaves this list. The history keeps that it was deleted, by whom and why."
        confirmLabel="Delete note"
        danger
        onClose={() => setDeleting(null)}
        onConfirm={async (reason) => {
          if (deleting) {
            await vendorApi.deleteNote(vendor.id, deleting.id, reason);
            changed();
          }
        }}
      />
    </Box>
  );
}

const show = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "empty";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (Array.isArray(value)) return value.length ? value.map((x) => show(x)).join(", ") : "none";
  if (typeof value === "object") return "changed";
  return String(value);
};

/** "Legal name: Acme → Acme Inc." lines for the keys a change touched. Secret values never reach this list. */
const changes = (item: ActivityItem): string[] => {
  const before = item.before ?? {};
  const after = item.after ?? {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).filter((k) => !/^(id|vendorId|updatedAt|createdAt)$/.test(k));
  if (!item.before) return [];
  return keys.slice(0, 8).map((k) => `${keyLabel(k)}: ${show(before[k])} → ${show(after[k])}`);
};

function ActivityPanel({ vendorId, version }: { vendorId: number; version: number }) {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const load = useCallback(
    async (p: number) => {
      setLoading(true);
      setError(null);
      try {
        const res = await vendorApi.activity(vendorId, p, PAGE);
        setItems((prev) => (p === 1 ? res.items : [...prev, ...res.items]));
        setTotal(res.total);
        setPage(p);
      } catch (e) {
        setError(toApiError(e));
      } finally {
        setLoading(false);
      }
    },
    [vendorId]
  );
  useEffect(() => {
    load(1);
  }, [load, version]);

  return (
    <Panel title="Activity" subtitle={total ? `${total} ${total === 1 ? "change" : "changes"}, newest first` : "Every change to this vendor, newest first."}>
      {error && items.length === 0 ? (
        <ErrorState error={error} onRetry={() => load(1)} title="The activity could not be loaded." />
      ) : loading && items.length === 0 ? (
        <LoadingState label="Loading activity" />
      ) : items.length === 0 ? (
        <EmptyState title="Nothing recorded yet" />
      ) : (
        <>
          <Box component="ol" aria-label="Activity" sx={{ listStyle: "none", m: 0, p: 0 }}>
            {items.map((a) => {
              const lines = changes(a);
              return (
                <Box component="li" key={a.id} sx={{ py: 1, borderBottom: `1px solid ${tokens.color.line}`, "&:last-of-type": { borderBottom: 0 } }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {actionLabel(a.action)}
                  </Typography>
                  <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
                    {a.userName ?? "System"}, {formatDateTime(a.occurredAt)}
                  </Typography>
                  {a.reason && (
                    <Typography variant="body2" sx={{ mt: 0.25 }}>
                      Reason: {a.reason}
                    </Typography>
                  )}
                  {lines.map((l) => (
                    <Typography key={l} variant="caption" sx={{ display: "block", color: tokens.color.ink, overflowWrap: "anywhere" }}>
                      {l}
                    </Typography>
                  ))}
                </Box>
              );
            })}
          </Box>
          {error && (
            <Alert severity="error" sx={{ mt: 1 }}>
              {error.message}
            </Alert>
          )}
          {items.length < total && (
            <Button size="small" sx={{ mt: 1 }} disabled={loading} onClick={() => load(page + 1)}>
              {loading ? "Loading…" : `Show more (${total - items.length} older)`}
            </Button>
          )}
        </>
      )}
    </Panel>
  );
}

function NoteDrawer({ open, vendorId, onClose, onSaved }: { open: boolean; vendorId: number; onClose: () => void; onSaved: () => void }) {
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setBody("");
    setPinned(false);
    setBusy(false);
    setError(null);
  });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await vendorApi.addNote(vendorId, { body: body.trim(), pinned });
      onSaved();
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
      title="Add note"
      dirty={body.trim() !== "" && !busy}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={busy || body.trim() === ""} onClick={save}>
          {busy ? "Saving…" : "Save note"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <TextInput label="Note" required value={body} onChange={setBody} multiline minRows={5} inputProps={{ maxLength: 10000 }} />
      <FormControlLabel control={<Checkbox checked={pinned} onChange={(e) => setPinned(e.target.checked)} />} label="Pin to the top" sx={{ mt: 1 }} />
    </SideDrawer>
  );
}
