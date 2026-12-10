// One invoice's receiving (Release 5): choose add to stock or record only, count each line (a reason when it differs
// from the invoice), receive the counted lines, and add items found later. Every step goes through the same receiving
// service as the Invoice Tracker. Before the receiving opening the page only shows the invoice's receiving.
import { useCallback, useMemo, useState } from "react";
import { Link as RouterLink, useParams } from "react-router-dom";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import ArrowBackIcon from "@mui/icons-material/ArrowBack";
import { DataTable, KpiRow, KpiTile, StatusChip, formatCents, receivingStatus, tokens, type Column } from "../ui";
import { usePurchasingAccess } from "../context";
import { useLoad } from "../shared/useLoad";
import { OldRecordNote, OldTag } from "../shared/oldData";
import { EmptyState, ErrorState, LoadingState } from "../shared/states";
import { Panel } from "../shared/Panel";
import { formatDate, formatDateTime, formatLocalDate } from "../shared/dates";
import { LedgerActionDrawer } from "../ledger/drawers/LedgerActionDrawer";
import { receivingApi, type ReceivingLine, type ReceivingView } from "./receivingApi";
import { LINE_STATUS, differenceText, notReadyText, reasonLabel, receivableLines, stockEffect } from "./format";
import { CountDrawer, ItemsLaterDrawer, StartDrawer } from "./ReceivingDrawers";

type Open = null | "start" | "verifyAll" | "receive" | "later";

