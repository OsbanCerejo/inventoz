// Decision R2-5 (owner, Dec 4): when an invoice's total changes without its schedule (items added later with the
// Invoice Tracker's retroactive items button), the invoice stays as it is and this page asks what to do: keep it as
// it is, with a reason, or add the difference to what is owed. A kept difference can be undone. Items added later
// are received without stock; once received, their stock can be added here if they were never counted.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import { DataTable, StatusChip, formatCents, tokens, type Column } from "../ui";
import { useLoad } from "../shared/useLoad";
import { ErrorState, LoadingState } from "../shared/states";
import { Panel } from "../shared/Panel";
import { formatDateTime, formatLocalDate } from "../shared/dates";
import { ledgerApi } from "./ledgerApi";
import { LedgerActionDrawer } from "./drawers/LedgerActionDrawer";
import type { InvoiceDetail, KeptDifference, LaterItem } from "./types";

/** What the schedule is missing (positive) or has too much (negative), after what was already kept out. */
export const totalDifferenceOf = (d: InvoiceDetail): number => d.totalCents - (d.keptCents ?? 0) - (d.scheduledCents ?? 0);

export function TotalChangedPanel({ invoice: d, canDecide, onChanged }: { invoice: InvoiceDetail; canDecide: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState<null | "keep" | "owe">(null);
  const close = () => setOpen(null);
  const diff = totalDifferenceOf(d);
  const kept = d.keptCents ?? 0;
  const paid = d.status === "paid";
  const later = (d.items ?? []).filter((i) => i.addedLater);
  const keepLabel = paid ? "Keep it as paid" : "Keep what's owed as it is";
  const oweLabel = diff > 0 ? `Add ${formatCents(diff)} to what's owed` : `Take ${formatCents(-diff)} off what's owed`;
  return (
    <Alert severity="warning" sx={{ mb: 2, "& .MuiAlert-message": { width: "100%" } }} role="region" aria-label="Total changed">
      <Typography sx={{ fontWeight: 600, mb: 0.5 }}>The total changed. What should happen?</Typography>
      <Typography variant="body2">
        The invoice now totals {formatCents(d.totalCents)}
        {kept !== 0 ? ` (${formatCents(kept)} of it already kept out of what's owed)` : ""}, but its schedule is for {formatCents(d.scheduledCents ?? 0)}:{" "}
        <strong>{formatCents(diff, { showPlus: true })}</strong>. {paid ? "It stays paid until you decide." : "What's owed stays as it is until you decide."}
      </Typography>
      {later.length > 0 && (
        <Box sx={{ mt: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            Items added later in the Invoice Tracker
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.5, typography: "body2" }}>
            {later.slice(0, 8).map((i, n) => (
              <li key={`${i.sku}-${n}`}>
                {i.quantity} × {i.sku}
                {i.itemName ? ` ${i.itemName}` : ""}
                {i.lineTotalCents !== undefined ? `, ${formatCents(i.lineTotalCents)}` : ""}
                {i.addedLaterAt ? ` (added ${formatDateTime(i.addedLaterAt)})` : ""}
              </li>
            ))}
            {later.length > 8 && <li>and {later.length - 8} more (see Items below)</li>}
          </Box>
        </Box>
      )}
      {canDecide ? (
        <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, mt: 1.5 }}>
          <Button variant="contained" color="inherit" size="small" onClick={() => setOpen("keep")}>
            {keepLabel}
          </Button>
          <Button variant="outlined" color="inherit" size="small" onClick={() => setOpen("owe")}>
            {oweLabel}
          </Button>
        </Box>
      ) : (
        <Typography variant="body2" sx={{ mt: 1 }}>
          Someone who can record payments decides this.
        </Typography>
      )}
      <LedgerActionDrawer
        open={open === "keep"}
        title={keepLabel}
        subtitle={`Invoice ${d.invoiceNumber}`}
        description={
          <>
            {formatCents(Math.abs(diff))} {diff > 0 ? "isn't added to what's owed" : "isn't taken off what's owed"}. The invoice stays{" "}
            {paid ? "paid" : "as it is"} here and in the Invoice Tracker. Your reason is kept with the invoice, and this can be undone. If the total
            changes again, you&apos;ll be asked about that change only.
          </>
        }
        confirmLabel={keepLabel}
        reason="required"
        reasonLabel={diff > 0 ? "Why isn't it owed?" : "Why is it still owed?"}
        writeType={null}
        onClose={close}
        onConfirm={async (reason, key) => {
          await ledgerApi.keepDifference(d.invoiceId, key, { expectedTotalCents: d.totalCents, reason });
          onChanged();
        }}
      />
      <LedgerActionDrawer
        open={open === "owe"}
        title={oweLabel}
        subtitle={`Invoice ${d.invoiceNumber}`}
        description={
          diff > 0
            ? `${formatCents(diff)} is added to what's owed: on the last open line, or on a new line by the invoice's terms when everything is paid. A paid invoice becomes partly paid.`
            : `${formatCents(-diff)} comes off what's owed, from the latest due lines first.`
        }
        confirmLabel="Update what's owed"
        writeType={null}
        onClose={close}
        onConfirm={async (_, key) => {
          await ledgerApi.syncTotal(d.invoiceId, key);
          onChanged();
        }}
      />
    </Alert>
  );
}

