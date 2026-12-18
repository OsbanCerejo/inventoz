// One change (or a few that depend on each other), from the preview to the result: what changes, the steps to do first,
// the reason, and after it the search for anything that still shows the old SKU.
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Box, Button, Checkbox, Chip, CircularProgress, Collapse, FormControlLabel, Paper, Table, TableBody, TableCell, TableRow, TextField, Typography } from "@mui/material";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import PrintIcon from "@mui/icons-material/Print";
import { api, errorOf, type DoneChange, type Left, type PreviewedChange, type SkuError } from "./api";
import { plural, waitingOrders, type Pair, type ShipStationOrder } from "./logic";
import { LabelsDialog } from "./LabelsDialog";

const REASON_MIN = 5;
const muted = { color: "#64748b", fontSize: 13 } as const;
const newRequestId = () => `sku-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export type Orders = { state: "loading" } | { state: "failed" } | { state: "ready"; orders: ShipStationOrder[] };

export const SkuArrow = ({ pair, size = 15 }: { pair: Pair; size?: number }) => (
  <Box component="span" sx={{ fontFamily: "Consolas, monospace", fontWeight: 700, fontSize: size, display: "inline-flex", alignItems: "center", gap: 0.75, whiteSpace: "nowrap", flexWrap: size < 15 ? "nowrap" : "wrap" }}>
    {pair.from}
    <ArrowForwardIcon sx={{ fontSize: size + 2, color: "#64748b" }} titleAccess="becomes" />
    {pair.to}
  </Box>
);

/** What the search after a change found. */
export const LeftResult = ({ left }: { left: Left }) => {
  if (left.usedAgain) return <Alert severity="info">{left.from} belongs to another product now.</Alert>;
  if (!left.left.length) {
    return (
      <Alert severity="success" data-testid="sku-left-none">
        {left.from} is nowhere in Inventoz any more.
        {left.stickers > 0 && ` ${plural(left.stickers, "sticker")} of packages still being packed will follow once they are packed.`}
      </Alert>
    );
  }
  return (
    <Alert severity="warning" data-testid="sku-left-some">
      {left.from} is still in:
      {left.left.map((l) => (
        <Box key={`${l.table}.${l.column}`}>
          {l.label || l.table}, {l.column}: {plural(l.rows, "row")}
        </Box>
      ))}
    </Alert>
  );
};

export function GroupCard({
  pairs,
  orders,
  reloadOrders,
  reason,
  setReason,
  onDone,
}: {
  pairs: Pair[];
  orders: Orders;
  reloadOrders: () => void;
  reason: string;
  setReason: (v: string) => void;
  onDone: () => void;
}) {
  const [seen, setSeen] = useState<PreviewedChange[] | null>(null);
  const [error, setError] = useState<SkuError | null>(null);
  const [stepsDone, setStepsDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<DoneChange[] | null>(null);
  const [left, setLeft] = useState<Record<number, Left | SkuError>>({});
  const [printing, setPrinting] = useState<PreviewedChange | null>(null);
  const [showTyped, setShowTyped] = useState(false);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setSeen(null);
    setError(null);
    try {
      const changes = await api.preview(pairs);
      if (live.current) setSeen(changes);
    } catch (e) {
      if (live.current) setError(errorOf(e));
    }
  }, [pairs]);
  useEffect(() => {
    load();
  }, [load]);

  const search = async (id: number) => {
    let answer: Left | SkuError;
    try {
      answer = await api.left(id);
    } catch (e) {
      answer = errorOf(e);
    }
    if (live.current) setLeft((l) => ({ ...l, [id]: answer }));
  };

  const save = async () => {
    const body = { changes: pairs, reason: reason.trim(), stepsDone };
    // The same request id for the same change, so a second click after a lost answer never does it twice.
    const payload = JSON.stringify(body);
    if (request.current?.payload !== payload) request.current = { payload, id: newRequestId() };
    setBusy(true);
    setError(null);
    try {
      const changes = await api.change({ ...body, requestId: request.current.id });
      onDone();
      if (!live.current) return;
      setDone(changes);
      for (const c of changes) await search(c.id);
    } catch (e) {
      if (live.current) setError(errorOf(e, { write: true }));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  if (done) {
    return (
      <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2 }} data-testid="sku-done">
        <Typography sx={{ fontWeight: 700, fontSize: 17, mb: 1 }}>Changed. Put the new labels on now.</Typography>
        {done.map((c) => {
          const found = left[c.id];
          return (
            <Box key={c.id} sx={{ mb: 1.5 }}>
              <SkuArrow pair={c} />
              <Box sx={{ mt: 1 }}>
                {!found && (
                  <Typography sx={{ ...muted, display: "flex", alignItems: "center", gap: 1 }}>
                    <CircularProgress size={14} /> Searching the whole database for {c.from}…
                  </Typography>
                )}
                {found && ("left" in found ? <LeftResult left={found} /> : <Alert severity="warning">The search didn&apos;t finish. Use Check in the list below.</Alert>)}
              </Box>
            </Box>
          );
        })}
      </Paper>
    );
  }

  return (
    <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2 }} data-testid="sku-preview">
      {error && (
        <Alert
          severity="error"
          sx={{ mb: seen ? 2 : 0 }}
          data-testid="sku-error"
          action={
            !seen && (
              <Button color="inherit" size="small" onClick={load}>
                Try again
              </Button>
            )
          }
        >
          {error.message}
        </Alert>
      )}
      {!seen && !error && (
        <Typography sx={{ ...muted, display: "flex", alignItems: "center", gap: 1 }}>
          <CircularProgress size={16} /> Looking for {pairs.map((p) => p.from).join(", ")} everywhere…
        </Typography>
      )}

      {seen?.map((c) => (
        <Box key={c.from} sx={{ mb: 2.5 }} data-testid="sku-change">
          <SkuArrow pair={c} size={18} />
          <Typography sx={{ fontSize: 14, color: "#334155", mb: 1 }}>
            {c.product.name} · {c.product.stock} in stock{c.product.isActive ? "" : " · inactive"}
          </Typography>
          {c.warnings.map((w) => (
            <Alert key={w} severity="warning" sx={{ mb: 1, py: 0 }}>
              {w}
            </Alert>
          ))}
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, alignItems: "center" }} data-testid="sku-counts">
            <Typography sx={{ fontWeight: 700, fontSize: 14 }}>{plural(c.total, "record")}</Typography>
            {c.counts.map((x) => (
              <Chip key={x.label} size="small" variant="outlined" label={`${x.label} ${x.rows.toLocaleString("en-US")}`} />
            ))}
          </Box>
          {c.keptStickers > 0 && <Typography sx={{ ...muted, mt: 1 }}>{plural(c.keptStickers, "sticker")} of packages still being packed will follow once they are packed.</Typography>}
          {c.typed.length > 0 && (
            <Box sx={{ mt: 1 }}>
              <Button size="small" onClick={() => setShowTyped((v) => !v)} sx={{ textTransform: "none", px: 0.5 }} data-testid="sku-typed">
                {showTyped ? "Hide" : "Show"} {plural(c.typed.length + c.typedMore, "typed note")}
              </Button>
              <Collapse in={showTyped}>
                <Table size="small" aria-label="Typed notes that change">
                  <TableBody>
                    {c.typed.map((t, i) => (
                      <TableRow key={i}>
                        <TableCell sx={{ whiteSpace: "nowrap" }}>{t.label}</TableCell>
                        <TableCell sx={{ color: "#64748b" }}>{t.from}</TableCell>
                        <TableCell>{t.to}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {c.typedMore > 0 && <Typography sx={{ ...muted, mt: 0.5 }}>And {c.typedMore} more.</Typography>}
              </Collapse>
            </Box>
          )}
        </Box>
      ))}

      {seen && (
        <>
          <Typography sx={{ fontWeight: 700, fontSize: 15, mb: 1 }}>First</Typography>
          <Box component="ol" sx={{ m: 0, mb: 1, pl: 2.5, fontSize: 14, "& > li": { mb: 1.25 } }}>
            <li>
              Approve the waiting orders with the old SKU.{" "}
              <Box component="span" data-testid="sku-waiting" sx={{ display: "inline-flex", gap: 0.75, flexWrap: "wrap", alignItems: "center" }}>
                {orders.state === "loading" && <Chip size="small" label="Counting…" />}
                {orders.state === "failed" && <Chip size="small" color="warning" label="Couldn't be counted: look in Marketplace Orders" />}
                {orders.state === "ready" &&
                  seen.map((c) => {
                    const n = waitingOrders(orders.orders, c.from);
                    return <Chip key={c.from} size="small" color={n ? "warning" : "success"} label={`${seen.length > 1 ? `${c.from}: ` : ""}${n ? `${n} waiting` : "None waiting"}`} />;
                  })}
                {orders.state !== "loading" && (
                  <Button size="small" onClick={reloadOrders} sx={{ textTransform: "none", minWidth: 0 }}>
                    Count again
                  </Button>
                )}
              </Box>
            </li>
            <li>
              Change the SKU on its listings.
              {seen.map((c) => (
                <Typography key={c.from} sx={muted} data-testid="sku-listings">
                  {seen.length > 1 ? `${c.from}: ` : ""}
                  {c.listings.length ? c.listings.map((l) => (l.orders ? `${l.name} (${plural(l.orders, "order")} in 90 days)` : l.name)).join(", ") : "No listing known in Inventoz"}
                </Typography>
              ))}
            </li>
            <li>
              Print the new labels.
              <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap", mt: 0.5 }}>
                {seen.map((c) => (
                  <Button key={c.from} size="small" variant="outlined" startIcon={<PrintIcon />} onClick={() => setPrinting(c)} sx={{ textTransform: "none" }} data-testid="sku-labels">
                    Labels for {c.to}
                  </Button>
                ))}
              </Box>
            </li>
          </Box>
          <FormControlLabel
            control={<Checkbox checked={stepsDone} onChange={(e) => setStepsDone(e.target.checked)} inputProps={{ "data-testid": "sku-steps" } as Record<string, string>} />}
            label="All three are done"
            sx={{ mb: 1 }}
          />
          <Box sx={{ display: "flex", gap: 1.5, alignItems: "flex-start", flexWrap: "wrap" }}>
            <TextField label="Why does it change?" value={reason} onChange={(e) => setReason(e.target.value)} size="small" sx={{ flex: "1 1 280px" }} inputProps={{ maxLength: 500, "data-testid": "sku-reason" }} />
            <Button variant="contained" disableElevation disabled={!stepsDone || reason.trim().length < REASON_MIN || busy} onClick={save} sx={{ textTransform: "none", height: 40 }} data-testid="sku-save">
              {busy ? "Changing…" : "Change SKU"}
            </Button>
          </Box>
        </>
      )}
      <LabelsDialog pair={printing} stock={printing?.product.stock ?? 0} onClose={() => setPrinting(null)} />
    </Paper>
  );
}
