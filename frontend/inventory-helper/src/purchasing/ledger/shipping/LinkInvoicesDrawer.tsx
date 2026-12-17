// Linking a shipping invoice to the invoices it shipped (Dec 17), from either side:
// - on the shipping invoice: "Link invoices" adds, changes or takes off the invoices;
// - on a vendor's invoice: "Link a shipping invoice" chooses the shipping invoice first, then adds this invoice to it.
// The parts always add up to the whole amount, and no link at all is fine.
import { useEffect, useState } from "react";
import { Autocomplete, Box, TextField, Typography } from "@mui/material";
import { formatCents, tokens } from "../../ui";
import { formatDate } from "../../shared/dates";
import { centsToInput } from "../../shared/parse";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { LedgerActionDrawer } from "../drawers/LedgerActionDrawer";
import type { ShippingFor } from "../types";
import { InvoicePicker, type PickedInvoice } from "./InvoicePicker";
import { PartsEditor } from "./PartsEditor";
import { sharesOf } from "./split";

export interface ShippingBill {
  billId: number;
  billNumber: string;
  vendorName: string | null;
  totalCents: number;
  /** The invoices it is linked to now. */
  links: ShippingFor[];
}

type BillOption = ShippingBill & { orderDate: string | null };
const linkWords = (links: ShippingFor[]): string => (links.length ? `For ${links.map((l) => l.invoiceNumber).join(", ")}` : "Not linked yet");

/** The shipping invoices this invoice isn't on yet, the ones linked to nothing first. */
function BillPicker({ open, invoiceId, value, onChange }: { open: boolean; invoiceId: number; value: ShippingBill | null; onChange: (b: ShippingBill | null) => void }) {
  const [input, setInput] = useState("");
  const [options, setOptions] = useState<BillOption[]>([]);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const q = value && input === value.billNumber ? "" : input.trim();
    const t = window.setTimeout(async () => {
      try {
        const res = await ledgerApi.invoices({ q: q || undefined, shipping: "only", sort: "orderDate", direction: "desc", pageSize: 50 });
        const found = res.items
          .filter((i) => !(i.shippingFor ?? []).some((f) => f.invoiceId === invoiceId))
          .map((i) => ({ billId: i.invoiceId, billNumber: i.invoiceNumber, vendorName: i.vendorName, totalCents: i.totalCents, links: i.shippingFor ?? [], orderDate: i.orderDate }));
        if (alive) setOptions([...found.filter((b) => !b.links.length), ...found.filter((b) => b.links.length)]);
      } catch {
        if (alive) setOptions([]);
      }
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [open, input, invoiceId, value]);
  return (
    <Autocomplete<ShippingBill | BillOption>
      value={value}
      onChange={(_, b) => onChange(b)}
      inputValue={input}
      onInputChange={(_, v) => setInput(v)}
      options={options}
      getOptionLabel={(b) => b.billNumber}
      isOptionEqualToValue={(a, b) => a.billId === b.billId}
      filterOptions={(x) => x}
      renderOption={(props, b) => (
        <li {...props} key={b.billId}>
          <Box sx={{ width: "100%" }}>
            <Box sx={{ display: "flex", justifyContent: "space-between", gap: 1 }}>
              <span>{b.billNumber}</span>
              <span>{formatCents(b.totalCents)}</span>
            </Box>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {[b.vendorName, "orderDate" in b && b.orderDate ? formatDate(b.orderDate) : null, linkWords(b.links)].filter(Boolean).join(" · ")}
            </Typography>
          </Box>
        </li>
      )}
      noOptionsText="No matching shipping invoice"
      size="small"
      renderInput={(params) => (
        <TextField {...params} label="Shipping invoice" required helperText={value ? [value.vendorName, formatCents(value.totalCents)].filter(Boolean).join(" · ") : undefined} />
      )}
    />
  );
}

export function LinkInvoicesDrawer({
  open,
  bill,
  invoice = null,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** The shipping invoice; null when it is chosen here, from a vendor's invoice. */
  bill: ShippingBill | null;
  /** The vendor's invoice to add. */
  invoice?: PickedInvoice | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [chosen, setChosen] = useState<ShippingBill | null>(null);
  const [picked, setPicked] = useState<PickedInvoice[]>([]);
  const [typed, setTyped] = useState<Record<number, string>>({});
  const [changed, setChanged] = useState(false);
  const begin = (b: ShippingBill | null) => {
    setChosen(b);
    setPicked([...(b?.links ?? []).map(({ invoiceId, invoiceNumber, vendorName }) => ({ invoiceId, invoiceNumber, vendorName })), ...(b && invoice ? [invoice] : [])]);
    // As they are saved; with one more invoice the amount is split evenly again.
    setTyped(b && !invoice ? Object.fromEntries(b.links.map((l) => [l.invoiceId, centsToInput(l.amountCents)])) : {});
  };
  useOpenReset(open, () => {
    begin(bill);
    setChanged(false);
  });
  const setInvoices = (list: PickedInvoice[]) => {
    setPicked(list);
    setTyped({});
    setChanged(true);
  };
  const split = sharesOf(chosen?.totalCents ?? null, picked.map((i) => i.invoiceId), picked.length > 1 ? typed : {});

  return (
    <LedgerActionDrawer
      open={open}
      title={invoice ? "Link a shipping invoice" : "Link invoices"}
      subtitle={invoice ? `Invoice ${invoice.invoiceNumber}` : bill ? `Shipping invoice ${bill.billNumber}, ${formatCents(bill.totalCents)}` : undefined}
      confirmLabel={invoice ? "Link" : "Save"}
      writeType={null}
      dirty={changed}
      canConfirm={chosen !== null && changed && !split.problem}
      onClose={onClose}
      onConfirm={async (_, key) => {
        if (!chosen) return;
        await ledgerApi.linkShipping(chosen.billId, key, {
          shares: split.shares.map((s) => ({ invoiceId: s.invoiceId, amountCents: s.amountCents ?? 0 })),
          was: chosen.links.map((l) => ({ invoiceId: l.invoiceId, amountCents: l.amountCents })),
        });
        onSaved();
      }}
    >
      {invoice && (
        <BillPicker
          open={open}
          invoiceId={invoice.invoiceId}
          value={chosen}
          onChange={(b) => {
            begin(b);
            setChanged(b !== null);
          }}
        />
      )}
      {!invoice && <InvoicePicker label="Add an invoice it shipped" exclude={picked.map((i) => i.invoiceId)} onPick={(i) => setInvoices([...picked, i])} />}
      {picked.length > 0 && (
        <PartsEditor
          invoices={picked}
          shares={split.shares}
          typed={picked.length > 1 ? typed : {}}
          problem={split.problem}
          keep={invoice?.invoiceId}
          onType={(id, v) => {
            setTyped((t) => ({ ...t, [id]: v }));
            setChanged(true);
          }}
          onRemove={(id) => setInvoices(picked.filter((i) => i.invoiceId !== id))}
        />
      )}
    </LedgerActionDrawer>
  );
}
