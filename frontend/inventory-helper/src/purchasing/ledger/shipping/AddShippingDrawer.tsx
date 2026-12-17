// Shipping by someone other than the invoice's vendor, paid already (Zelle, cash...) or to pay later: "Add shipping" on
// an invoice (Dec 16), and "New shipping invoice" in the Shipping tab (Dec 17), where linking it to invoices is optional.
// One charge can be for several invoices: the amount is divided in whole dollars and each part can be changed.
import { useState } from "react";
import { Alert, AlertTitle, Box, Button, FormControlLabel, Radio, RadioGroup } from "@mui/material";
import { SideDrawer } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf } from "../../shared/parse";
import { todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { usePurchasingAccess } from "../../context";
import { ledgerApi } from "../ledgerApi";
import { METHODS } from "../format";
import { useWrite } from "../useWrite";
import { WriteError } from "../LedgerNotice";
import { ShipperPicker, type Shipper } from "./ShipperPicker";
import { InvoicePicker, type PickedInvoice } from "./InvoicePicker";
import { PartsEditor } from "./PartsEditor";
import { sharesOf } from "./split";

const DEFAULT_METHOD = "zelle";

export function AddShippingDrawer({
  open,
  invoice,
  canPay,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** The invoice it is added on; null in the Shipping tab. */
  invoice: PickedInvoice | null;
  canPay: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const access = usePurchasingAccess();
  const form = useWrite(open, null);
  const [shipper, setShipper] = useState<Shipper | null>(null);
  const [number, setNumber] = useState("");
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
    setNumber("");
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
  const invoices = invoice ? [invoice, ...others] : others;
  const split = sharesOf(total, invoices.map((i) => i.invoiceId), invoices.length > 1 ? typed : {});
  const ready = shipper !== null && total !== null && !(paid && !paidOn) && !split.problem;
  const dirty = shipper !== null || number !== "" || amount !== "" || note !== "" || payBy !== "" || others.length > 0;

  const save = async (chosen: Shipper | null = shipper, confirmNewVendor = false) => {
    if (!chosen || total === null) return;
    const ok = await form.run((key) =>
      ledgerApi.addShipping(key, {
        ...(chosen.id ? { vendorId: chosen.id } : { newVendorName: chosen.name, ...(confirmNewVendor ? { confirmNewVendor: true } : {}) }),
        ...(number.trim() ? { invoiceNumber: number.trim() } : {}),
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
      title={invoice ? "Add shipping" : "New shipping invoice"}
      subtitle={invoice ? `Invoice ${invoice.invoiceNumber}` : undefined}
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
        <Box className="span">
          <TextInput label="Their invoice number (optional)" value={number} onChange={setNumber} inputProps={{ maxLength: 255 }} />
        </Box>
        <MoneyInput label="Amount" required value={amount} onChange={setAmount} />
        <RadioGroup row className="span" aria-label="Paid or to pay" value={paid ? "paid" : "later"} onChange={(e) => setPaid(e.target.value === "paid")}>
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
          <InvoicePicker
            label={invoice ? "Also for another invoice (optional)" : "Add an invoice it shipped (optional)"}
            exclude={invoices.map((i) => i.invoiceId)}
            onPick={(i) => setOthers((all) => [...all, i])}
          />
        </Box>
      </FormGrid>
      {others.length > 0 && (
        <Box sx={{ mt: 2 }}>
          <PartsEditor
            invoices={invoices}
            shares={split.shares}
            typed={typed}
            problem={split.problem}
            keep={invoice?.invoiceId}
            onType={(id, v) => setTyped((t) => ({ ...t, [id]: v }))}
            onRemove={removeOther}
          />
        </Box>
      )}
    </SideDrawer>
  );
}