/** Decisions to keep a changed total out of what is owed, active and undone. */
export function KeptDifferencesPanel({ invoice: d, canDecide, onChanged }: { invoice: InvoiceDetail; canDecide: boolean; onChanged: () => void }) {
  const [undo, setUndo] = useState<KeptDifference | null>(null);
  const columns: Column<KeptDifference>[] = [
    {
      key: "when",
      label: "Decided",
      render: (k) => (
        <Box sx={{ minWidth: 140 }}>
          {formatDateTime(k.createdAt)}
          {k.createdByName ? <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>{k.createdByName}</Typography> : null}
        </Box>
      ),
    },
    { key: "diff", label: "Kept out", align: "right", render: (k) => formatCents(k.amountCents, { showPlus: true }) },
    { key: "total", label: "Total then", align: "right", render: (k) => formatCents(k.invoiceTotalCents) },
    { key: "reason", label: "Reason", render: (k) => <Box sx={{ minWidth: 160 }}>{k.reason}</Box> },
    {
      key: "status",
      label: "Status",
      render: (k) =>
        k.status === "active" ? (
          <StatusChip tone="info" label="Not owed" />
        ) : (
          <StatusChip tone="neutral" label={`Undone ${formatLocalDate(k.cancelledAt)}`} title={[k.cancelReason, k.cancelledByName].filter(Boolean).join(" · ") || undefined} />
        ),
    },
    {
      key: "act",
      label: "",
      render: (k) =>
        k.status === "active" && canDecide ? (
          <Button size="small" color="error" onClick={() => setUndo(k)} aria-label={`Undo keeping ${formatCents(k.amountCents)} out of what's owed`}>
            Undo
          </Button>
        ) : null,
    },
  ];
  return (
    <Panel title="Changes to the total" subtitle="Differences someone decided are not owed. Undoing one asks about it again." flush>
      <Box sx={{ p: 1.5 }}>
        <DataTable caption="Changes to the total" rows={d.keptDifferences ?? []} columns={columns} rowKey={(k) => k.id} maxHeight={280} />
      </Box>
      <LedgerActionDrawer
        open={undo !== null}
        title="Undo this decision"
        subtitle={undo ? `${formatCents(undo.amountCents, { showPlus: true })} kept out on ${formatLocalDate(undo.createdAt)}` : undefined}
        description="The difference counts again: the invoice shows as “total changed” and asks what should happen. The decision stays in the history."
        confirmLabel="Undo"
        danger
        reason="required"
        writeType={null}
        onClose={() => setUndo(null)}
        onConfirm={async (reason, key) => {
          if (undo) {
            await ledgerApi.cancelKeptDifference(d.invoiceId, undo.id, key, { reason });
            onChanged();
          }
        }}
      />
    </Panel>
  );
}

const LATER_STATE: Record<LaterItem["state"], { tone: "neutral" | "warn" | "ok"; label: string }> = {
  waiting: { tone: "neutral", label: "Waiting to be received" },
  nothing_received: { tone: "neutral", label: "None received" },
  not_in_stock: { tone: "warn", label: "Received, not in stock" },
  stock_added: { tone: "ok", label: "Added to stock" },
  stock_added_on_receipt: { tone: "ok", label: "In stock when received" },
};

