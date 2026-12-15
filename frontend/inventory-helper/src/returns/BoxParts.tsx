// Returns: the pieces of one box screen (details form, adding an item, the items table with decide, undo and remove).
import { useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { returnsApi, toApiError, type ApiError, type Item, type Meta, type PackageInput, type Product, type ReturnDetail } from "./api";
import { DecideDialog, ErrorNote, OutcomeChip, ProductPicker, Thumb, UndoDialog } from "./parts";
import { fmtDateTime, itemName, productLine } from "./logic";

/** The fields staff fill in about where a return came from (RT-4: the channel is required, the rest optional). */
export const PackageFields = ({ meta, value, onChange, error }: { meta: Meta; value: PackageInput; onChange: (v: PackageInput) => void; error: ApiError | null }) => {
  const set = (k: keyof PackageInput) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <Stack spacing={1.5}>
      <TextField
        select
        size="small"
        label="Channel (required)"
        value={value.channel || ""}
        onChange={set("channel")}
        error={error?.field === "channel"}
        inputProps={{ "data-testid": "returns-channel" }}
      >
        {meta.channels.map((c) => (
          <MenuItem key={c.code} value={c.code}>
            {c.label}
          </MenuItem>
        ))}
      </TextField>
      <Stack direction={{ xs: "column", sm: "row" }} spacing={1.5}>
        <TextField size="small" fullWidth label="Order number (optional)" value={value.orderNumber || ""} onChange={set("orderNumber")} inputProps={{ maxLength: 100 }} />
        <TextField size="small" fullWidth label="Buyer (optional)" value={value.buyer || ""} onChange={set("buyer")} inputProps={{ maxLength: 150 }} />
      </Stack>
      <TextField size="small" label="Customer's reason, if on the paperwork (optional)" value={value.customerReason || ""} onChange={set("customerReason")} inputProps={{ maxLength: 255 }} />
      <TextField
        size="small"
        multiline
        minRows={2}
        label={value.noTrackingReason === "other" ? "Notes (say why there is no tracking number)" : "Notes (optional)"}
        value={value.notes || ""}
        onChange={set("notes")}
        error={error?.field === "notes"}
        inputProps={{ maxLength: 2000 }}
      />
    </Stack>
  );
};

