// "Add shipping" (Dec 16): shipping by someone other than the invoice's vendor, paid already (Zelle, cash...) or to pay
// later. One charge can be for several invoices: the amount is divided in whole dollars and each part can be changed.
import { useState } from "react";
import { Alert, AlertTitle, Box, Button, FormControlLabel, IconButton, Radio, RadioGroup, Typography } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import { SideDrawer, tokens } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { usePurchasingAccess } from "../../context";
import { ledgerApi } from "../ledgerApi";
import { METHODS } from "../format";
import { useWrite } from "../useWrite";
import { WriteError } from "../LedgerNotice";
import { ShipperPicker, type Shipper } from "./ShipperPicker";
import { InvoicePicker, type PickedInvoice } from "./InvoicePicker";
import { sharesOf } from "./split";

const DEFAULT_METHOD = "zelle";

export function AddShippingDrawer({ open, invoice, canPay, onClose, onSaved }: { open: boolean; invoice: PickedInvoice; canPay: boolean; onClose: () => void; onSaved: () => void }) {
  const access = usePurchasingAccess();
  const form = useWrite(open, null);
  const [shipper, setShipper] = useState<Shipper | null>(null);
  const [amount, setAmount] = useState("");
  const [paid, setPaid] = useState(canPay);
  const [paidOn, setPaidOn] = useState(todayIso());
  const [payBy, setPayBy] = useState("");
  const [method, setMethod] = useState(DEFAULT_METHOD);
  const [note, setNote] = useState("");
  const [others, setOthers] = useState<PickedInvoice[]>([]);
  const [typed, setTyped] = useState<Record<number, string>>({});
  useOpenReset(open, () => {
    setShipper(null);
    setAmount("");
    setPaid(canPay);
    setPaidOn(todayIso());
    setPayBy("");
    setMethod(DEFAULT_METHOD);
    setNote("");
    setOthers([]);
    setTyped({});
  });

  const cents = centsOf(amount);
  const total = typeof cents === "number" && cents > 0 ? cents : null;
  const invoices = [invoice, ...others];
  const split = sharesOf(total, invoices.map((i) => i.invoiceId), others.length ? typed : {});
  const ready = shipper !== null && total !== null && !(paid && !paidOn) && !split.problem;
  const dirty = shipper !== null || amount !== "" || note !== "" || payBy !== "" || others.length > 0;

  const save = async (chosen: Shipper | null = shipper, confirmNewVendor = false) => {
    if (!chosen || total === null) return;
    const ok = await form.run((key) =>
      ledgerApi.addShipping(key, {
        ...(chosen.id ? { vendorId: chosen.id } : { newVendorName: chosen.name, ...(confirmNewVendor ? { confirmNewVendor: true } : {}) }),
        amountCents: total,
        shares: split.shares.map((s) => ({ invoiceId: s.invoiceId, amountCents: s.amountCents ?? 0 })),
        ...(paid ? { paid: { date: paidOn, method } } : payBy ? { dueDate: payBy } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      })
    );
    if (ok) {
      onSaved();
      onClose();
    }
  };
  const pick = (s: Shipper | null) => {
    setShipper(s);
    form.setError(null);
    if (s?.lastMethod) setMethod(s.lastMethod);
  };
  const removeOther = (id: number) => {
    setOthers((all) => all.filter((x) => x.invoiceId !== id));
    setTyped((t) => Object.fromEntries(Object.entries(t).filter(([k]) => Number(k) !== id)));
  };
  const similar = form.error?.code === "possible_duplicate" ? ((form.error.body.possibleDuplicates as Array<{ id: number; name: string; vendorCode: string }> | undefined) ?? []) : [];

  return (
    <SideDrawer
      open={open}
      title="Add shipping"
      subtitle={`Invoice ${invoice.invoiceNumber}`}
      dirty={dirty && !form.busy}
      onClose={onClose}
      width={520}
      actions={
        <Button variant="contained" disabled={form.busy || !ready} onClick={() => save()}>
          {form.busy ? "Saving…" : "Save shipping"}
        </Button>
      }
    >
      {similar.length > 0 ? (
        <Alert severity="warning" sx={{ mb: 2 }} role="alert">
          <AlertTitle>A similar name is on file</AlertTitle>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
            {similar.map((v) => (
              <Button
                key={v.id}
                size="small"
                variant="outlined"
                color="inherit"
                disabled={form.busy}
                onClick={() => {
                  const chosen = { id: v.id, name: v.name, vendorCode: v.vendorCode };
                  pick(chosen);
                  save(chosen);
                }}
              >
                Use {v.name}
              </Button>
            ))}
            <Button size="small" color="inherit" disabled={form.busy} onClick={() => save(shipper, true)}>
              Add {shipper?.name} anyway
            </Button>
          </Box>
        </Alert>
      ) : (
        <WriteError error={form.error} writeType={null} />
      )}
      <FormGrid>
        <Box className="span">
          <ShipperPicker open={open} value={shipper} onChange={pick} canAdd={access.can("vendors", "create")} />
        </Box>
        <MoneyInput label="Amount" required value={amount} onChange={setAmount} />
        <RadioGroup row aria-label="Paid or to pay" value={paid ? "paid" : "later"} onChange={(e) => setPaid(e.target.value === "paid")}>
          <FormControlLabel value="paid" control={<Radio size="small" />} label="Paid already" disabled={!canPay} />
          <FormControlLabel value="later" control={<Radio size="small" />} label="Pay later" />
        </RadioGroup>
        {paid ? (
          <>
            <DateInput label="Paid on" required value={paidOn} onChange={setPaidOn} inputProps={{ max: todayIso() }} />
            <SelectField label="Method" value={method} onChange={setMethod} options={METHODS} />
          </>
        ) : (
          <DateInput label="Pay by (optional)" value={payBy} onChange={setPayBy} />
        )}
        <Box className="span">
          <TextInput label="Note (optional)" value={note} onChange={setNote} inputProps={{ maxLength: 500 }} />
        </Box>
        <Box className="span">
          <InvoicePicker exclude={invoices.map((i) => i.invoiceId)} onPick={(i) => setOthers((all) => [...all, i])} />
        </Box>
      </FormGrid>
      {others.length > 0 && (
        <Box sx={{ display: "grid", gap: 1, mt: 2 }} role="group" aria-label="Part for each invoice">
          {invoices.map((i, n) => (
            <Box key={i.invoiceId} sx={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 150px 34px", gap: 1, alignItems: "start" }}>
              <Box sx={{ pt: 0.5 }}>
                <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: "anywhere" }}>
                  {i.invoiceNumber}
                </Typography>
                <Typography variant="caption" sx={{ color: tokens.color.muted }}>
                  {i.vendorName ?? "No vendor"}
                </Typography>
              </Box>
              <MoneyInput
                label="Part"
                value={typed[i.invoiceId] ?? centsToInput(split.shares[n].amountCents)}
                onChange={(v) => setTyped((t) => ({ ...t, [i.invoiceId]: v }))}
                inputProps={{ "aria-label": `Part for ${i.invoiceNumber}` }}
              />
              {n > 0 && (
                <IconButton size="small" aria-label={`Remove ${i.invoiceNumber}`} onClick={() => removeOther(i.invoiceId)}>
                  <CloseIcon fontSize="small" />
                </IconButton>
              )}
            </Box>
          ))}
          {split.problem && (
            <Typography variant="body2" role="alert" sx={{ color: tokens.tone.bad.fg }}>
              {split.problem}
            </Typography>
          )}
        </Box>
      )}
    </SideDrawer>
  );
}
