// Returns lists: boxes waiting to be opened (RT-9), the hold shelf (RT-1, RT-3) and search.
import { useCallback, useEffect, useState } from "react";
import { Link as RouterLink, useNavigate } from "react-router-dom";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Link,
  MenuItem,
  Pagination,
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
import { returnsApi, toApiError, type ApiError, type HeldItem, type ListQuery, type ListResult, type Meta } from "./api";
import { DecideDialog, ErrorNote, OutcomeChip, StatusChip, Thumb } from "./parts";
import { daysSince, fmtDate, fmtDateTime, itemName, waitedText } from "./logic";

const Loading = () => (
  <Box sx={{ py: 4, textAlign: "center" }}>
    <CircularProgress size={28} />
  </Box>
);

export const WaitingTab = () => {
  const navigate = useNavigate();
  const [data, setData] = useState<ListResult | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  useEffect(() => {
    returnsApi
      .list({ status: "waiting", sort: "oldest" })
      .then(setData)
      .catch((e) => setError(toApiError(e)));
  }, []);
  if (error) return <ErrorNote error={error} />;
  if (!data) return <Loading />;
  if (!data.rows.length) return <Alert severity="success">No boxes are waiting to be opened.</Alert>;
  return (
    <Paper variant="outlined" sx={{ overflowX: "auto" }}>
      <Table size="small" data-testid="returns-waiting">
        <TableHead>
          <TableRow>
            <TableCell>Return</TableCell>
            <TableCell>Tracking</TableCell>
            <TableCell>Channel</TableCell>
            <TableCell>Received</TableCell>
            <TableCell>Waiting</TableCell>
            <TableCell />
          </TableRow>
        </TableHead>
        <TableBody>
          {data.rows.map((r) => (
            <TableRow key={r.id} hover>
              <TableCell>
                <Link component={RouterLink} to={`/returns/${r.id}`} fontWeight={700}>
                  {r.returnNumber}
                </Link>
              </TableCell>
              <TableCell>{r.trackingNumber || r.noTrackingLabel}</TableCell>
              <TableCell>{r.channelLabel}</TableCell>
              <TableCell>
                {fmtDateTime(r.receivedAt)}
                {r.receivedByName ? ` · ${r.receivedByName}` : ""}
              </TableCell>
              <TableCell>{waitedText(daysSince(r.receivedAt))}</TableCell>
              <TableCell align="right">
                <Button size="small" variant="outlined" onClick={() => navigate(`/returns/${r.id}`)}>
                  Open
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {data.total > data.rows.length && (
        <Typography variant="caption" color="text.secondary" sx={{ p: 1, display: "block" }}>
          Showing the {data.rows.length} oldest of {data.total}.
        </Typography>
      )}
    </Paper>
  );
};

export const HoldShelfTab = ({ meta, onCountsChanged }: { meta: Meta; onCountsChanged: () => void }) => {
  const [items, setItems] = useState<HeldItem[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [deciding, setDeciding] = useState<HeldItem | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    returnsApi
      .holdShelf()
      .then((rows) => {
        setItems(rows);
        setError(null);
      })
      .catch((e) => setError(toApiError(e)));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <ErrorNote error={error} />;
  if (!items) return <Loading />;
  return (
    <Stack spacing={1.5}>
      {!meta.can.decide && <Alert severity="info">A lead decides what happens to these items.</Alert>}
      {message && (
        <Alert severity="success" onClose={() => setMessage(null)} data-testid="returns-message">
          {message}
        </Alert>
      )}
      {!items.length ? (
        <Alert severity="success">The hold shelf is empty.</Alert>
      ) : (
        <Paper variant="outlined" sx={{ overflowX: "auto" }}>
          <Table size="small" data-testid="returns-hold-shelf">
            <TableHead>
              <TableRow>
                <TableCell />
                <TableCell>Item</TableCell>
                <TableCell align="right">Qty</TableCell>
                <TableCell>Condition</TableCell>
                <TableCell>Return</TableCell>
                <TableCell>On the shelf</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {items.map((i) => (
                <TableRow key={i.id} hover>
                  <TableCell width={56}>
                    <Thumb image={i.image} size={40} />
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2" fontWeight={600}>
                      {itemName(i)}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {i.sku || "No SKU"}
                      {i.stockNow !== null ? ` · ${i.stockNow} in stock` : ""}
                    </Typography>
                  </TableCell>
                  <TableCell align="right">{i.quantity}</TableCell>
                  <TableCell>{i.conditionLabel}</TableCell>
                  <TableCell>
                    <Link component={RouterLink} to={`/returns/${i.packageId}`}>
                      {i.returnNumber}
                    </Link>
                    <Typography variant="caption" display="block" color="text.secondary">
                      {i.channelLabel}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2" color={i.daysWaiting >= 7 ? "error.main" : undefined}>
                      {waitedText(i.daysWaiting)}
                    </Typography>
                  </TableCell>
                  <TableCell align="right">
                    {meta.can.decide && (
                      <Button size="small" variant="contained" onClick={() => setDeciding(i)} data-testid={`returns-decide-${i.id}`}>
                        Decide
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Paper>
      )}
      <DecideDialog
        item={deciding}
        onClose={() => setDeciding(null)}
        onDone={() => {
          setDeciding(null);
          setMessage("Decision saved.");
          load();
          onCountsChanged();
        }}
      />
    </Stack>
  );
};

export const SearchTab = ({ meta }: { meta: Meta }) => {
  const [query, setQuery] = useState<ListQuery>({ page: 1 });
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListResult | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setBusy(true);
    returnsApi
      .list(query)
      .then((r) => {
        if (!live) return;
        setData(r);
        setError(null);
      })
      .catch((e) => live && setError(toApiError(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [query]);

  const set = (k: keyof ListQuery) => (e: { target: { value: string } }) => setQuery({ ...query, [k]: e.target.value || undefined, page: 1 });

  return (
    <Stack spacing={1.5}>
      <Paper variant="outlined" sx={{ p: 1.5 }}>
        <Stack direction={{ xs: "column", md: "row" }} spacing={1}>
          <TextField
            size="small"
            sx={{ flex: 2, minWidth: 220 }}
            label="Tracking, return number, order, buyer or SKU"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") setQuery({ ...query, q: q.trim() || undefined, page: 1 });
            }}
            inputProps={{ "data-testid": "returns-search" }}
          />
          <Button variant="contained" onClick={() => setQuery({ ...query, q: q.trim() || undefined, page: 1 })}>
            Search
          </Button>
          <TextField select size="small" sx={{ minWidth: 150 }} label="Status" value={query.status || ""} onChange={set("status")}>
            <MenuItem value="">Any</MenuItem>
            {meta.statuses.map((s) => (
              <MenuItem key={s.code} value={s.code}>
                {s.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField select size="small" sx={{ minWidth: 170 }} label="Channel" value={query.channel || ""} onChange={set("channel")}>
            <MenuItem value="">Any</MenuItem>
            {meta.channels.map((c) => (
              <MenuItem key={c.code} value={c.code}>
                {c.label}
              </MenuItem>
            ))}
          </TextField>
          <TextField size="small" type="date" label="From" InputLabelProps={{ shrink: true }} value={query.from || ""} onChange={set("from")} />
          <TextField size="small" type="date" label="To" InputLabelProps={{ shrink: true }} value={query.to || ""} onChange={set("to")} />
        </Stack>
      </Paper>
      <ErrorNote error={error} />
      {!data ? (
        <Loading />
      ) : !data.rows.length ? (
        <Alert severity="info">No returns match.</Alert>
      ) : (
        <Paper variant="outlined" sx={{ overflowX: "auto", opacity: busy ? 0.6 : 1 }}>
          <Table size="small" data-testid="returns-results">
            <TableHead>
              <TableRow>
                <TableCell>Return</TableCell>
                <TableCell>Received</TableCell>
                <TableCell>Tracking</TableCell>
                <TableCell>Channel</TableCell>
                <TableCell>Order</TableCell>
                <TableCell>Status</TableCell>
                <TableCell align="right">Units</TableCell>
                <TableCell>Where they went</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data.rows.map((r) => (
                <TableRow key={r.id} hover>
                  <TableCell>
                    <Link component={RouterLink} to={`/returns/${r.id}`} fontWeight={700}>
                      {r.returnNumber}
                    </Link>
                  </TableCell>
                  <TableCell>{fmtDate(r.receivedAt)}</TableCell>
                  <TableCell>{r.trackingNumber || r.noTrackingLabel}</TableCell>
                  <TableCell>{r.channelLabel}</TableCell>
                  <TableCell>{r.orderNumber || ""}</TableCell>
                  <TableCell>
                    <StatusChip status={r.status} label={r.statusLabel} />
                  </TableCell>
                  <TableCell align="right">{r.units}</TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={0.5} sx={{ flexWrap: "wrap", gap: 0.5 }}>
                      {r.restockedUnits > 0 && <OutcomeChip outcome="restocked" label={`${r.restockedUnits} back in stock`} />}
                      {r.heldUnits > 0 && <OutcomeChip outcome="held" label={`${r.heldUnits} on hold`} />}
                      {r.missingUnits > 0 && <OutcomeChip outcome="missing" label={`${r.missingUnits} missing`} />}
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ p: 1 }}>
            <Typography variant="caption" color="text.secondary">
              {data.total} return{data.total === 1 ? "" : "s"}
            </Typography>
            {data.total > data.pageSize && (
              <Pagination size="small" page={data.page} count={Math.ceil(data.total / data.pageSize)} onChange={(_, page) => setQuery({ ...query, page })} />
            )}
          </Stack>
        </Paper>
      )}
    </Stack>
  );
};