export const EditDetailsDialog = ({ detail, meta, onClose, onSaved }: { detail: ReturnDetail; meta: Meta; onClose: () => void; onSaved: (d: ReturnDetail) => void }) => {
  const [value, setValue] = useState<PackageInput>({
    trackingNumber: detail.trackingNumber,
    noTrackingReason: detail.noTrackingReason,
    channel: detail.channel,
    orderNumber: detail.orderNumber,
    buyer: detail.buyer,
    customerReason: detail.customerReason,
    notes: detail.notes,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await returnsApi.update(detail.id, value));
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>Edit {detail.returnNumber}</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={1.5}>
          <TextField
            size="small"
            label="Tracking number"
            value={value.trackingNumber || ""}
            onChange={(e) => setValue({ ...value, trackingNumber: e.target.value })}
            error={error?.field === "trackingNumber"}
            helperText={value.trackingNumber ? "" : "Leave empty only if the box came without one"}
          />
          {!value.trackingNumber && (
            <TextField select size="small" label="Why there is no tracking number" value={value.noTrackingReason || ""} onChange={(e) => setValue({ ...value, noTrackingReason: e.target.value })}>
              {meta.noTrackingReasons.map((r) => (
                <MenuItem key={r.code} value={r.code}>
                  {r.label}
                </MenuItem>
              ))}
            </TextField>
          )}
          <PackageFields meta={meta} value={value} onChange={setValue} error={error} />
        </Stack>
        <ErrorNote error={error} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" onClick={save} disabled={busy || !value.channel}>
          {busy ? <CircularProgress size={18} /> : "Save"}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

/** Adding one product line: the item (scanned or described), how many, and its condition. */
export const AddItemPanel = ({ detail, meta, onAdded }: { detail: ReturnDetail; meta: Meta; onAdded: (d: ReturnDetail, message: string) => void }) => {
  const [product, setProduct] = useState<Product | null>(null);
  const [describe, setDescribe] = useState(false);
  const [description, setDescription] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [condition, setCondition] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const chosen = meta.conditions.find((c) => c.code === condition) || null;
  const n = Number(quantity);
  const qtyOk = Number.isInteger(n) && n >= 1 && n <= 500;
  const itemOk = product ? true : describe && description.trim().length > 0 && !!chosen && !chosen.needsSku;
  const ready = !!chosen && qtyOk && itemOk;

  const reset = () => {
    setProduct(null);
    setDescribe(false);
    setDescription("");
    setQuantity("1");
    setCondition(null);
  };

  const save = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const d = await returnsApi.addItem(detail.id, { sku: product?.sku || null, description: describe ? description.trim() || null : null, quantity: n, condition: chosen.code });
      const what = product ? product.sku : description.trim();
      const message =
        chosen.goesTo === "restocked"
          ? `${n} × ${what} put back into stock.`
          : chosen.goesTo === "held"
            ? `${n} × ${what} goes on the hold shelf (write ${detail.returnNumber} on it).`
            : `${n} × ${what} recorded as missing.`;
      reset();
      onAdded(d, message);
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="subtitle1" fontWeight={700} sx={{ mb: 1 }}>
        Add what was in the box
      </Typography>
      {product ? (
        <Alert icon={false} severity="info" action={<Button size="small" onClick={() => setProduct(null)}>Change</Button>} sx={{ mb: 1.5 }}>
          <Stack direction="row" spacing={1.5} alignItems="center">
            <Thumb image={product.image} />
            <Box>
              <Typography variant="body2" fontWeight={700}>
                {productLine(product)}
              </Typography>
              <Typography variant="caption">
                {product.sku} · {product.quantity} in stock now{product.location ? ` · ${product.location}` : ""}
              </Typography>
            </Box>
          </Stack>
        </Alert>
      ) : describe ? (
        <Stack direction="row" spacing={1} sx={{ mb: 1.5 }}>
          <TextField fullWidth size="small" autoFocus label="Describe what came back" value={description} onChange={(e) => setDescription(e.target.value)} inputProps={{ maxLength: 255, "data-testid": "returns-describe" }} />
          <Button onClick={() => setDescribe(false)}>Scan instead</Button>
        </Stack>
      ) : (
        <Box sx={{ mb: 1.5 }}>
          <ProductPicker onPick={setProduct} autoFocus />
          <Button size="small" sx={{ mt: 0.5 }} onClick={() => setDescribe(true)}>
            Not one of our products, or nothing to scan? Describe it
          </Button>
        </Box>
      )}

      <Typography variant="body2" color="text.secondary" sx={{ mb: 0.5 }}>
        Condition
      </Typography>
      <ToggleButtonGroup exclusive value={condition} onChange={(_, v) => v && setCondition(v)} sx={{ flexWrap: "wrap", gap: 0.5, mb: 1 }}>
        {meta.conditions.map((c) => (
          <ToggleButton key={c.code} value={c.code} size="small" disabled={describe && !product && c.needsSku} data-testid={`returns-condition-${c.code}`} sx={{ border: "1px solid", borderColor: "divider", borderRadius: "6px !important" }}>
            {c.label}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      {chosen && (
        <Typography variant="body2" sx={{ mb: 1 }} color={chosen.goesTo === "restocked" ? "success.main" : "text.secondary"}>
          {chosen.goesTo === "restocked"
            ? "Sealed items go straight back into stock."
            : chosen.goesTo === "held"
              ? "Goes on the hold shelf for a lead to decide. Nothing changes in stock yet."
              : "Recorded as missing. Nothing goes into stock."}
        </Typography>
      )}
      <Stack direction="row" spacing={1.5} alignItems="center">
        <TextField size="small" label="How many" value={quantity} onChange={(e) => setQuantity(e.target.value.replace(/\D/g, ""))} error={!qtyOk} sx={{ width: 110 }} inputProps={{ "data-testid": "returns-quantity" }} />
        <Button variant="contained" onClick={save} disabled={!ready || busy} data-testid="returns-add-item">
          {busy ? <CircularProgress size={18} /> : "Add item"}
        </Button>
      </Stack>
      <ErrorNote error={error} />
    </Paper>
  );
};

export const ItemsTable = ({
  detail,
  canRemove,
  canDecide,
  onChanged,
}: {
  detail: ReturnDetail;
  canRemove: boolean;
  canDecide: boolean;
  onChanged: (d: ReturnDetail | null, message?: string) => void;
}) => {
  const [deciding, setDeciding] = useState<Item | null>(null);
  const [undoing, setUndoing] = useState<Item | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  const remove = async (item: Item) => {
    const extra = item.outcome === "restocked" ? ` Its ${item.stockQuantity} will be taken back out of stock.` : "";
    if (!window.confirm(`Remove ${item.quantity} × ${itemName(item)} from this return?${extra}`)) return;
    setBusyId(item.id);
    setError(null);
    try {
      onChanged(await returnsApi.removeItem(detail.id, item.id), "Item removed.");
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setBusyId(null);
    }
  };

  if (!detail.items.length) return <Typography color="text.secondary">Nothing added yet.</Typography>;
  return (
    <Box sx={{ overflowX: "auto" }}>
      <Table size="small" data-testid="returns-items">
        <TableHead>
          <TableRow>
            <TableCell />
            <TableCell>Item</TableCell>
            <TableCell align="right">Qty</TableCell>
            <TableCell>Condition</TableCell>
            <TableCell>Where it is now</TableCell>
            <TableCell />
          </TableRow>
        </TableHead>
        <TableBody>
          {detail.items.map((i) => (
            <TableRow key={i.id}>
              <TableCell width={56}>
                <Thumb image={i.image} size={40} />
              </TableCell>
              <TableCell>
                <Typography variant="body2" fontWeight={600}>
                  {itemName(i)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {i.sku || "No SKU"}
                  {i.description && i.productName ? ` · ${i.description}` : ""}
                </Typography>
              </TableCell>
              <TableCell align="right">{i.quantity}</TableCell>
              <TableCell>{i.conditionLabel}</TableCell>
              <TableCell>
                <OutcomeChip outcome={i.outcome} label={i.outcome === "restocked" && i.stockSku && i.stockSku !== i.sku ? `Back in stock as ${i.stockSku}` : i.outcomeLabel} />
                {i.decidedByName && (
                  <Typography variant="caption" display="block" color="text.secondary">
                    {i.decidedByName}, {fmtDateTime(i.decidedAt)}
                    {i.decisionNote ? ` · ${i.decisionNote}` : ""}
                  </Typography>
                )}
              </TableCell>
              <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>
                {canDecide && i.outcome === "held" && (
                  <Button size="small" variant="outlined" onClick={() => setDeciding(i)}>
                    Decide
                  </Button>
                )}
                {canDecide && ["restocked", "thrown_away", "sent_to_market"].includes(i.outcome) && (
                  <Button size="small" color="warning" onClick={() => setUndoing(i)}>
                    Undo
                  </Button>
                )}
                {canRemove && !i.decidedAt && detail.status !== "done" && (
                  <Button size="small" color="error" disabled={busyId === i.id} onClick={() => remove(i)}>
                    Remove
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <ErrorNote error={error} />
      <DecideDialog
        item={deciding}
        onClose={() => setDeciding(null)}
        onDone={() => {
          setDeciding(null);
          onChanged(null, "Decision saved.");
        }}
      />
      <UndoDialog
        item={undoing}
        onClose={() => setUndoing(null)}
        onDone={() => {
          setUndoing(null);
          onChanged(null, "Undone: the item is back on the hold shelf.");
        }}
      />
    </Box>
  );
};