export default function ReceivingPage() {
  const { invoiceId } = useParams();
  const id = Number(invoiceId);
  const valid = Number.isInteger(id) && id > 0;
  const access = usePurchasingAccess();
  const loader = useCallback(() => receivingApi.invoice(id), [id]);
  const page = useLoad(valid ? loader : null);
  const [open, setOpen] = useState<Open>(null);
  const [counting, setCounting] = useState<ReceivingLine | null>(null);
  const [receiving, setReceiving] = useState<ReceivingLine[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const v = page.data;
  const saved = useCallback(
    (next: ReceivingView) => {
      page.setData(next);
      if (next.result?.replayed) setNotice("This was already saved; nothing was done twice.");
      else setNotice(null);
    },
    [page]
  );

  const canWrite = Boolean(v?.access.open && access.write("receiving"));
  const showPrices = Boolean(v?.access.canSeeCosts);

  const columns: Column<ReceivingLine>[] = useMemo(() => {
    const cols: Column<ReceivingLine>[] = [
      {
        key: "item",
        label: "Item",
        render: (l) => (
          <Box sx={{ minWidth: 170 }}>
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center" }}>
              <Box component="span" sx={{ fontWeight: 600 }}>
                {l.sku}
              </Box>
              {l.label && <StatusChip tone="info" label={l.label} title="This SKU is on more than one line of the invoice (different prices, or added later)." />}
              {l.addedLater && <StatusChip tone="neutral" label="Added later" title="Received without stock; its stock is added on the invoice page." />}
            </Box>
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {l.itemName}
            </Typography>
          </Box>
        ),
      },
      { key: "expected", label: "On invoice", align: "right", render: (l) => l.expectedQty },
      {
        key: "counted",
        label: "Counted",
        align: "right",
        render: (l) =>
          l.countedQty === null ? (
            "—"
          ) : (
            <Box>
              <Box sx={{ fontWeight: 600 }}>
                {l.countedQty}
                {l.difference ? (
                  <Box component="span" sx={{ ml: 0.75, color: l.difference < 0 ? tokens.tone.bad.fg : tokens.tone.warn.fg }}>
                    {differenceText(l.difference)}
                  </Box>
                ) : null}
              </Box>
              {l.difference ? (
                <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, whiteSpace: "nowrap" }}>
                  {reasonLabel(l.reason)}
                </Typography>
              ) : null}
            </Box>
          ),
      },
      {
        key: "status",
        label: "Status",
        render: (l) => (
          <Box sx={{ minWidth: 120 }}>
            <StatusChip {...LINE_STATUS[l.status]} />
            {l.status === "received" && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                {l.receivedQty} on {formatLocalDate(l.receivedAt)}
                {l.receivedByName ? ` by ${l.receivedByName}` : ""}
                {l.stockOnReceipt === false ? (l.stockAddedLater ? " · stock added later" : " · not in stock") : ""}
              </Typography>
            )}
            {l.status === "counted" && l.countedByName && (
              <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                by {l.countedByName}
              </Typography>
            )}
          </Box>
        ),
      },
    ];
    if (showPrices) {
      cols.push({
        key: "price",
        label: "Unit price",
        align: "right",
        render: (l) => (l.unitPriceCents === undefined ? "—" : formatCents(l.unitPriceCents)),
      });
    }
    if (canWrite) {
      cols.push({
        key: "act",
        label: "",
        render: (l) =>
          l.rowId !== null && l.status !== "received" ? (
            <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
              <Button size="small" onClick={() => setCounting(l)} aria-label={`${l.status === "counted" ? "Count again" : "Count"} ${l.sku}${l.label ? `, ${l.label}` : ""}`}>
                {l.status === "counted" ? "Count again" : "Count"}
              </Button>
              {l.status === "counted" && (
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => {
                    setReceiving([l]);
                    setOpen("receive");
                  }}
                  aria-label={`Receive ${l.sku}${l.label ? `, ${l.label}` : ""}`}
                >
                  Receive
                </Button>
              )}
            </Box>
          ) : null,
      });
    }
    return cols;
  }, [showPrices, canWrite]);

  if (!valid) return <ErrorState error={{ status: 404, code: "bad_id", message: "This invoice was not found.", body: {} }} />;
  if (page.error && !v) return <ErrorState error={page.error} onRetry={page.reload} title="This invoice's receiving could not be loaded." />;
  if (!v) return <LoadingState label="Loading the invoice" />;

  const inv = v.invoice;
  const counted = receivableLines(v.lines);
  const notCounted = v.lines.filter((l) => l.status === "not_counted");
  const effect = stockEffect(receiving, inv.recordOnly);
  const canStart = canWrite && v.ready && inv.inboundStatus === "pending";
  const canAddLater = canWrite && v.access.canAddItems && inv.inboundStatus !== "pending";
  const laterLines = v.lines.filter((l) => l.addedLater);

  return (
    <Box>
      <Button component={RouterLink} to="/purchasing/receiving" startIcon={<ArrowBackIcon />} size="small" sx={{ mb: 1 }}>
        Receiving
      </Button>
      <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, mb: 0.5 }}>
        <Typography variant="h2" component="h2">
          Invoice {inv.invoiceNumber}
        </Typography>
        <StatusChip {...receivingStatus[inv.inboundStatus]} />
        {inv.recordOnly && <StatusChip tone="neutral" label="Record only" />}
        {inv.old && <OldTag before={v.oldData?.before} />}
      </Box>
      <Typography variant="body2" sx={{ color: tokens.color.muted, mb: 2 }}>
        {inv.vendorName ?? "No vendor"} · Ordered {formatDate(inv.orderDate)}
        {inv.receivedDate ? ` · Arrived ${formatDate(inv.receivedDate)}` : ""}
        {inv.completedAt ? ` · Finished ${formatLocalDate(inv.completedAt)}${inv.completedByName ? ` by ${inv.completedByName}` : ""}` : ""}
        {access.read("invoices") && (
          <>
            {" · "}
            <Link component={RouterLink} to={`/purchasing/invoices/${inv.invoiceId}`} underline="hover">
              Open the invoice
            </Link>
          </>
        )}
      </Typography>

      {inv.old && v.oldData?.hidden && (
        <Box sx={{ mb: 2 }}>
          <OldRecordNote old={inv.old} oldData={v.oldData} />
        </Box>
      )}
      {!v.access.open && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Read only: this invoice is received in the Invoice Tracker. Receiving moves here with Release 5&apos;s opening step.
        </Alert>
      )}
      {v.access.open && !access.write("receiving") && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Receiving is read only for you here.
        </Alert>
      )}
      {!v.ready && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {notReadyText(v.notReadyReasons)} Fix it on the invoice first.
        </Alert>
      )}
      {notice && (
        <Alert severity="info" sx={{ mb: 2 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      <Box sx={{ mb: 2 }}>
        <KpiRow>
          <KpiTile label="Lines" value={String(v.summary.lines)} note={`${v.summary.unitsExpected} units on the invoice`} />
          <KpiTile label="Counted" value={String(v.summary.counted)} note="Counted, not received yet" tone={v.summary.counted > 0 ? "warn" : undefined} />
          <KpiTile
            label="Received"
            value={`${v.summary.received} of ${v.summary.lines}`}
            note={`${v.summary.unitsReceived} units${v.summary.valueReceivedCents !== undefined ? `, ${formatCents(v.summary.valueReceivedCents)}` : ""}`}
            tone={v.summary.lines > 0 && v.summary.received === v.summary.lines ? "ok" : undefined}
          />
          <KpiTile label="With a difference" value={String(v.summary.withDifference)} tone={v.summary.withDifference > 0 ? "warn" : undefined} note="Counted differently from the invoice" />
        </KpiRow>
      </Box>

      <Box sx={{ display: "grid", gap: 2 }}>
        <Panel
          title="Stock"
          subtitle={
            inv.recordOnly
              ? "Record only: the receipt, prices and history are recorded; stock doesn't change."
              : "Received quantities are added to stock. Items added later are received without stock."
          }
          actions={
            canStart ? (
              <Button variant={v.started ? "outlined" : "contained"} size="small" onClick={() => setOpen("start")}>
                {v.started ? "Change" : "Start receiving"}
              </Button>
            ) : undefined
          }
        >
          <Typography variant="body2" sx={{ color: tokens.color.muted }}>
            {inv.choiceLocked
              ? "Fixed: lines of this invoice have been received."
              : "This can change until the first line is received."}
          </Typography>
        </Panel>

        <Panel
          title="Lines"
          subtitle={
            v.started
              ? "Count each line, then receive the counted lines. If every line matches the invoice, Verify all counts them all in one click. A line can be counted again until it is received."
              : canStart
                ? "Press Start receiving above first. Then count each line, or use Verify all to count every line at its invoiced quantity in one click."
                : "Receiving creates these lines when it starts."
          }
          actions={
            canStart && !v.started ? (
              <Button size="small" variant="outlined" disabled>
                Verify all not counted ({v.lines.length})
              </Button>
            ) : canWrite && v.started ? (
              <>
                {notCounted.length > 0 && (
                  <Button size="small" variant={counted.length > 0 ? "outlined" : "contained"} onClick={() => setOpen("verifyAll")}>
                    Verify all not counted ({notCounted.length})
                  </Button>
                )}
                {counted.length > 0 && (
                  <Button
                    size="small"
                    variant="contained"
                    onClick={() => {
                      setReceiving(counted);
                      setOpen("receive");
                    }}
                  >
                    Receive counted ({counted.length})
                  </Button>
                )}
              </>
            ) : undefined
          }
          flush
        >
          <Box sx={{ p: 1.5 }}>
            {page.error && <ErrorState error={page.error} onRetry={page.reload} title="The page could not be refreshed." />}
            <DataTable
              caption="Receiving lines"
              rows={v.lines}
              columns={columns}
              rowKey={(l) => (l.rowId === null ? `${l.sku}-${l.label ?? ""}` : l.rowId)}
              empty="This invoice has no items."
            />
          </Box>
        </Panel>

        {(canAddLater || laterLines.length > 0) && (
          <Panel
            title="Items found later"
            subtitle="Items that arrived but weren't on the invoice. They are received without stock; their stock is added on the invoice page once checked."
            actions={
              canAddLater ? (
                <Button size="small" variant="outlined" onClick={() => setOpen("later")}>
                  Add items found later
                </Button>
              ) : undefined
            }
          >
            {laterLines.length === 0 ? (
              <Typography variant="body2" sx={{ color: tokens.color.muted }}>
                None on this invoice.
              </Typography>
            ) : (
              <Typography variant="body2">
                {laterLines.length} line{laterLines.length === 1 ? "" : "s"} added later: {laterLines.map((l) => l.sku).join(", ")}.
                {access.read("invoices") && (
                  <>
                    {" "}
                    <Link component={RouterLink} to={`/purchasing/invoices/${inv.invoiceId}`} underline="hover">
                      Their stock, on the invoice page
                    </Link>
                  </>
                )}
              </Typography>
            )}
          </Panel>
        )}

        <Panel title="Receipts" subtitle="Each time lines were received, and by whom.">
          {v.receipts.length === 0 ? (
            <EmptyState title="Nothing received yet." />
          ) : (
            <Box component="ul" sx={{ m: 0, pl: 2.5, display: "grid", gap: 0.5 }}>
              {v.receipts.map((r) => (
                <li key={r.batchId}>
                  <Typography variant="body2">
                    {formatDateTime(r.receivedAt)}: {r.lines} line{r.lines === 1 ? "" : "s"}, {r.units} unit{r.units === 1 ? "" : "s"}
                    {r.receivedByName ? ` by ${r.receivedByName}` : ""}
                  </Typography>
                </li>
              ))}
            </Box>
          )}
        </Panel>
      </Box>

      <StartDrawer open={open === "start"} view={v} onClose={() => setOpen(null)} onSaved={saved} />
      <CountDrawer line={counting} invoiceId={inv.invoiceId} onClose={() => setCounting(null)} onSaved={saved} />
      <LedgerActionDrawer
        open={open === "verifyAll"}
        title="Verify all not counted"
        subtitle={`${notCounted.length} line${notCounted.length === 1 ? "" : "s"}`}
        description="Each line not counted yet is counted at its invoiced quantity. Lines already counted keep their count and reason."
        confirmLabel="Verify all"
        writeType={null}
        onClose={() => setOpen(null)}
        onConfirm={async () => saved(await receivingApi.verifyAll(inv.invoiceId))}
      />
      <LedgerActionDrawer
        open={open === "receive"}
        title={receiving.length === 1 ? `Receive ${receiving[0].sku}` : `Receive ${receiving.length} lines`}
        subtitle={`${effect.units} unit${effect.units === 1 ? "" : "s"} counted`}
        description={
          <>
            <Box component="ul" sx={{ mt: 0, pl: 2.5 }}>
              {receiving.slice(0, 12).map((l) => (
                <li key={l.rowId ?? l.sku}>
                  {l.countedQty} × {l.sku}
                  {l.label ? ` (${l.label})` : ""}
                  {l.addedLater ? ", added later" : ""}
                  {l.difference ? ` (${differenceText(l.difference)}, ${reasonLabel(l.reason).toLowerCase()})` : ""}
                </li>
              ))}
              {receiving.length > 12 && <li>and {receiving.length - 12} more</li>}
            </Box>
            {effect.text} Prices and history are recorded. A receipt can&apos;t be undone here.
          </>
        }
        confirmLabel="Receive"
        writeType={null}
        onClose={() => setOpen(null)}
        onConfirm={async (_reason, key) =>
          saved(
            await receivingApi.receive(
              inv.invoiceId,
              key,
              receiving.map((l) => l.rowId as number)
            )
          )
        }
      />
      <ItemsLaterDrawer open={open === "later"} view={v} onClose={() => setOpen(null)} onSaved={saved} />
    </Box>
  );
}
