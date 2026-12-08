// The receiving page's panels: the stock choice, counting one line, and adding items found later. Each shows the
// server's refusal in words and keeps what was typed.
import { useState } from "react";
import { Box, Button, FormControlLabel, IconButton, Radio, RadioGroup, TextField, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import { SideDrawer, formatCents, toCents, tokens } from "../ui";
import { toApiError, type ApiError } from "../http";
import { SaveError } from "../shared/states";
import { SelectField } from "../shared/fields";
import { useOpenReset } from "../shared/useOpenReset";
import { LedgerActionDrawer } from "../ledger/drawers/LedgerActionDrawer";
import { receivingApi, type LaterItemInput, type ReceivingLine, type ReceivingView } from "./receivingApi";
import { REASONS, differenceText, parseCount } from "./format";

/** Start receiving, or change the stock choice while nothing is received. */
export function StartDrawer({
  open,
  view,
  onClose,
  onSaved,
}: {
  open: boolean;
  view: ReceivingView;
  onClose: () => void;
  onSaved: (view: ReceivingView) => void;
}) {
  const [choice, setChoice] = useState<"stock" | "record">("stock");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setChoice(view.invoice.recordOnly ? "record" : "stock");
    setBusy(false);
    setError(null);
  });
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await receivingApi.start(view.invoice.invoiceId, choice === "record"));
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
      title={view.started ? "Stock choice" : "Start receiving"}
      subtitle={`Invoice ${view.invoice.invoiceNumber}`}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={busy} onClick={submit}>
          {busy ? "Working…" : view.started ? "Save" : "Start receiving"}
        </Button>
      }
    >
      <SaveError error={error} />
      <Typography variant="body2" sx={{ mb: 1.5 }}>
        When the counted lines are received, should their quantities go into stock? This can change until the first line is received.
      </Typography>
      <RadioGroup value={choice} onChange={(e) => setChoice(e.target.value as "stock" | "record")} aria-label="Stock choice">
        <FormControlLabel value="stock" control={<Radio />} label="Add to stock (the usual choice)" />
        <Typography variant="caption" sx={{ color: tokens.color.muted, ml: 4, mt: -0.5, mb: 1 }}>
          Received quantities are added to stock. Items added later are the exception: they are received without stock.
        </Typography>
        <FormControlLabel value="record" control={<Radio />} label="Record only" />
        <Typography variant="caption" sx={{ color: tokens.color.muted, ml: 4, mt: -0.5 }}>
          The receipt, prices and history are recorded; stock doesn&apos;t change. For an old invoice whose items are already counted in stock.
        </Typography>
      </RadioGroup>
    </SideDrawer>
  );
}

/** Count one line: what arrived, and why when it differs from the invoice. */
export function CountDrawer({
  line,
  invoiceId,
  onClose,
  onSaved,
}: {
  line: ReceivingLine | null;
  invoiceId: number;
  onClose: () => void;
  onSaved: (view: ReceivingView) => void;
}) {
  const open = line !== null;
  const [qty, setQty] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setQty(line?.countedQty === null || line?.countedQty === undefined ? "" : String(line.countedQty));
    setReason(line?.reason ?? "");
    setBusy(false);
    setError(null);
  });
  const count = parseCount(qty);
  const differs = line !== null && count !== null && count !== line.expectedQty;
  const typedBad = qty.trim() !== "" && count === null;
  const submit = async () => {
    if (!line?.rowId) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await receivingApi.count(invoiceId, line.rowId, count ?? qty, differs ? reason || null : null));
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
      title={line?.countedQty !== null && line?.countedQty !== undefined ? "Count again" : "Count"}
      subtitle={line ? `${line.sku}${line.label ? ` (${line.label})` : ""} · ${line.expectedQty} on the invoice` : undefined}
      dirty={!busy && line !== null && (qty !== (line.countedQty === null ? "" : String(line.countedQty)) || reason !== (line.reason ?? ""))}
      onClose={onClose}
      width={440}
      actions={
        <Button variant="contained" disabled={busy || count === null || (differs && !reason)} onClick={submit}>
          {busy ? "Saving…" : "Save count"}
        </Button>
      }
    >
      <SaveError error={error} />
      {line?.itemName && (
        <Typography variant="body2" sx={{ color: tokens.color.muted, mb: 2 }}>
          {line.itemName}
        </Typography>
      )}
      <Box sx={{ display: "grid", gap: 2 }}>
        <Box sx={{ display: "flex", gap: 1, alignItems: "flex-start" }}>
          <TextField
            label="Quantity that arrived"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            size="small"
            autoFocus
            inputProps={{ inputMode: "numeric" }}
            error={typedBad || error?.field === "actualQty"}
            helperText={typedBad ? "A whole number, 0 or more." : differs ? `${differenceText(count! - (line?.expectedQty ?? 0))} compared with the invoice` : " "}
            sx={{ flex: 1 }}
          />
          {line && (
            <Button size="small" sx={{ mt: 0.5 }} onClick={() => setQty(String(line.expectedQty))}>
              Same as invoice
            </Button>
          )}
        </Box>
        {differs && (
          <SelectField
            label="Why it differs"
            required
            value={reason}
            onChange={setReason}
            options={REASONS}
            emptyLabel="Choose a reason"
            error={error?.field === "mismatchReason"}
            helperText="Kept with the line and shown in Differences."
          />
        )}
      </Box>
    </SideDrawer>
  );
}

