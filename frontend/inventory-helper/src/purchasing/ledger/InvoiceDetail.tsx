// One invoice in the ledger: its schedule (what is due when), what was applied to it, holds, and the Invoice
// Tracker's view for comparison. "Pay this invoice" opens the payment form for its payable amount. Once invoice
// entry is open in Purchasing (Release 4), the invoice is also edited, archived and restored here, and its files
// (invoice file, payment proofs) are kept here.
import { useCallback, useState } from "react";
import { Link as RouterLink, Navigate, useParams } from "react-router-dom";
import { Alert, Box, Button, FormControlLabel, Link, Radio, RadioGroup, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import EditIcon from "@mui/icons-material/Edit";
import { DataTable, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { OldRecordNote, OldTag } from "../shared/oldData";
import { ErrorState, LoadingState } from "../shared/states";
import { DetailList, Panel } from "../shared/Panel";
import { formatDate, formatLocalDate } from "../shared/dates";
import { ledgerApi } from "./ledgerApi";
import { BUCKET_LABELS, TERMS_SOURCE, TYPE_LABELS, bucketStatus, holdReasonLabel, invoiceStatus } from "./format";
import { termsText } from "../vendors/format";
import { NotMovedBanner } from "./LedgerNotice";
import { useAuthority } from "./authority";
import { PaymentDrawer } from "./drawers/PaymentDrawer";
import { MarkPaidDrawer } from "./drawers/MarkPaidDrawer";
import { MoveDrawer, type MoveSource } from "./drawers/MoveDrawer";
import { ApplicationStatus } from "./ApplicationStatus";
import { CreditDrawer } from "./drawers/CreditDrawer";
import { HoldDrawer, ScheduleDrawer } from "./drawers/InvoiceDrawers";
import { UnapplyDrawer } from "./drawers/TransactionDrawers";
import { LedgerActionDrawer } from "./drawers/LedgerActionDrawer";
import { VendorTermsDrawer } from "./drawers/VendorTermsDrawer";
import { ActionDrawer } from "../shared/ActionDrawer";
import { useEntryStatus } from "./entry/useEntryStatus";
import { InvoiceFormDrawer } from "./entry/InvoiceFormDrawer";
import { InvoiceFilesPanel } from "./entry/InvoiceFilesPanel";
import { entryApi } from "./entry/entryApi";
import { KeptDifferencesPanel, LaterItemsPanel, TotalChangedPanel } from "./TotalChange";
import { BillTotalAlert, BillTotalPanel } from "./BillTotal";
import { AddShippingDrawer } from "./shipping/AddShippingDrawer";
import { PayShippingDrawer } from "./shipping/PayShippingDrawer";
import { LinkInvoicesDrawer } from "./shipping/LinkInvoicesDrawer";
import { GoodsAndShippingPanel, ShippingForLine, ShippingPanel } from "./shipping/ShippingPanels";
import type { DueDateChoice, Hold, InvoiceApplication, InvoiceDetail as Detail, Obligation, ShippingByOther } from "./types";

/** The vendor's terms dates in words: "Dec 2, 2026", or "When received" for a line still waiting for a date. */
const termsDates = (c: DueDateChoice): string => c.termsDueDates.map((r) => (r.dueDate ? formatDate(r.dueDate) : r.dueNote || "No date yet")).join(", ");

/** A shipper's bill to take off: from a goods invoice's page, or from the bill's own page. */
interface ShippingToRemove {
  billId: number;
  vendorName: string;
  payments: Array<{ number: string; amountCents: number }>;
  /** Other invoices it is taken off too. */
  alsoOff: string[];
}

type Open = null | "pay" | "markPaid" | "addShipping" | "linkShipping" | "payShipping" | { payShipper: ShippingByOther } | { removeShipping: ShippingToRemove } | "credit" | "hold" | "schedule" | "vendorTerms" | "capture" | "basis" | "edit" | "archive" | "restore" | { release: Hold } | { unapply: InvoiceApplication } | { move: MoveSource };

/** The terms in the header. The server writes a fixed date as "Due 2027-01-07"; show it as dates read everywhere else. */
const termsLine = (d: Detail): string => (d.terms?.type === "fixed_date" ? termsText(d.terms) : d.termsLabel ?? "");

/** `section`: the tab it is opened in. A shipper's invoice opens in Shipping and any other in Invoices, whatever the link said. */
export default function InvoiceDetail({ isAdmin, section }: { isAdmin: boolean; section: "invoices" | "shipping" }) {
  const { invoiceId } = useParams();
  const id = Number(invoiceId);
  const access = usePurchasingAccess();
  const authority = useAuthority();
  const entry = useEntryStatus();
  const loader = useCallback(() => ledgerApi.invoice(id), [id]);
  const inv = useLoad(Number.isInteger(id) && id > 0 ? loader : null);
  const [open, setOpen] = useState<Open>(null);
  const [dueChoice, setDueChoice] = useState<"" | "typed" | "terms">("");
  const close = () => setOpen(null);

  const back = (
    <Button component={RouterLink} to={`/purchasing/${section}`} startIcon={<ArrowBackIcon />} size="small" sx={{ mb: 1 }}>
      {section === "shipping" ? "All shipping" : "All invoices"}
    </Button>
  );
  if (!Number.isInteger(id) || id <= 0) return <Box>{back}<Alert severity="warning">This invoice address isn't valid.</Alert></Box>;
  if (inv.error && !inv.data) {
    return (
      <Box>
        {back}
        <ErrorState error={inv.error} onRetry={inv.reload} title={inv.error.status === 404 ? "This invoice was not found." : "The invoice could not be loaded."} />
      </Box>
    );
  }
  if (!inv.data) return <Box>{back}<LoadingState label="Loading invoice" /></Box>;
  const d: Detail = inv.data;
  const home = d.shipping?.forInvoices ? "shipping" : "invoices";
  if (d.invoiceId === id && home !== section) return <Navigate to={`/purchasing/${home}/${id}`} replace />;

  // Decision R2-3: an archived invoice is out of what is owed; nothing new goes on it until it is restored in the
  // Invoice Tracker (the server refuses too). Money already on it can still be moved off or reversed.
  const live = !d.isArchived;
  const canSchedule = live && access.write("invoices") && access.can("payments", "record");
  // Setting up the first schedule puts no money on the invoice, and the move does it for archived invoices too; an
  // archived invoice can therefore have its due date chosen (decision R2-4) without being restored first.
  const canCapture = access.write("invoices") && access.can("payments", "record");
  const canPay = live && access.write("payments") && access.can("payments", "record");
  const canCredit = live && access.write("payments") && access.can("credits", "record");
  const canHold = live && access.write("payments") && access.can("holds", "manage");
  const payLocked = authority.owner("payments.record") === "legacy";
  const holdLocked = authority.owner("credits.refunds_holds") === "legacy";
  // FB-012: not while part of it is on hold, nor while a changed total waits for a decision (the server refuses both).
  const canMarkPaid = canPay && Boolean(d.vendorId) && (d.openCents ?? 0) > 0 && (d.heldCents ?? 0) === 0 && !d.needsResync;
  // Dec 16: a shipper's bill has no goods, so nothing is received on it; it is removed rather than edited or archived.
  // The list is empty when it isn't linked to an invoice.
  const shippingBill = d.shipping?.forInvoices ?? null;
  const onBill = d.shipping?.onBill ?? null;
  const canPayShipping = canPay && Boolean(onBill && onBill.shippingOpenCents > 0);
  const canRemoveShipping = (hasPayments: boolean) => live && entry.canEdit && (!hasPayments || (access.write("payments") && access.can("payments", "reverse")));
  const paymentsHere = (d.applications ?? []).filter((a) => a.status === "active" && a.transactionType === "payment");
  const vendor = d.vendorId ? { id: d.vendorId, name: d.vendorName ?? `Vendor ${d.vendorId}`, vendorCode: d.vendorCode ?? "" } : null;
  const obligations = d.obligations ?? [];
  const waiting = obligations.some((o) => !o.dueDate && o.openCents > 0);
  const reloadAll = () => inv.reload();
  // Items added later (decision R2-5): their stock is added with the permission employees receive with.
  const hasLaterItems = (d.items ?? []).some((i) => i.addedLater);
  const canAddStock = live && access.write("invoices") && access.can("invoiceTracker", "edit");

  const lineColumns: Column<Obligation>[] = [
    { key: "seq", label: "Line", render: (o) => o.seq },
    {
      key: "due",
      label: "Due",
      render: (o) => (
        <Box sx={{ whiteSpace: "nowrap" }}>
          {o.dueDate ? formatDate(o.dueDate) : o.dueNote ?? "No due date"}
          {/* Release 5.5 Part B: the part that doesn't fit in the vendor's credit limit is due on the order date. */}
          {o.dueDateSource === "credit_limit" && (
            <Typography variant="caption" sx={{ display: "block", color: tokens.tone.bad.fg }}>
              Over the credit limit, due on the order date
            </Typography>
          )}
        </Box>
      ),
    },
    { key: "amount", label: "Amount", align: "right", render: (o) => formatCents(o.amountCents) },
    { key: "paid", label: "Paid", align: "right", render: (o) => formatCents(o.appliedCents) },
    { key: "open", label: "Open", align: "right", render: (o) => formatCents(o.openCents) },
    { key: "held", label: "On hold", align: "right", render: (o) => (o.heldCents ? formatCents(o.heldCents) : "—") },
    { key: "state", label: "", render: (o) => (o.openCents === 0 ? <StatusChip tone="ok" label="Paid" /> : <StatusChip {...bucketStatus[o.bucket]} title={BUCKET_LABELS[o.bucket]} />) },
  ];

  const holdColumns: Column<Hold>[] = [
    { key: "reason", label: "Why", render: (h) => <Box sx={{ minWidth: 120 }}>{holdReasonLabel(h.reason)}{h.notes ? <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>{h.notes}</Typography> : null}</Box> },
    { key: "amount", label: "Amount", align: "right", render: (h) => (h.amountCents === null ? "All open" : formatCents(h.amountCents)) },
    { key: "line", label: "On", render: (h) => (h.obligationId ? `Line ${obligations.find((o) => o.id === h.obligationId)?.seq ?? h.obligationId}` : "Whole invoice") },
    { key: "placed", label: "Placed", render: (h) => formatDate(h.placedOn) },
    {
      key: "status",
      label: "Status",
      render: (h) =>
        h.status === "active" ? <StatusChip tone="warn" label="On hold" /> : <StatusChip tone="neutral" label={`Released ${formatDate(h.releasedOn)}`} title={h.releaseReason ?? undefined} />,
    },
    {
      key: "act",
      label: "",
      render: (h) =>
        h.status === "active" && canHold ? (
          <Button size="small" disabled={holdLocked} onClick={() => setOpen({ release: h })} aria-label={`Release hold ${holdReasonLabel(h.reason)}`}>
            Release
          </Button>
        ) : null,
    },
  ];

  const appColumns: Column<InvoiceApplication>[] = [
    {
      key: "num",
      label: "Payment or credit",
      render: (a) => (
        <Box sx={{ minWidth: 120 }}>
          <Link component={RouterLink} to={`/purchasing/payments/${a.transactionId}`} underline="hover" sx={{ fontWeight: 600 }}>
            {a.transactionNumber}
          </Link>
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            {TYPE_LABELS[a.transactionType]}
            {a.shipping ? " · Shipping" : ""}
          </Typography>
        </Box>
      ),
    },
    { key: "amount", label: "Amount", align: "right", render: (a) => formatCents(a.amountCents) },
    { key: "on", label: "Applied on", render: (a) => formatDate(a.appliedOn) },
    {
      key: "status",
      label: "Status",
      render: (a) => <ApplicationStatus a={a} />,
    },
    {
      key: "act",
      label: "",
      render: (a) => {
        const allowed = a.transactionType === "credit_memo" ? canCredit : canPay;
        const locked = authority.owner(a.transactionType === "credit_memo" ? "credits.refunds_holds" : "payments.record") === "legacy";
        return a.status === "active" && a.transactionType !== "legacy_settlement" && allowed ? (
          <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
            {d.vendorId && (
              <Button size="small" disabled={locked} onClick={() => setOpen({ move: moveSourceOf(a) })} aria-label={`Move ${a.transactionNumber} to another invoice`}>
                Move
              </Button>
            )}
            <Button size="small" color="error" disabled={locked} onClick={() => setOpen({ unapply: a })} aria-label={`Undo ${a.transactionNumber}`}>
              Undo
            </Button>
          </Box>
        ) : null;
      },
    },
  ];
  // FB-013: everything this payment or credit has on this invoice (all its active applications here).
  const moveSourceOf = (a: InvoiceApplication): MoveSource => ({
    transactionId: a.transactionId,
    transactionNumber: a.transactionNumber,
    transactionType: a.transactionType,
    vendorId: d.vendorId ?? 0,
    fromInvoiceId: d.invoiceId,
    fromInvoiceNumber: d.invoiceNumber,
    appliedCents: (d.applications ?? []).filter((x) => x.status === "active" && x.transactionId === a.transactionId).reduce((s, x) => s + x.amountCents, 0),
  });

  const legacy = d.legacyProjection;
  const objOpen = open !== null && typeof open === "object";
  const removing = objOpen && "removeShipping" in open ? open.removeShipping : null;
  const shipper = objOpen && "payShipper" in open ? open.payShipper : null;

  const shippers = d.shipping?.others ?? [];
  // On the Shipping panel when there is one, with the invoice's other buttons until then.
  const shippingButtons = live && entry.canEdit && !shippingBill && (
    <>
      <Button variant="outlined" onClick={() => setOpen("addShipping")}>
        Add shipping
      </Button>
      <Button variant="outlined" onClick={() => setOpen("linkShipping")}>
        Link a shipping invoice
      </Button>
    </>
  );

  return (
    <Box>
      {back}
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, mb: 0.5 }}>
        <Typography variant="h2" component="h2" sx={{ fontSize: "1.4rem", fontWeight: 600 }}>
          {shippingBill ? "Shipping invoice" : "Invoice"} {d.invoiceNumber}
        </Typography>
        <StatusChip {...invoiceStatus[d.status]} />
        {d.isArchived && <StatusChip tone="neutral" label={shippingBill ? "Removed" : "Archived"} />}
        {d.migrated && <StatusChip tone="neutral" label="Brought over from the Invoice Tracker" />}
        {d.old && <OldTag before={d.oldData?.before} />}
      </Box>
      <Typography variant="body2" sx={{ color: tokens.color.muted, mb: 2 }}>
        {vendor && access.read("vendors") ? (
          <Link component={RouterLink} to={`/purchasing/vendors/${vendor.id}`} underline="hover">
            {vendor.name}
          </Link>
        ) : (
          d.vendorName ?? "No vendor"
        )}
        {" · "}
        {shippingBill ? <ShippingForLine items={shippingBill} /> : <>Ordered {formatDate(d.orderDate)}</>}
        {d.receivedDate ? ` · Received ${formatDate(d.receivedDate)}` : ""}
        {d.scheduled && d.termsLabel ? ` · ${termsLine(d)}${d.termsSource ? ` (from ${TERMS_SOURCE[d.termsSource] ?? d.termsSource})` : ""}` : ""}
      </Typography>

      {((live && (entry.canEdit || entry.canArchive || access.read("receiving"))) || (!live && entry.canArchive)) && (
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, mb: 2 }}>
          {live && access.read("receiving") && !shippingBill && (
            <Button variant="outlined" component={RouterLink} to={`/purchasing/receiving/${d.invoiceId}`}>
              Receiving
            </Button>
          )}
          {live && entry.canEdit && !shippingBill && (
            <>
              <Button variant="outlined" startIcon={<EditIcon />} onClick={() => setOpen("edit")}>
                Edit invoice
              </Button>
              {shippers.length === 0 && shippingButtons}
            </>
          )}
          {live && entry.canEdit && shippingBill && (
            <Button variant="outlined" onClick={() => setOpen("linkShipping")}>
              Link invoices
            </Button>
          )}
          {shippingBill && canRemoveShipping(paymentsHere.length > 0) && (
            <Button
              variant="outlined"
              color="error"
              onClick={() =>
                setOpen({
                  removeShipping: {
                    billId: d.invoiceId,
                    vendorName: d.vendorName ?? "",
                    payments: paymentsHere.map((a) => ({ number: a.transactionNumber, amountCents: a.amountCents })),
                    alsoOff: [],
                  },
                })
              }
            >
              Remove shipping
            </Button>
          )}
          {live && entry.canArchive && !shippingBill && (
            <Button variant="outlined" color="error" onClick={() => setOpen("archive")}>
              Archive
            </Button>
          )}
          {!live && entry.canArchive && (
            <Button variant="contained" onClick={() => setOpen("restore")}>
              Restore
            </Button>
          )}
        </Box>
      )}

      {(canPay || canHold) && <NotMovedBanner writeType="payments.record" />}

      {d.old && d.oldData?.hidden && (
        <Box sx={{ mb: 2 }}>
          <OldRecordNote old={d.old} oldData={d.oldData} />
        </Box>
      )}

      {d.isArchived && (
        <Alert severity="info" sx={{ mb: 2 }} data-testid="archived-note">
          {entry.open
            ? "This invoice is archived, so it is left out of balances, aging and statements. Restore it to pay it, credit it, put it on hold or change its schedule."
            : "This invoice is archived in the Invoice Tracker, so it is left out of balances, aging and statements. Restore it there to pay it, credit it, put it on hold or change its schedule."}
        </Alert>
      )}

      {!d.scheduled && (
        <Alert
          severity="info"
          sx={{ mb: 2 }}
          action={
            canCapture ? (
              <Button
                color="inherit"
                size="small"
                onClick={() => {
                  setDueChoice("");
                  setOpen("capture");
                }}
              >
                Set up schedule
              </Button>
            ) : undefined
          }
        >
          {d.dueDateChoice ? (
            <span data-testid="due-date-conflict">
              This invoice has no payment schedule in Purchasing yet. Its due date in the Invoice Tracker ({formatDate(d.dueDateChoice.typedDueDate)}) and the vendor&apos;s
              terms ({d.dueDateChoice.termsLabel}: {termsDates(d.dueDateChoice)}) don&apos;t agree. Setting it up asks which one to use.
            </span>
          ) : (
            <>This invoice has no payment schedule in Purchasing yet. Setting it up uses the vendor&apos;s terms on the order date (or the Invoice Tracker due date).</>
          )}
        </Alert>
      )}
      {d.needsResync && live && <TotalChangedPanel invoice={d} canDecide={canSchedule} onChanged={reloadAll} />}
      {live && <BillTotalAlert invoice={d} canCheck={entry.canEdit} onChecked={reloadAll} />}
      {d.balanceUnconfirmed && (
        <Alert severity="info" sx={{ mb: 2 }}>
          This balance was brought over from the Invoice Tracker and hasn&apos;t been confirmed yet.
        </Alert>
      )}

      {d.scheduled && (
        <>
          <KpiRow>
            <KpiTile label="Total" value={formatCents(d.totalCents)} note={d.appliedByType ? `Paid ${formatCents(d.appliedByType.paymentCents + d.appliedByType.legacySettlementCents)}, credited ${formatCents(d.appliedByType.creditCents)}` : undefined} />
            <KpiTile label="Open" value={formatCents(d.openCents ?? 0)} note={d.nextDue?.dueDate ? `Next due ${formatDate(d.nextDue.dueDate)}` : d.nextDue?.dueNote ?? undefined} />
            <KpiTile label="Payable now" value={formatCents(d.payableNowCents ?? 0)} note={(d.heldCents ?? 0) > 0 ? `${formatCents(d.heldCents ?? 0)} on hold` : "Nothing on hold"} tone={(d.heldCents ?? 0) > 0 ? "warn" : undefined} />
            <KpiTile label="Overdue" value={formatCents(d.overdueCents ?? 0)} tone={(d.overdueCents ?? 0) > 0 ? "bad" : undefined} />
          </KpiRow>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, my: 2 }}>
            {canPay && (d.payableNowCents ?? 0) > 0 && vendor && (
              <Button variant="contained" disabled={payLocked} onClick={() => setOpen("pay")}>
                Pay this invoice
              </Button>
            )}
            {canPayShipping && (
              <Button variant="outlined" disabled={payLocked} onClick={() => setOpen("payShipping")}>
                Pay shipping
              </Button>
            )}
            {canMarkPaid && (
              <Button variant="outlined" disabled={payLocked} onClick={() => setOpen("markPaid")}>
                Mark paid
              </Button>
            )}
            {canCredit && vendor && (d.openCents ?? 0) > 0 && (
              <Button variant="outlined" disabled={holdLocked} onClick={() => setOpen("credit")}>
                Record credit
              </Button>
            )}
            {canHold && (d.openCents ?? 0) > 0 && (
              <Button variant="outlined" disabled={holdLocked} onClick={() => setOpen("hold")}>
                Place hold
              </Button>
            )}
            {canSchedule && (d.openCents ?? 0) > 0 && (
              <Button variant="outlined" onClick={() => setOpen("schedule")}>
                Change schedule
              </Button>
            )}
            {canSchedule && waiting && (
              <Button variant="outlined" onClick={() => setOpen("basis")}>
                Set due dates
              </Button>
            )}
            {/* Dec 11: a schedule from a typed due date (or one-off terms) can go onto the vendor's terms while nothing is paid. */}
            {canSchedule && d.termsSource && d.termsSource !== "vendor_default" && (d.appliedCents ?? 0) === 0 && (
              <Button variant="outlined" onClick={() => setOpen("vendorTerms")}>
                Use the vendor&apos;s terms
              </Button>
            )}
          </Box>
          {(canCredit || canHold) && <NotMovedBanner writeType="credits.refunds_holds" />}
        </>
      )}

      <Box sx={{ display: "grid", gap: 2 }}>
        {onBill && <GoodsAndShippingPanel split={onBill} />}
        {shippers.length > 0 && (
          <ShippingPanel
            items={shippers}
            actions={shippingButtons}
            payOf={(o) => (access.write("payments") && access.can("payments", "record") && !payLocked ? () => setOpen({ payShipper: o }) : null)}
            removeOf={(o) =>
              canRemoveShipping(o.payments.length > 0)
                ? () => setOpen({ removeShipping: { billId: o.billId, vendorName: o.vendorName, payments: o.payments, alsoOff: o.otherInvoices.map((x) => x.invoiceNumber) } })
                : null
            }
          />
        )}
        {d.scheduled && (
          <Panel title="Schedule" subtitle="What is due when. Payments go to the earliest due line first." flush>
            <Box sx={{ p: 1.5 }}>
              <DataTable
                caption="Schedule"
                rows={obligations}
                columns={lineColumns}
                rowKey={(o) => o.id}
                empty="Nothing is owed on this invoice."
                maxHeight={360}
                key="lines"
              />
            </Box>
          </Panel>
        )}
        {d.scheduled && (
          <Panel title="Payments and credits applied" flush>
            <Box sx={{ p: 1.5 }}>
              <DataTable caption="Payments and credits applied" rows={d.applications ?? []} columns={appColumns} rowKey={(a) => a.id} empty="Nothing applied yet." maxHeight={320} />
            </Box>
          </Panel>
        )}
        {d.scheduled && (
          <Panel title="Holds" subtitle="A hold keeps an amount from being paid until it is released." flush>
            <Box sx={{ p: 1.5 }}>
              <DataTable caption="Holds" rows={d.allHolds ?? []} columns={holdColumns} rowKey={(h) => h.id} empty="No holds." maxHeight={280} />
            </Box>
          </Panel>
        )}
        {(d.keptDifferences?.length ?? 0) > 0 && <KeptDifferencesPanel invoice={d} canDecide={canSchedule} onChanged={reloadAll} />}
        {!shippingBill && <BillTotalPanel invoice={d} />}
        {legacy && !shippingBill && (
          <Panel title="Invoice Tracker" subtitle="What the Invoice Tracker shows. Purchasing doesn't change it.">
            <DetailList
              items={[
                { label: "Payment status there", value: legacy.invoiceTracker?.paymentStatus ?? d.invoiceTrackerPaymentStatus ?? "—" },
                { label: "Purchasing would show", value: legacy.paymentStatus },
                { label: "Due by there", value: legacy.invoiceTracker?.paymentDueBy ? formatDate(legacy.invoiceTracker.paymentDueBy) : "—" },
                { label: "Differences", value: legacy.differences?.length ? `${legacy.differences.length} field${legacy.differences.length === 1 ? "" : "s"} differ` : "None" },
              ]}
            />
          </Panel>
        )}
        {(d.items?.length ?? 0) > 0 && (
          <Panel title="Items" flush>
            <Box sx={{ p: 1.5 }}>
              <DataTable
                caption="Items"
                rows={d.items ?? []}
                rowKey={(i) => `${i.sku}-${i.itemName}-${i.quantity}`}
                maxHeight={320}
                columns={[
                  { key: "sku", label: "SKU", render: (i) => i.sku ?? "—" },
                  {
                    key: "name",
                    label: "Item",
                    render: (i) => (
                      <Box sx={{ minWidth: 160 }}>
                        {i.itemName ?? "—"}
                        {i.addedLater && (
                          <Box sx={{ mt: 0.5 }}>
                            <StatusChip tone="info" label={`Added later${i.addedLaterAt ? ` ${formatLocalDate(i.addedLaterAt)}` : ""}`} />
                          </Box>
                        )}
                      </Box>
                    ),
                  },
                  { key: "qty", label: "Quantity", align: "right", render: (i) => i.quantity },
                  ...(d.items?.[0]?.unitPriceCents !== undefined
                    ? [
                        { key: "price", label: "Unit price", align: "right" as const, render: (i: NonNullable<Detail["items"]>[number]) => formatCents(i.unitPriceCents ?? 0) },
                        { key: "line", label: "Line total", align: "right" as const, render: (i: NonNullable<Detail["items"]>[number]) => formatCents(i.lineTotalCents ?? 0) },
                      ]
                    : []),
                ]}
              />
            </Box>
          </Panel>
        )}
        {hasLaterItems && <LaterItemsPanel invoiceId={d.invoiceId} canAddStock={canAddStock} />}
        {entry.open && <InvoiceFilesPanel invoiceId={d.invoiceId} archived={d.isArchived} />}
      </Box>

      {vendor && (
        <PaymentDrawer
          open={open === "pay"}
          preset={{ vendor, invoice: { invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber, payableNowCents: d.payableNowCents ?? 0 } }}
          onClose={close}
          onSaved={reloadAll}
        />
      )}
      {d.scheduled && <MarkPaidDrawer open={open === "markPaid"} invoice={{ invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber, openCents: d.openCents ?? 0 }} onClose={close} onSaved={reloadAll} />}
      <AddShippingDrawer
        open={open === "addShipping"}
        invoice={{ invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber, vendorName: d.vendorName }}
        canPay={canPay && !payLocked}
        onClose={close}
        onSaved={reloadAll}
      />
      <LinkInvoicesDrawer
        open={open === "linkShipping"}
        bill={shippingBill && { billId: d.invoiceId, billNumber: d.invoiceNumber, vendorName: d.vendorName, totalCents: d.totalCents, links: shippingBill }}
        invoice={shippingBill ? null : { invoiceId: d.invoiceId, invoiceNumber: d.invoiceNumber, vendorName: d.vendorName }}
        onClose={close}
        onSaved={reloadAll}
      />
      {onBill && <PayShippingDrawer open={open === "payShipping"} invoice={d} openCents={onBill.shippingOpenCents} onClose={close} onSaved={reloadAll} />}
      <PaymentDrawer
        open={shipper !== null}
        preset={
          shipper && {
            vendor: { id: shipper.vendorId, name: shipper.vendorName, vendorCode: shipper.vendorCode ?? "" },
            invoice: { invoiceId: shipper.billId, invoiceNumber: shipper.billNumber, payableNowCents: shipper.payableNowCents },
            method: "zelle",
          }
        }
        onClose={close}
        onSaved={reloadAll}
      />
      <LedgerActionDrawer
        open={removing !== null}
        title="Remove shipping"
        subtitle={removing?.vendorName}
        description={
          removing && (removing.payments.length > 0 || removing.alsoOff.length > 0) ? (
            <>
              {removing.payments.map((p) => (
                <div key={p.number}>{`This also cancels payment ${p.number} (${formatCents(p.amountCents)}).`}</div>
              ))}
              {removing.alsoOff.length > 0 && <div>{`This also takes it off ${removing.alsoOff.join(", ")}.`}</div>}
            </>
          ) : undefined
        }
        confirmLabel="Remove shipping"
        danger
        reason="required"
        writeType="payments.record"
        onClose={close}
        onConfirm={async (reason, key) => {
          if (!removing) return;
          await ledgerApi.removeShipping(removing.billId, key, reason);
          reloadAll();
        }}
      />
      <MoveDrawer open={objOpen && "move" in open} source={objOpen && "move" in open ? open.move : null} isAdmin={isAdmin} onClose={close} onSaved={reloadAll} />
      {vendor && <CreditDrawer open={open === "credit"} vendorPreset={vendor} onClose={close} onSaved={reloadAll} />}
      {d.scheduled && <HoldDrawer open={open === "hold"} invoice={d} onClose={close} onSaved={reloadAll} />}
      {d.scheduled && <ScheduleDrawer open={open === "schedule"} invoice={d} onClose={close} onSaved={reloadAll} />}
      {d.scheduled && <VendorTermsDrawer open={open === "vendorTerms"} invoice={d} onClose={close} onSaved={reloadAll} />}
      <LedgerActionDrawer
        open={open === "capture"}
        title="Set up payment schedule"
        subtitle={`Invoice ${d.invoiceNumber}`}
        description={
          d.dueDateChoice
            ? "The due date typed in the Invoice Tracker and the vendor's terms in force on the order date don't agree. Choose which one the schedule uses. Later changes to the vendor's terms don't change it."
            : "The schedule follows the vendor's terms in force on the order date. Without terms, the Invoice Tracker due date is used. Later changes to the vendor's terms don't change it."
        }
        confirmLabel="Set up schedule"
        writeType={null}
        dirty={dueChoice !== ""}
        canConfirm={!d.dueDateChoice || dueChoice !== ""}
        onClose={close}
        onConfirm={async (_, key) => {
          await ledgerApi.captureTerms(d.invoiceId, key, undefined, d.dueDateChoice && dueChoice ? dueChoice : undefined);
          reloadAll();
        }}
      >
        {d.dueDateChoice && (
          <RadioGroup aria-label="Which due date" value={dueChoice} onChange={(e) => setDueChoice(e.target.value as "typed" | "terms")}>
            <FormControlLabel value="typed" control={<Radio />} label={`The date typed in the Invoice Tracker: ${formatDate(d.dueDateChoice.typedDueDate)}`} />
            <FormControlLabel value="terms" control={<Radio />} label={`The vendor's terms (${d.dueDateChoice.termsLabel}): ${termsDates(d.dueDateChoice)}`} />
          </RadioGroup>
        )}
      </LedgerActionDrawer>
      <LedgerActionDrawer
        open={open === "basis"}
        title="Set due dates"
        subtitle={`Invoice ${d.invoiceNumber}`}
        description="Lines waiting for a date (for example the received date) get their due dates now that it is known."
        confirmLabel="Set due dates"
        writeType={null}
        onClose={close}
        onConfirm={async (_, key) => {
          await ledgerApi.syncBasisDate(d.invoiceId, key);
          reloadAll();
        }}
      />
      <LedgerActionDrawer
        open={objOpen && "release" in open}
        title="Release hold"
        subtitle={objOpen && "release" in open ? `${holdReasonLabel(open.release.reason)}, ${open.release.amountCents === null ? "all open" : formatCents(open.release.amountCents)}` : undefined}
        description="The held amount can be paid again."
        confirmLabel="Release hold"
        reason="required"
        writeType="credits.refunds_holds"
        onClose={close}
        onConfirm={async (reason, key) => {
          if (objOpen && "release" in open) {
            await ledgerApi.releaseHold(open.release.id, key, { reason });
            reloadAll();
          }
        }}
      />
      {entry.canEdit && <InvoiceFormDrawer open={open === "edit"} target={{ kind: "edit", invoiceId: d.invoiceId }} onClose={close} onSaved={reloadAll} />}
      <ActionDrawer
        open={open === "archive"}
        title="Archive invoice"
        subtitle={`Invoice ${d.invoiceNumber}`}
        description="The invoice is left out of balances, aging and statements, here and in the Invoice Tracker, until it is restored. An invoice with a payment, credit or hold on it can't be archived: move or undo those first."
        confirmLabel="Archive"
        danger
        reason="optional"
        reasonHelp="Why it is archived, for the invoice's history (for example: entered twice)."
        onClose={close}
        onConfirm={async (reason) => {
          // The save stamp as it is now: archiving changes no field, so it only has to know the invoice still exists as shown.
          const now = await entryApi.invoice(d.invoiceId);
          await entryApi.archive(d.invoiceId, { expectedUpdatedAt: now.updatedAt, ...(reason ? { reason } : {}) });
          reloadAll();
        }}
      />
      <ActionDrawer
        open={open === "restore"}
        title="Restore invoice"
        subtitle={`Invoice ${d.invoiceNumber}`}
        description="The invoice counts again in balances, aging and statements, here and in the Invoice Tracker. Restoring is refused if another active invoice of this vendor has the same number."
        confirmLabel="Restore"
        reason="none"
        onClose={close}
        onConfirm={async () => {
          const now = await entryApi.invoice(d.invoiceId);
          await entryApi.restore(d.invoiceId, { expectedUpdatedAt: now.updatedAt });
          reloadAll();
        }}
      />
      <UnapplyDrawer
        open={objOpen && "unapply" in open}
        application={objOpen && "unapply" in open ? { id: open.unapply.id, invoiceNumber: d.invoiceNumber, amountCents: open.unapply.amountCents, appliedOn: open.unapply.appliedOn } : null}
        txnType={objOpen && "unapply" in open ? open.unapply.transactionType : "payment"}
        isAdmin={isAdmin}
        onClose={close}
        onSaved={reloadAll}
      />
    </Box>
  );
}
