// Change SKU (docs/sku-change/SKU-CHANGE-PLAN.md): gives a product a new SKU everywhere in Inventoz, so that nothing
// shows the old one. The owner only (decisions SK-1 and SK-4). One SKU, or a pasted list that is worked through one
// change after the other.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Box, Button, Chip, CircularProgress, Paper, Table, TableBody, TableCell, TableHead, TableRow, TextField, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material";
import { invalidateProductsCache } from "../utils/productCache";
import { api, errorOf, type CheckedLine, type PastChange, type SkuError } from "./api";
import { parseList, plural, type Pair } from "./logic";
import { GroupCard, SkuArrow, type Orders } from "./GroupCard";
import { PastChanges } from "./PastChanges";

const NOBODY: Pair = { from: "", to: "" };
const mono = { fontFamily: "Consolas, monospace", fontSize: 14 } as const;

export default function ChangeSkuPage() {
  const [past, setPast] = useState<PastChange[] | null>(null);
  const [refused, setRefused] = useState<SkuError | null>(null);
  const [mode, setMode] = useState<"one" | "list">("one");
  const [one, setOne] = useState<Pair>(NOBODY);
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<SkuError | null>(null);
  const [checked, setChecked] = useState<{ lines: CheckedLine[]; groups: number[][] } | null>(null);
  const [current, setCurrent] = useState<number | null>(null);
  const [doneGroups, setDoneGroups] = useState<number[]>([]);
  const [orders, setOrders] = useState<Orders>({ state: "loading" });
  const ordersAsked = useRef(false);

  const loadPast = useCallback(async () => {
    try {
      setPast(await api.past());
      setRefused(null);
    } catch (e) {
      setRefused(errorOf(e));
    }
  }, []);
  useEffect(() => {
    loadPast();
  }, [loadPast]);

  const loadOrders = useCallback(async () => {
    ordersAsked.current = true;
    setOrders({ state: "loading" });
    try {
      setOrders({ state: "ready", orders: await api.waitingOrders() });
    } catch {
      setOrders({ state: "failed" });
    }
  }, []);

  const reset = () => {
    setChecked(null);
    setCurrent(null);
    setDoneGroups([]);
    setError(null);
  };
  const startOver = () => {
    reset();
    setOne(NOBODY);
    setText("");
    setReason("");
  };

  const pairs = mode === "one" ? [{ from: one.from.trim(), to: one.to.trim() }] : parseList(text);
  const ready = mode === "one" ? Boolean(pairs[0].from && pairs[0].to) : pairs.length > 0;

  const check = async () => {
    if (!ready || checking) return;
    reset();
    setChecking(true);
    try {
      const answer = await api.check(pairs);
      setChecked(answer);
      setCurrent(answer.groups.length ? 0 : null);
      if (answer.groups.length && !ordersAsked.current) loadOrders();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setChecking(false);
    }
  };

  const groups = useMemo(() => (checked ? checked.groups.map((g) => g.map((i) => ({ from: checked.lines[i].from, to: checked.lines[i].to }))) : []), [checked]);
  const groupOfLine = (index: number) => (checked ? checked.groups.findIndex((g) => g.includes(index)) : -1);
  const next = groups.findIndex((_, i) => !doneGroups.includes(i) && i !== current);

  // A list that failed to load again after a change must not hide the page.
  if (refused && !past) {
    return (
      <Box sx={{ maxWidth: 520, mx: "auto", mt: 8, px: 2 }}>
        <Paper variant="outlined" sx={{ p: 4, borderRadius: 2, textAlign: "center" }} data-testid="sku-refused">
          <Typography component="h1" sx={{ fontSize: 20, fontWeight: 600, mb: 1 }}>
            Change SKU
          </Typography>
          <Typography sx={{ color: "#64748b" }}>{refused.message}</Typography>
        </Paper>
      </Box>
    );
  }
  if (!past) {
    return (
      <Box sx={{ display: "flex", justifyContent: "center", mt: 8 }}>
        <CircularProgress />
      </Box>
    );
  }

  const lineError = checked && mode === "one" ? checked.lines[0].error : null;
  return (
    <Box sx={{ maxWidth: 1000, mx: "auto", px: { xs: 1.5, sm: 3 }, py: 3, display: "grid", gap: 2 }}>
      <Typography component="h1" sx={{ fontSize: 26, fontWeight: 700, color: "#0f172a" }}>
        Change SKU
      </Typography>

      <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2, minWidth: 0 }}>
        <ToggleButtonGroup
          exclusive
          size="small"
          value={mode}
          onChange={(_, v) => {
            if (!v) return;
            setMode(v);
            reset();
          }}
          sx={{ mb: 2, "& .MuiToggleButton-root": { textTransform: "none", px: 2 } }}
        >
          <ToggleButton value="one">One SKU</ToggleButton>
          <ToggleButton value="list" data-testid="sku-mode-list">
            A list
          </ToggleButton>
        </ToggleButtonGroup>
        {mode === "one" ? (
          <Box
            component="form"
            onSubmit={(e) => {
              e.preventDefault();
              check();
            }}
            sx={{ display: "flex", gap: 1.5, flexWrap: "wrap", alignItems: "flex-start" }}
          >
            <TextField
              label="Old SKU"
              value={one.from}
              onChange={(e) => {
                setOne({ ...one, from: e.target.value });
                reset();
              }}
              size="small"
              autoFocus
              sx={{ flex: "1 1 220px" }}
              inputProps={{ "data-testid": "sku-from", style: mono, maxLength: 100 }}
            />
            <TextField
              label="New SKU"
              value={one.to}
              onChange={(e) => {
                setOne({ ...one, to: e.target.value.toUpperCase() });
                reset();
              }}
              size="small"
              sx={{ flex: "1 1 220px" }}
              inputProps={{ "data-testid": "sku-to", style: mono, maxLength: 60 }}
            />
            <Button type="submit" variant="outlined" disabled={!ready || checking} sx={{ height: 40, textTransform: "none" }} data-testid="sku-check">
              {checking ? "Checking…" : "Check"}
            </Button>
          </Box>
        ) : (
          <Box sx={{ display: "grid", gap: 1.5, justifyItems: "start" }}>
            <TextField
              label="One change per line: old SKU, new SKU"
              placeholder={"DIO-FR-US-00012, DIO-FR-SE-00012\nCHA-FR-SE-00102, CHA-FR-SE-00120"}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                reset();
              }}
              multiline
              fullWidth
              minRows={5}
              maxRows={16}
              inputProps={{ "data-testid": "sku-list", style: mono }}
            />
            <Button variant="outlined" disabled={!ready || checking} onClick={check} sx={{ height: 40, textTransform: "none" }} data-testid="sku-check">
              {checking ? "Checking…" : pairs.length ? `Check ${plural(pairs.length, "line")}` : "Check"}
            </Button>
          </Box>
        )}
        {(error || lineError) && (
          <Alert severity="error" sx={{ mt: 2 }} data-testid="sku-error">
            {(error || lineError)?.message}
          </Alert>
        )}
        {checked && mode === "list" && (
          <Box sx={{ overflowX: "auto", mt: 2 }}>
            <Table size="small" aria-label="The list" data-testid="sku-lines">
              <TableHead>
                <TableRow>
                  <TableCell>Change</TableCell>
                  <TableCell>Product</TableCell>
                  <TableCell align="right">Stock</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {checked.lines.map((l) => {
                  const g = groupOfLine(l.index);
                  const others = g >= 0 ? checked.groups[g].filter((i) => i !== l.index).map((i) => checked.lines[i].from) : [];
                  return (
                    <TableRow key={l.index} selected={g >= 0 && g === current}>
                      <TableCell>
                        <SkuArrow pair={l} size={13} />
                        {others.length > 0 && <Typography sx={{ fontSize: 12, color: "#64748b" }}>Together with {others.join(", ")}</Typography>}
                      </TableCell>
                      <TableCell>{l.product?.name || "—"}</TableCell>
                      <TableCell align="right">{l.product ? l.product.stock : "—"}</TableCell>
                      <TableCell sx={{ minWidth: 150 }}>
                        {l.error ? (
                          <Typography sx={{ fontSize: 13, color: "#b91c1c" }}>{l.error.message}</Typography>
                        ) : doneGroups.includes(g) ? (
                          <Chip size="small" color="success" label="Changed" />
                        ) : (
                          <Button size="small" disabled={g === current} onClick={() => setCurrent(g)} sx={{ textTransform: "none" }}>
                            {g === current ? "Open below" : "Open"}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Box>
        )}
      </Paper>

      {current !== null && groups[current] && (
        <GroupCard
          key={`${current}:${groups[current].map((p) => `${p.from}>${p.to}`).join("|")}`}
          pairs={groups[current]}
          orders={orders}
          reloadOrders={loadOrders}
          reason={reason}
          setReason={setReason}
          onDone={() => {
            setDoneGroups((d) => [...d, current]);
            invalidateProductsCache();
            loadPast();
          }}
        />
      )}
      {current !== null && doneGroups.includes(current) && (
        <Box>
          {next >= 0 ? (
            <Button variant="contained" disableElevation onClick={() => setCurrent(next)} sx={{ textTransform: "none" }} data-testid="sku-next">
              Next: {groups[next].map((p) => p.from).join(", ")}
            </Button>
          ) : (
            <Button variant="outlined" onClick={startOver} sx={{ textTransform: "none" }} data-testid="sku-again">
              Change another SKU
            </Button>
          )}
        </Box>
      )}

      <PastChanges past={past} />
    </Box>
  );
}