/** Items added later and their stock: received without stock; added here only if they were never counted. */
export function LaterItemsPanel({ invoiceId, canAddStock }: { invoiceId: number; canAddStock: boolean }) {
  const loader = useCallback(() => ledgerApi.laterItems(invoiceId), [invoiceId]);
  const items = useLoad(loader);
  const [adding, setAdding] = useState<LaterItem[] | null>(null);
  const rows = items.data?.rows ?? [];
  const addable = rows.filter((r) => r.state === "not_in_stock");
  const columns: Column<LaterItem>[] = [
    {
      key: "item",
      label: "Item",
      render: (r) => (
        <Box sx={{ minWidth: 160 }}>
          {r.sku}
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            {r.itemName}
          </Typography>
        </Box>
      ),
    },
    { key: "added", label: "Added", render: (r) => formatLocalDate(r.addedAt) },
    { key: "expected", label: "On invoice", align: "right", render: (r) => r.expectedQty },
    { key: "received", label: "Received", align: "right", render: (r) => (r.receivedQty === null ? "—" : r.receivedQty) },
    { key: "stock", label: "Stock now", align: "right", render: (r) => (r.stockNow === null ? "—" : r.stockNow) },
    {
      key: "state",
      label: "Stock",
      render: (r) => {
        const s = LATER_STATE[r.state];
        if (r.state === "stock_added") {
          return (
            <StatusChip
              tone="ok"
              label={`Added ${r.stockAddedQty} on ${formatLocalDate(r.stockAddedAt)}`}
              title={r.stockAddedByName ? `By ${r.stockAddedByName}` : undefined}
            />
          );
        }
        return <StatusChip tone={s.tone} label={s.label} />;
      },
    },
    {
      key: "act",
      label: "",
      render: (r) =>
        r.state === "not_in_stock" && canAddStock ? (
          <Button size="small" onClick={() => setAdding([r])} aria-label={`Add ${r.receivedQty} ${r.sku} to stock`}>
            Add to stock
          </Button>
        ) : null,
    },
  ];
  const total = (adding ?? []).reduce((s, r) => s + (r.receivedQty ?? 0), 0);
  return (
    <Panel
      title="Items added later"
      subtitle="Items found after receiving, added in Receiving or with the Invoice Tracker's retroactive items button. They are received without adding stock; add their stock here only if they were never counted."
      actions={
        canAddStock && addable.length > 1 ? (
          <Button size="small" variant="outlined" onClick={() => setAdding(addable)}>
            Add all {addable.length} received to stock
          </Button>
        ) : undefined
      }
      flush
    >
      <Box sx={{ p: 1.5 }}>
        {items.error && !items.data ? (
          <ErrorState error={items.error} onRetry={items.reload} title="The items added later could not be loaded." />
        ) : !items.data ? (
          <LoadingState label="Loading items added later" />
        ) : (
          <DataTable caption="Items added later" rows={rows} columns={columns} rowKey={(r) => r.rowId} maxHeight={360} empty="No items were added later." />
        )}
      </Box>
      <LedgerActionDrawer
        open={adding !== null}
        title="Add to stock"
        subtitle={adding ? `${adding.length} item${adding.length === 1 ? "" : "s"}, ${total} unit${total === 1 ? "" : "s"}` : undefined}
        description={
          <>
            <Box component="ul" sx={{ mt: 0, pl: 2.5 }}>
              {(adding ?? []).slice(0, 10).map((r) => (
                <li key={r.rowId}>
                  {r.receivedQty} × {r.sku}
                  {r.stockNow !== null ? `: stock ${r.stockNow} → ${r.stockNow + (r.receivedQty ?? 0)}` : ""}
                </li>
              ))}
              {(adding?.length ?? 0) > 10 && <li>and {(adding?.length ?? 0) - 10} more</li>}
            </Box>
            Only if these items are on the shelf and were never counted: when they were received, stock wasn&apos;t added. This can&apos;t be undone
            here; a mistake is corrected with a stock adjustment.
          </>
        }
        confirmLabel="Add to stock"
        writeType={null}
        onClose={() => setAdding(null)}
        onConfirm={async (_, key) => {
          if (adding) {
            await ledgerApi.addLaterStock(invoiceId, key, adding.map((r) => r.rowId));
            items.reload();
          }
        }}
      />
    </Panel>
  );
}
