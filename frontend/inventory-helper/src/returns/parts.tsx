// Returns: small shared pieces (labels, chips, the product picker, the decide and undo dialogs).
import { useEffect, useRef, useState } from "react";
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
  FormControlLabel,
  Radio,
  RadioGroup,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { returnsApi, toApiError, type ApiError, type Item, type Product } from "./api";
import { itemName, productLine } from "./logic";

export const ErrorNote = ({ error }: { error: ApiError | null }) => (error ? <Alert severity="error" sx={{ my: 1 }}>{error.message}</Alert> : null);

export const Thumb = ({ image, size = 48 }: { image: string | null | undefined; size?: number }) => (
  <Box sx={{ width: size, height: size, flexShrink: 0, borderRadius: 1, bgcolor: "grey.100", overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" }}>
    {image ? <img src={String(image)} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : null}
  </Box>
);

const OUTCOME_COLOR: Record<string, "success" | "warning" | "error" | "info" | "default"> = {
  restocked: "success",
  held: "warning",
  thrown_away: "error",
  sent_to_market: "info",
  missing: "default",
};
export const OutcomeChip = ({ outcome, label }: { outcome: string; label: string }) => (
  <Chip size="small" color={OUTCOME_COLOR[outcome] || "default"} label={label} variant={outcome === "missing" ? "outlined" : "filled"} />
);
const STATUS_COLOR: Record<string, "warning" | "info" | "success"> = { waiting: "warning", open: "info", done: "success" };
export const StatusChip = ({ status, label }: { status: string; label: string }) => (
  <Chip size="small" color={STATUS_COLOR[status] || "default"} label={label} variant="outlined" />
);

/**
 * Scan a UPC or SKU, or type part of a name. One exact match is picked at once (a scan); otherwise the matches are
 * listed to choose from.
 */
export const ProductPicker = ({
  onPick,
  label = "Scan the item's UPC or SKU, or type its name",
  autoFocus = false,
  testId = "returns-product-search",
}: {
  onPick: (p: Product) => void;
  label?: string;
  autoFocus?: boolean;
  testId?: string;
}) => {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [matches, setMatches] = useState<Product[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const ref = useRef<HTMLInputElement | null>(null);

  const search = async () => {
    const text = q.trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      const r = await returnsApi.products({ q: text });
      if (r.exact && r.matches.length === 1) {
        onPick(r.matches[0]);
        setMatches(null);
        setQ("");
      } else setMatches(r.matches);
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
      setTimeout(() => ref.current?.focus(), 50);
    }
  };

  return (
    <Box>
      <Stack direction="row" spacing={1}>
        <TextField
          fullWidth
          size="small"
          label={label}
          value={q}
          autoFocus={autoFocus}
          inputRef={ref}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              search();
            }
          }}
          inputProps={{ "data-testid": testId }}
        />
        <Button variant="outlined" onClick={search} disabled={busy || !q.trim()}>
          {busy ? <CircularProgress size={18} /> : "Find"}
        </Button>
      </Stack>
      <ErrorNote error={error} />
      {matches && (
        <Box sx={{ mt: 1 }}>
          {matches.length === 0 ? (
            <Typography variant="body2" color="text.secondary">
              No product found for "{q}". Check the SKU, or describe the item instead.
            </Typography>
          ) : (
            <Stack spacing={0.5} sx={{ maxHeight: 280, overflowY: "auto" }}>
              {matches.map((p) => (
                <Box
                  key={p.sku}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    onPick(p);
                    setMatches(null);
                    setQ("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      onPick(p);
                      setMatches(null);
                      setQ("");
                    }
                  }}
                  sx={{ display: "flex", gap: 1, alignItems: "center", p: 0.75, borderRadius: 1, cursor: "pointer", border: 1, borderColor: "divider", "&:hover": { bgcolor: "action.hover" } }}
                >
                  <Thumb image={p.image} size={40} />
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" fontWeight={600} noWrap>
                      {productLine(p)}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {p.sku} · {p.quantity} in stock{p.location ? ` · ${p.location}` : ""}
                    </Typography>
                  </Box>
                </Box>
              ))}
            </Stack>
          )}
        </Box>
      )}
    </Box>
  );
};

/**
 * A lead decides a held item (RT-3): back into stock under its own SKU, under another SKU (e.g. the Unsealed one),
 * thrown away, or sent to market. Fewer than all of a line splits it; the rest stays on the shelf.
 */
