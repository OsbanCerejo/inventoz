// One payment, credit, refund or earlier payment: where it is applied, and what can still be done with it
// (apply the rest, record a refund, undo one application, reverse it).
import { useCallback, useEffect, useState } from "react";
import { Link as RouterLink, useParams } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { DataTable, KpiRow, KpiTile, StatusChip, formatCents, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { OldRecordNote, OldTag } from "../shared/oldData";
import { ErrorState, LoadingState } from "../shared/states";
import { DetailList, Panel } from "../shared/Panel";
import { formatDate } from "../shared/dates";
import { vendorApi } from "../vendors/vendorApi";
import { ledgerApi } from "./ledgerApi";
import { TYPE_LABELS, categoryLabel, methodLabel, transactionStatus } from "./format";
import { NotMovedBanner } from "./LedgerNotice";
import { useAuthority, writeTypeOf } from "./authority";
import { AllocateDrawer, RefundDrawer, ReverseDrawer, UnapplyDrawer } from "./drawers/TransactionDrawers";
import { MoveDrawer, type MoveSource } from "./drawers/MoveDrawer";
import { ApplicationStatus } from "./ApplicationStatus";
import type { TransactionApplication } from "./types";

type Open = null | "allocate" | "refund" | "reverse" | { unapply: TransactionApplication } | { move: MoveSource };

export default function PaymentDetail({ isAdmin }: { isAdmin: boolean }) {
  const { paymentId } = useParams();
  const id = Number(paymentId);
  const access = usePurchasingAccess();
  const authority = useAuthority();
  const loader = useCallback(() => ledgerApi.payment(id), [id]);
  const txn = useLoad(Number.isInteger(id) && id > 0 ? loader : null);
  const [open, setOpen] = useState<Open>(null);
  const [lookedUpName, setVendorName] = useState<string | null>(null);
  const vendorId = txn.data?.vendorId ?? null;
  const canSeeVendors = access.read("vendors");
  // The server sends the name with the payment; older servers don't, so it is looked up as before.
  const sentName = txn.data?.vendorName ?? null;
  const vendorName = sentName ?? lookedUpName;

  useEffect(() => {
    if (!vendorId || !canSeeVendors || sentName) return undefined;
    let alive = true;
    vendorApi.get(vendorId).then(
      (v) => alive && setVendorName(v.name),
      () => undefined
    );
    return () => {
      alive = false;
    };
  }, [vendorId, canSeeVendors, sentName]);

  const back = (
    <Button component={RouterLink} to="/purchasing/payments" startIcon={<ArrowBackIcon />} size="small" sx={{ mb: 1 }}>
      All payments and credits
    </Button>
  );
  if (!Number.isInteger(id) || id <= 0) return <Box>{back}<Alert severity="warning">This address isn't valid.</Alert></Box>;
  if (txn.error && !txn.data) {
    return (
      <Box>
        {back}
        <ErrorState error={txn.error} onRetry={txn.reload} title={txn.error.status === 404 ? "This payment or credit was not found." : "It could not be loaded."} />
      </Box>
    );
  }
  if (!txn.data) return <Box>{back}<LoadingState label="Loading" /></Box>;
  const t = txn.data;
  const wt = writeTypeOf(t);
  const locked = authority.owner(wt) === "legacy";
  const isCredit = t.type === "credit_memo";
  const posted = t.status === "posted";
  const mayWrite = access.write("payments");
  const canApply = mayWrite && access.can(isCredit ? "credits" : "payments", "record") && posted && t.type !== "refund" && t.unappliedCents > 0;
  const canRefund = mayWrite && access.can("credits", "record") && posted && (t.type === "payment" || isCredit) && t.unappliedCents > 0;
  // An earlier Invoice Tracker payment (legacy settlement) can be reversed too (FB-014, Release 2): after the payment
  // move this is where an employee's "remove payment" goes (decision R2-1 B). It is only ever "reversed", never "failed".
  // A refund can be undone too (Release 3, decision R3-5): its amount goes back to the payment or credit it came from.
  const isRefund = t.type === "refund";
  const canReverse =
    mayWrite &&
    access.can("payments", "reverse") &&
    posted &&
    (t.type === "payment" || t.type === "legacy_settlement" || isCredit || isRefund) &&
    t.refundedCents === 0;
  const canUnapply = mayWrite && access.can(isCredit ? "credits" : "payments", "record") && t.type !== "legacy_settlement";
  // FB-013: what it has on one invoice moves to another invoice of the vendor in one step (not an earlier Invoice
  // Tracker payment: that is cancelled and recorded again on the right invoice).
  const canMove = canUnapply && posted && t.type !== "refund";
  const moveSourceOf = (a: TransactionApplication): MoveSource => ({
    transactionId: t.id,
    transactionNumber: t.number,
    transactionType: t.type,
    vendorId: t.vendorId,
    fromInvoiceId: a.invoiceId,
    fromInvoiceNumber: a.invoiceNumber,
    appliedCents: t.applications.filter((x) => x.status === "active" && x.invoiceId === a.invoiceId).reduce((s, x) => s + x.amountCents, 0),
  });
  const close = () => setOpen(null);

  const appColumns: Column<TransactionApplication>[] = [
    {
      key: "inv",
      label: "Invoice",
      render: (a) => (
        <Link component={RouterLink} to={`/purchasing/invoices/${a.invoiceId}`} underline="hover" sx={{ fontWeight: 600 }}>
          {a.invoiceNumber}
        </Link>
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
      render: (a) =>
        a.status === "active" && canUnapply ? (
          <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
            {canMove && (
              <Button size="small" disabled={locked} onClick={() => setOpen({ move: moveSourceOf(a) })} aria-label={`Move from ${a.invoiceNumber} to another invoice`}>
                Move
              </Button>
            )}
            <Button size="small" color="error" disabled={locked} onClick={() => setOpen({ unapply: a })} aria-label={`Undo application to ${a.invoiceNumber}`}>
              Undo
            </Button>
          </Box>
        ) : null,
    },
  ];

  const unapply = open !== null && typeof open === "object" && "unapply" in open ? open.unapply : null;
  const moving = open !== null && typeof open === "object" && "move" in open ? open.move : null;

  return (
    <Box>
      {back}
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, mb: 0.5 }}>
        <Typography variant="h2" component="h2" sx={{ fontSize: "1.4rem", fontWeight: 600 }}>
          {TYPE_LABELS[t.type]} {t.number}
        </Typography>
        <StatusChip {...(isRefund && t.status === "reversed" ? { tone: "neutral" as const, label: "Undone" } : transactionStatus[t.status])} />
        {t.isLegacy && <StatusChip tone="neutral" label="From the Invoice Tracker" />}
        {t.old && <OldTag before={t.oldData?.before} />}
      </Box>
      <Typography variant="body2" sx={{ color: tokens.color.muted, mb: 2 }}>
        {canSeeVendors ? (
          <Link component={RouterLink} to={`/purchasing/vendors/${t.vendorId}`} underline="hover">
            {vendorName ?? "Vendor"}
          </Link>
        ) : (
          vendorName ?? `Vendor ${t.vendorId}`
        )}
        {" · "}
        {formatDate(t.date)}
      </Typography>
      {(canApply || canRefund || canReverse || canUnapply) && <NotMovedBanner writeType={wt} />}
      {t.old && t.oldData?.hidden && (
        <Box sx={{ mb: 2 }}>
          <OldRecordNote old={t.old} oldData={t.oldData} />
        </Box>
      )}
      {t.status !== "posted" && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {t.status === "failed" ? `Failed on ${formatDate(t.failedOn)}` : isRefund ? `Undone on ${formatDate(t.reversedOn)}` : `Reversed on ${formatDate(t.reversedOn)}`}
          {t.statusReason ? `: ${t.statusReason}` : "."}{" "}
          {isRefund ? `The amount went back to ${t.refundOfNumber ?? "the payment or credit it came from"}.` : "Its applications were undone."}
        </Alert>
      )}
      <KpiRow>
        <KpiTile label="Amount" value={formatCents(t.amountCents)} />
        <KpiTile label="Applied to invoices" value={formatCents(t.appliedCents)} />
        {t.refundedCents > 0 && <KpiTile label="Refunded" value={formatCents(t.refundedCents)} />}
        <KpiTile label="Unapplied" value={formatCents(t.unappliedCents)} note={t.unappliedCents > 0 && posted ? (isCredit ? "Unused credit" : "Advance with the vendor") : undefined} tone={t.unappliedCents > 0 && posted ? "info" : undefined} />
      </KpiRow>
      <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, my: 2 }}>
        {canApply && (
          <Button variant="contained" disabled={locked} onClick={() => setOpen("allocate")}>
            Apply to invoices
          </Button>
        )}
        {canRefund && (
          <Button variant="outlined" disabled={authority.owner("credits.refunds_holds") === "legacy"} onClick={() => setOpen("refund")}>
            Record refund
          </Button>
        )}
        {canReverse && (
          <Button variant="outlined" color="error" disabled={locked} onClick={() => setOpen("reverse")}>
            {isRefund ? "Undo refund" : "Reverse"}
          </Button>
        )}
      </Box>
      <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", lg: "minmax(0, 2fr) minmax(0, 1fr)" }, alignItems: "start" }}>
        <Panel title="Applied to" flush>
          <Box sx={{ p: 1.5 }}>
            <DataTable caption="Applied to" rows={t.applications} columns={appColumns} rowKey={(a) => a.id} empty={t.type === "refund" ? "Refunds aren't applied to invoices." : "Not applied to any invoice."} maxHeight={360} />
          </Box>
        </Panel>
        <Panel title="Details">
          <DetailList
            items={[
              { label: "Type", value: TYPE_LABELS[t.type] },
              { label: "Date", value: formatDate(t.date) },
              ...(isCredit ? [{ label: "Category", value: categoryLabel(t.categoryCode) }, { label: "Memo number", value: t.memoNumber }] : [{ label: "Method", value: methodLabel(t.method) }]),
              { label: "Reference", value: t.reference },
              { label: "Note", value: t.reason },
              ...(t.refundOfId
                ? [{ label: "Refund of", value: <Link component={RouterLink} to={`/purchasing/payments/${t.refundOfId}`}>{t.refundOfNumber ?? "Open the original"}</Link> }]
                : []),
            ]}
          />
          {(t.refunds ?? []).length > 0 && (
            <Box sx={{ mt: 2 }}>
              <Typography variant="subtitle2">Refunds</Typography>
              {(t.refunds ?? []).map((r) => (
                <Typography key={r.id} variant="body2">
                  <Link component={RouterLink} to={`/purchasing/payments/${r.id}`} underline="hover">
                    {r.number}
                  </Link>
                  {` · ${formatCents(r.amountCents)} · ${formatDate(r.date)}`}
                  {r.status !== "posted" ? ` · undone ${formatDate(r.reversedOn)}` : ""}
                </Typography>
              ))}
            </Box>
          )}
          {t.links.length > 0 && (
            <Box sx={{ mt: 2 }}>
              <Typography variant="subtitle2">Reason for the credit</Typography>
              {t.links.map((l) => (
                <Typography key={`${l.targetType}-${l.targetId}`} variant="body2">
                  {l.targetType} {l.targetId}
                  {l.amountCents !== null ? `, ${formatCents(l.amountCents)}` : ""}
                  {l.note ? ` – ${l.note}` : ""}
                </Typography>
              ))}
            </Box>
          )}
        </Panel>
      </Box>
      <AllocateDrawer open={open === "allocate"} txn={t} onClose={close} onSaved={txn.reload} />
      <RefundDrawer open={open === "refund"} txn={t} onClose={close} onSaved={txn.reload} />
      <ReverseDrawer open={open === "reverse"} txn={t} isAdmin={isAdmin} onClose={close} onSaved={txn.reload} />
      <MoveDrawer open={moving !== null} source={moving} isAdmin={isAdmin} onClose={close} onSaved={txn.reload} />
      <UnapplyDrawer
        open={unapply !== null}
        application={unapply ? { id: unapply.id, invoiceNumber: unapply.invoiceNumber, amountCents: unapply.amountCents, appliedOn: unapply.appliedOn } : null}
        txnType={t.type}
        isAdmin={isAdmin}
        onClose={close}
        onSaved={txn.reload}
      />
    </Box>
  );
}
