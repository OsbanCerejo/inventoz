// One return box: its details, what was in it, and (for whoever may) adding items, finishing, and a lead's decisions.
// Used by the scan station and by a return's own page.
import { useState } from "react";
import { Alert, Box, Button, Paper, Stack, Typography } from "@mui/material";
import { returnsApi, toApiError, type ApiError, type Meta, type ReturnDetail } from "./api";
import { ErrorNote, StatusChip } from "./parts";
import { fmtDateTime } from "./logic";
import { AddItemPanel, EditDetailsDialog, ItemsTable } from "./BoxParts";

export const BoxWorkspace = ({ detail, meta, onChange, onClosed }: { detail: ReturnDetail; meta: Meta; onChange: (d: ReturnDetail) => void; onClosed?: () => void }) => {
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const can = meta.can;

  const refresh = async (msg?: string) => {
    try {
      onChange(await returnsApi.detail(detail.id));
      if (msg) setMessage(msg);
    } catch (e) {
      setError(toApiError(e));
    }
  };
  const act = async (fn: () => Promise<ReturnDetail>, msg: string, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      onChange(await fn());
      setMessage(msg);
      if (after) after();
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack spacing={2} data-testid="returns-box">
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Stack direction={{ xs: "column", sm: "row" }} justifyContent="space-between" spacing={1}>
          <Box>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="h5" fontWeight={700} data-testid="returns-number">
                {detail.returnNumber}
              </Typography>
              <StatusChip status={detail.status} label={detail.statusLabel} />
            </Stack>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              {detail.trackingNumber ? (
                <>
                  Tracking <b>{detail.trackingNumber}</b>
                  {detail.carrier ? ` (${detail.carrier})` : ""}
                </>
              ) : (
                <>No tracking number: {detail.noTrackingLabel}</>
              )}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {detail.channelLabel}
              {detail.orderNumber ? ` · Order ${detail.orderNumber}` : ""}
              {detail.buyer ? ` · ${detail.buyer}` : ""}
            </Typography>
            {detail.customerReason && <Typography variant="body2">Customer's reason: {detail.customerReason}</Typography>}
            {detail.notes && <Typography variant="body2">Notes: {detail.notes}</Typography>}
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
              Received {fmtDateTime(detail.receivedAt)}
              {detail.receivedByName ? ` by ${detail.receivedByName}` : ""}
              {detail.finishedAt ? ` · Done ${fmtDateTime(detail.finishedAt)}${detail.finishedByName ? ` by ${detail.finishedByName}` : ""}` : ""}
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} alignItems="flex-start">
            {(can.receive || can.decide) && (
              <Button size="small" onClick={() => setEditing(true)}>
                Edit details
              </Button>
            )}
            {can.receive && detail.status === "waiting" && (
              <Button size="small" variant="contained" disabled={busy} onClick={() => act(() => returnsApi.open(detail.id), "Box opened. Add what was in it.")}>
                Open the box
              </Button>
            )}
            {can.receive && detail.status === "open" && (
              <Button
                size="small"
                variant="contained"
                color="success"
                disabled={busy || !detail.items.length}
                data-testid="returns-finish"
                onClick={() => act(() => returnsApi.finish(detail.id), "Return finished.", onClosed)}
              >
                Finish this return
              </Button>
            )}
            {can.decide && detail.status === "done" && (
              <Button size="small" disabled={busy} onClick={() => act(() => returnsApi.reopen(detail.id), "Reopened.")}>
                Reopen
              </Button>
            )}
          </Stack>
        </Stack>
        <ErrorNote error={error} />
      </Paper>

      {message && (
        <Alert severity="success" onClose={() => setMessage(null)} data-testid="returns-message">
          {message}
        </Alert>
      )}

      {can.receive && detail.status !== "done" && (
        <AddItemPanel
          detail={detail}
          meta={meta}
          onAdded={(d, msg) => {
            onChange(d);
            setMessage(msg);
          }}
        />
      )}

      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="subtitle1" fontWeight={700} sx={{ mb: 1 }}>
          In this box
        </Typography>
        <ItemsTable
          detail={detail}
          canRemove={can.receive}
          canDecide={can.decide}
          onChanged={(d, msg) => {
            if (d) {
              onChange(d);
              if (msg) setMessage(msg);
            } else refresh(msg);
          }}
        />
      </Paper>

      {editing && (
        <EditDetailsDialog
          detail={detail}
          meta={meta}
          onClose={() => setEditing(false)}
          onSaved={(d) => {
            setEditing(false);
            onChange(d);
            setMessage("Details saved.");
          }}
        />
      )}
    </Stack>
  );
};
