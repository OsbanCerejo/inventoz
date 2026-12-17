// The shipping of an invoice, on its page (Dec 16): goods and shipping apart when the vendor's own bill has shipping,
// and the shipping done by others. On a shipper's bill: the invoices it is for.
import type { ReactNode } from "react";
import { Link as RouterLink } from "react-router-dom";
import { Box, Button, Link, Typography } from "@mui/material";
import { DataTable, StatusChip, formatCents, tokens, type Column, type Status } from "../../ui";
import { Panel } from "../../shared/Panel";
import { formatDate } from "../../shared/dates";
import { methodLabel } from "../format";
import type { ShippingByOther, ShippingFor, ShippingOnBill } from "../types";

const paidStatus = (amountCents: number, paidCents: number): Status =>
  paidCents >= amountCents ? { tone: "ok", label: "Paid" } : paidCents > 0 ? { tone: "info", label: "Partly paid" } : { tone: "warn", label: "Unpaid" };

interface Part {
  label: "Goods" | "Shipping";
  amountCents: number;
  paidCents: number;
  openCents: number;
}

/** The vendor's own bill: its goods and its shipping, each with what is paid and open. */
export function GoodsAndShippingPanel({ split }: { split: ShippingOnBill }) {
  const rows: Part[] = [
    { label: "Goods", amountCents: split.goodsCents, paidCents: split.goodsPaidCents, openCents: split.goodsOpenCents },
    { label: "Shipping", amountCents: split.shippingCents, paidCents: split.shippingPaidCents, openCents: split.shippingOpenCents },
  ];
  const columns: Column<Part>[] = [
    { key: "part", label: "", render: (r) => <Box sx={{ fontWeight: 600 }}>{r.label}</Box> },
    { key: "amount", label: "Amount", align: "right", render: (r) => formatCents(r.amountCents) },
    { key: "paid", label: "Paid", align: "right", render: (r) => formatCents(r.paidCents) },
    { key: "open", label: "Open", align: "right", render: (r) => formatCents(r.openCents) },
    { key: "status", label: "", render: (r) => <StatusChip {...paidStatus(r.amountCents, r.paidCents)} /> },
  ];
  return (
    <Panel title="Goods and shipping" flush>
      <Box sx={{ p: 1.5 }}>
        <DataTable caption="Goods and shipping" rows={rows} columns={columns} rowKey={(r) => r.label} maxHeight={240} />
      </Box>
    </Panel>
  );
}

/** "Zelle · Dec 16, 2026 · PAY-000412" for each payment, when it is to be paid, the note, and the other invoices. */
function ShipperDetails({ o }: { o: ShippingByOther }) {
  return (
    <Typography variant="caption" component="div" sx={{ color: tokens.color.muted }}>
      {o.payments.map((p) => (
        <div key={p.transactionId}>
          {p.method ? `${methodLabel(p.method)} · ` : ""}
          {formatDate(p.date)}
          {" · "}
          <Link component={RouterLink} to={`/purchasing/payments/${p.transactionId}`} underline="hover">
            {p.number}
          </Link>
        </div>
      ))}
      {o.openCents > 0 && o.dueDate && <Box sx={{ color: o.overdue ? tokens.tone.bad.fg : undefined }}>Pay by {formatDate(o.dueDate)}</Box>}
      {o.note && <Box sx={{ overflowWrap: "anywhere" }}>{o.note}</Box>}
      {o.otherInvoices.length > 0 && (
        <div>
          {formatCents(o.totalCents)} in all, also for <InvoiceLinks items={o.otherInvoices} />
        </div>
      )}
    </Typography>
  );
}

/** The invoices a shipper's bill is for, with their parts when asked; one under the other, or in a line. */
export const InvoiceLinks = ({ items, amounts = false, stacked = false }: { items: ShippingFor[]; amounts?: boolean; stacked?: boolean }) => (
  <>
    {items.map((f, n) => (
      <Box component="span" key={f.invoiceId} sx={stacked ? { display: "block" } : undefined}>
        {n > 0 && !stacked && ", "}
        <Link component={RouterLink} to={`/purchasing/invoices/${f.invoiceId}`} underline="hover">
          {f.invoiceNumber}
        </Link>
        {amounts && ` (${formatCents(f.amountCents)})`}
      </Box>
    ))}
  </>
);

/** Shipping by others. `payOf` and `removeOf` give the button's action, or null when this person has none. */
export function ShippingPanel({
  items,
  actions,
  payOf,
  removeOf,
}: {
  items: ShippingByOther[];
  /** The buttons that add or link shipping. */
  actions?: ReactNode;
  payOf: (o: ShippingByOther) => (() => void) | null;
  removeOf: (o: ShippingByOther) => (() => void) | null;
}) {
  const columns: Column<ShippingByOther>[] = [
    {
      key: "who",
      label: "Who shipped it",
      render: (o) => (
        <Box sx={{ minWidth: 160 }}>
          <Link component={RouterLink} to={`/purchasing/shipping/${o.billId}`} underline="hover" sx={{ fontWeight: 600 }}>
            {o.vendorName}
          </Link>
          <Typography variant="caption" component="div" sx={{ color: tokens.color.muted }}>
            {o.billNumber}
          </Typography>
          <ShipperDetails o={o} />
        </Box>
      ),
    },
    { key: "amount", label: "Amount", align: "right", render: (o) => formatCents(o.shareCents) },
    { key: "paid", label: "Paid", align: "right", render: (o) => formatCents(o.sharePaidCents) },
    { key: "status", label: "", render: (o) => <StatusChip {...paidStatus(o.shareCents, o.sharePaidCents)} /> },
    {
      key: "act",
      label: "",
      render: (o) => {
        const pay = o.payableNowCents > 0 ? payOf(o) : null;
        const remove = removeOf(o);
        return (
          <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
            {pay && (
              <Button size="small" onClick={pay} aria-label={`Pay ${o.vendorName}`}>
                Pay {formatCents(o.payableNowCents)}
              </Button>
            )}
            {remove && (
              <Button size="small" color="error" onClick={remove} aria-label={`Remove shipping by ${o.vendorName}`}>
                Remove
              </Button>
            )}
          </Box>
        );
      },
    },
  ];
  return (
    <Panel title="Shipping" actions={actions} flush>
      <Box sx={{ p: 1.5 }}>
        <DataTable caption="Shipping" rows={items} columns={columns} rowKey={(o) => o.billId} maxHeight={320} />
      </Box>
    </Panel>
  );
}

/** On a shipper's bill: "Shipping for invoice HP-1 ($63.00), HP-2 ($62.00)", or that it isn't linked to any. */
export function ShippingForLine({ items }: { items: ShippingFor[] }) {
  if (!items.length) return <>Not linked to an invoice</>;
  return (
    <>
      Shipping for {items.length === 1 ? "invoice" : "invoices"} <InvoiceLinks items={items} amounts={items.length > 1} />
    </>
  );
}