interface DraftItem {
  key: number;
  sku: string;
  qty: string;
  price: string;
}

let nextKey = 1;
const blank = (): DraftItem => ({ key: nextKey++, sku: "", qty: "", price: "" });

/** Items found after receiving that weren't on the invoice: they become lines added later, received without stock. */
export function ItemsLaterDrawer({
  open,
  view,
  onClose,
  onSaved,
}: {
  open: boolean;
  view: ReceivingView;
  onClose: () => void;
  onSaved: (view: ReceivingView) => void;
}) {
  const [items, setItems] = useState<DraftItem[]>([blank()]);
  useOpenReset(open, () => setItems([blank()]));
  const set = (key: number, changes: Partial<DraftItem>) => setItems((all) => all.map((i) => (i.key === key ? { ...i, ...changes } : i)));
  const parsed = items.map((i) => ({ sku: i.sku.trim(), quantity: parseCount(i.qty), unitPriceCents: i.price.trim() === "" ? null : toCents(i.price) }));
  const valid = parsed.length > 0 && parsed.every((p) => p.sku && p.quantity !== null && p.quantity > 0 && p.unitPriceCents !== null && p.unitPriceCents >= 0);
  const dirty = items.some((i) => i.sku || i.qty || i.price);
  return (
    <LedgerActionDrawer
      open={open}
      title="Add items found later"
      subtitle={`Invoice ${view.invoice.invoiceNumber}`}
      description={
        <>
          For items that arrived with this shipment but weren&apos;t on the invoice. Each becomes an invoice line marked &quot;added later&quot;, to count
          and receive here. They are received without adding stock; once you&apos;ve checked they were never counted, add their stock on the invoice page.
        </>
      }
      confirmLabel="Add items"
      writeType={null}
      dirty={dirty}
      canConfirm={valid}
      onClose={onClose}
      onConfirm={async (_reason, key) => {
        const body: LaterItemInput[] = parsed.map((p) => ({ sku: p.sku, quantity: p.quantity as number, unitPriceCents: p.unitPriceCents as number }));
        onSaved(await receivingApi.addItemsLater(view.invoice.invoiceId, key, body));
      }}
    >
      <Box sx={{ display: "grid", gap: 1.5 }} role="list" aria-label="Items found later">
        {items.map((i, n) => {
          const p = parsed[n];
          const qtyBad = i.qty.trim() !== "" && !(p.quantity !== null && p.quantity > 0);
          const priceBad = i.price.trim() !== "" && (p.unitPriceCents === null || p.unitPriceCents < 0);
          return (
            <Box key={i.key} role="listitem" sx={{ display: "grid", gridTemplateColumns: { xs: "1fr 1fr auto", sm: "2fr 1fr 1fr auto" }, gap: 1, alignItems: "flex-start" }}>
              <TextField
                label="SKU"
                size="small"
                value={i.sku}
                onChange={(e) => set(i.key, { sku: e.target.value })}
                sx={{ gridColumn: { xs: "1 / -1", sm: "auto" } }}
                helperText=" "
              />
              <TextField
                label="Quantity"
                size="small"
                value={i.qty}
                onChange={(e) => set(i.key, { qty: e.target.value })}
                inputProps={{ inputMode: "numeric" }}
                error={qtyBad}
                helperText={qtyBad ? "1 or more" : " "}
              />
              <TextField
                label="Unit price"
                size="small"
                value={i.price}
                onChange={(e) => set(i.key, { price: e.target.value })}
                inputProps={{ inputMode: "decimal" }}
                error={priceBad}
                helperText={priceBad ? "Like 12.50" : p.unitPriceCents !== null ? formatCents(p.unitPriceCents) : " "}
              />
              <IconButton aria-label={`Remove item ${n + 1}`} disabled={items.length === 1} onClick={() => setItems((all) => all.filter((x) => x.key !== i.key))} sx={{ mt: 0.5 }}>
                <DeleteOutlineIcon />
              </IconButton>
            </Box>
          );
        })}
      </Box>
      <Button startIcon={<AddIcon />} size="small" onClick={() => setItems((all) => [...all, blank()])} sx={{ justifySelf: "start" }}>
        Another item
      </Button>
    </LedgerActionDrawer>
  );
}