export const DecideDialog = ({ item, onClose, onDone }: { item: Item | null; onClose: () => void; onDone: () => void }) => {
  const [choice, setChoice] = useState("restocked");
  const [quantity, setQuantity] = useState("1");
  const [note, setNote] = useState("");
  const [other, setOther] = useState<Product | null>(null);
  const [related, setRelated] = useState<Product[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (!item) return;
    setChoice(item.sku ? "restocked" : "other");
    setQuantity(String(item.quantity));
    setNote("");
    setOther(null);
    setError(null);
    setRelated([]);
    if (item.sku) {
      returnsApi
        .products({ relatedTo: item.sku })
        .then((r) => setRelated(r.related))
        .catch(() => setRelated([]));
    }
  }, [item]);

  if (!item) return null;
  const n = Number(quantity);
  const validQty = Number.isInteger(n) && n >= 1 && n <= item.quantity;
  const ready = validQty && (choice !== "other" || !!other) && (choice !== "restocked" || !!item.sku);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const outcome = choice === "other" ? "restocked" : choice;
      await returnsApi.decide(item.id, { outcome, sku: choice === "other" ? other?.sku : choice === "restocked" ? item.sku : null, quantity: n, note: note.trim() || null });
      onDone();
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>Decide: {itemName(item)}</DialogTitle>
      <DialogContent dividers>
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 2 }}>
          <Thumb image={item.image} />
          <Box>
            <Typography variant="body2" fontWeight={600}>
              {itemName(item)}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {item.sku || "No SKU"} · {item.conditionLabel} · {item.quantity} on the shelf
            </Typography>
          </Box>
        </Stack>
        <RadioGroup value={choice} onChange={(e) => setChoice(e.target.value)}>
          <FormControlLabel value="restocked" disabled={!item.sku} control={<Radio />} label={`Back into stock under its own SKU${item.sku ? ` (${item.sku})` : ""}`} />
          <FormControlLabel value="other" control={<Radio />} label="Back into stock under another SKU (e.g. the Unsealed one)" />
          <FormControlLabel value="thrown_away" control={<Radio />} label="Throw away" />
          <FormControlLabel value="sent_to_market" control={<Radio />} label="Send to market" />
        </RadioGroup>
        {choice === "other" && (
          <Box sx={{ mt: 1, pl: 4 }}>
            {other ? (
              <Alert severity="info" action={<Button size="small" onClick={() => setOther(null)}>Change</Button>}>
                {productLine(other)} · {other.sku}
              </Alert>
            ) : (
              <>
                {related.length > 0 && (
                  <Box sx={{ mb: 1 }}>
                    <Typography variant="caption" color="text.secondary">
                      Other versions of this product
                    </Typography>
                    <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", gap: 1, mt: 0.5 }}>
                      {related.map((p) => (
                        <Chip key={p.sku} label={`${p.condition || p.sku} · ${p.sku}`} onClick={() => setOther(p)} variant="outlined" />
                      ))}
                    </Stack>
                  </Box>
                )}
                <ProductPicker onPick={setOther} label="Find the SKU it goes back under" testId="returns-decide-sku" />
              </>
            )}
          </Box>
        )}
        <Stack direction="row" spacing={2} sx={{ mt: 2 }}>
          {item.quantity > 1 && (
            <TextField
              size="small"
              label={`How many (of ${item.quantity})`}
              value={quantity}
              onChange={(e) => setQuantity(e.target.value.replace(/\D/g, ""))}
              error={!validQty}
              sx={{ width: 160 }}
            />
          )}
          <TextField size="small" fullWidth label="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} inputProps={{ maxLength: 255 }} />
        </Stack>
        <ErrorNote error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={save} disabled={!ready || busy} data-testid="returns-decide-save">
          {busy ? <CircularProgress size={18} /> : "Save decision"}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

/** A lead puts a decided item back on the hold shelf; stock put back is taken out again. */
export const UndoDialog = ({ item, onClose, onDone }: { item: Item | null; onClose: () => void; onDone: () => void }) => {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useEffect(() => {
    setReason("");
    setError(null);
  }, [item]);
  if (!item) return null;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await returnsApi.undo(item.id, reason.trim());
      onDone();
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="xs">
      <DialogTitle>Undo: {itemName(item)}</DialogTitle>
      <DialogContent dividers>
        <Typography variant="body2" sx={{ mb: 2 }}>
          {item.outcome === "restocked"
            ? `${item.stockQuantity} will be taken back out of stock on ${item.stockSku}, and the item goes back on the hold shelf.`
            : "The item goes back on the hold shelf."}
        </Typography>
        <TextField fullWidth size="small" autoFocus label="Why? (required)" value={reason} onChange={(e) => setReason(e.target.value)} inputProps={{ maxLength: 255 }} />
        <ErrorNote error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" color="warning" onClick={save} disabled={!reason.trim() || busy}>
          {busy ? <CircularProgress size={18} /> : "Undo"}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
