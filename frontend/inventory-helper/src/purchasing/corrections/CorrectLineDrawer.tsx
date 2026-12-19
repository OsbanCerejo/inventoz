// Correct a line (Release 5.3; quantity and price since Dec 19): change any of the SKU, the quantity on the invoice, the
// quantity received and the unit price, check what that does (the server's preview, nothing kept), give a reason and
// confirm. When a product would go below zero the admin must tick that they understand (SC-4).
import { useRef, useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, Table, TableBody, TableCell, TableHead, TableRow, Typography } from "@mui/material";
import { SideDrawer, formatCents, tokens } from "../ui";
import { FormGrid, MoneyInput, SelectField, TextInput } from "../shared/fields";
import { DetailList } from "../shared/Panel";
import { SaveError } from "../shared/states";
import { formatDateTime } from "../shared/dates";
import { centsOf, centsToInput, intOf } from "../shared/parse";
import { useOpenReset } from "../shared/useOpenReset";
import { newRequestKey, toApiError, type ApiError } from "../http";
import { REASONS } from "../receiving/format";
import { openLinesText } from "../vendors/format";
import { correctionsApi, type CorrectionLine, type CorrectionPreview, type CorrectionResult, type LineChange } from "./correctionsApi";
import { REASON_MAX, REASON_MIN, asksIfOwed, averageText, changeOf, moneyNote, moneyRows, negativeText, statusLabel } from "./words";

const QUANTITY_MAX = 100000;
const numbers = { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" } as const;

export function CorrectLineDrawer({
  invoiceId,
  line,
  onClose,
  onCorrected,
}: {
  invoiceId: number;
  line: CorrectionLine | null;
  onClose: () => void;
  onCorrected: (result: CorrectionResult) => void;
}) {
  const open = line !== null;
  const [sku, setSku] = useState("");
  const [invoiceQty, setInvoiceQty] = useState("");
  const [receivedQty, setReceivedQty] = useState("");
  const [price, setPrice] = useState("");
  const [difference, setDifference] = useState("");
  const [changeStock, setChangeStock] = useState(true);
  const [owed, setOwed] = useState(false);
  const [reason, setReason] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [preview, setPreview] = useState<{ of: string; result: CorrectionPreview } | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const key = useRef<{ payload: string; key: string } | null>(null);
  const asked = useRef(0);
  useOpenReset(open, () => {
    setSku(line?.sku ?? "");
    setInvoiceQty(String(line?.expectedQty ?? ""));
    setReceivedQty(line?.receivedQty === null || line?.receivedQty === undefined ? "" : String(line.receivedQty));
    setPrice(centsToInput(line?.unitPriceCents ?? 0));
    setDifference(line?.differenceReason ?? "");
    setChangeStock(true);
    setOwed(false);
    setReason("");
    setUnderstood(false);
    setPreview(null);
    setChecking(false);
    setBusy(false);
    setError(null);
    key.current = null;
  });

  const received = line !== null && line.receivedQty !== null;
  const typed = {
    sku,
    invoiceQty: intOf(invoiceQty, { min: 1, max: QUANTITY_MAX }),
    receivedQty: received ? intOf(receivedQty, { min: 0, max: QUANTITY_MAX }) : null,
    unitPriceCents: centsOf(price),
  };
  const badInvoiceQty = typeof typed.invoiceQty !== "number";
  const badReceivedQty = received && typeof typed.receivedQty !== "number";
  const valid = sku.trim() !== "" && !badInvoiceQty && !badReceivedQty && typeof typed.unitPriceCents === "number";
  const { change, changed, needsReason } =
    line && valid
      ? changeOf(line, { sku, invoiceQty: typed.invoiceQty as number, receivedQty: typed.receivedQty as number | null, unitPriceCents: typed.unitPriceCents as number, differenceReason: difference })
      : { change: {} as LineChange, changed: false, needsReason: false };
  const ready = valid && changed && (!needsReason || difference !== "");

  const bodyOf = (options: { changeStock: boolean; owed: boolean }) => ({
    invoiceId,
    rowId: line?.rowId ?? 0,
    fromSku: line?.sku ?? "",
    fromInvoiceQty: line?.expectedQty ?? null,
    fromReceivedQty: line?.receivedQty ?? null,
    fromUnitPriceCents: line?.unitPriceCents ?? null,
    ...change,
    ...options,
  });
  // The preview counts only for exactly what is typed now.
  const shown = preview !== null && ready && preview.of === JSON.stringify(bodyOf({ changeStock, owed })) ? preview.result : null;
  // While a choice is checked again, the last figures stay on screen.
  const r = shown ?? (checking && preview ? preview.result : null);

  const reasonText = reason.trim();
  const reasonOk = reasonText.length >= REASON_MIN && reasonText.length <= REASON_MAX;
  const canSave = shown !== null && !checking && reasonOk && (!shown.negative || understood) && !busy;

  const check = async (options = { changeStock, owed }) => {
    if (!line || !ready) return;
    const body = bodyOf(options);
    asked.current += 1;
    const mine = asked.current;
    setChecking(true);
    setError(null);
    setUnderstood(false);
    try {
      const result = await correctionsApi.preview(body);
      if (asked.current === mine) setPreview({ of: JSON.stringify(body), result });
    } catch (e) {
      if (asked.current !== mine) return;
      setPreview(null);
      setError(toApiError(e));
    } finally {
      if (asked.current === mine) setChecking(false);
    }
  };
  const enterChecks = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    check();
  };

  const save = async () => {
    if (!shown) return;
    const body = { ...bodyOf({ changeStock, owed }), reason: reasonText, allowNegative: Boolean(shown.negative) && understood };
    // The same request key for the same details, so a retry after a lost answer never corrects twice.
    const payload = JSON.stringify(body);
    if (!key.current || key.current.payload !== payload) key.current = { payload, key: newRequestKey("fix") };
    setBusy(true);
    setError(null);
    try {
      onCorrected(await correctionsApi.correct(key.current.key, body));
      onClose();
    } catch (e) {
      const err = toApiError(e, { write: true });
      // The stock changed since the check (more was sold): show the new figures and ask again.
      if (err.code === "negative_stock") setPreview(null);
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: string) => (error?.field === field ? error.message : null);
  const note = r?.money ? moneyNote(r.money, r.vendorName) : null;
  return (
    <SideDrawer
      open={open}
      title="Correct line"
      subtitle={line ? [line.sku, line.productName, statusLabel(line.status)].filter(Boolean).join(" · ") : undefined}
      dirty={!busy && (changed || reasonText !== "")}
      onClose={onClose}
      width={600}
      actions={
        <Button variant="contained" disabled={!canSave} onClick={save} data-testid="correct-confirm">
          {busy ? "Correcting…" : "Correct"}
        </Button>
      }
    >
      <SaveError error={error} />
      <Box sx={{ mb: 2 }}>
        <FormGrid>
          <Box className="span">
            <TextInput
              label="SKU"
              value={sku}
              onChange={setSku}
              onKeyDown={enterChecks}
              inputProps={{ "data-testid": "correct-sku", maxLength: 100 }}
              error={fieldError("sku") !== null}
              helperText={fieldError("sku") ?? undefined}
            />
          </Box>
          <TextInput
            label="Quantity on the invoice"
            value={invoiceQty}
            onChange={setInvoiceQty}
            onKeyDown={enterChecks}
            inputProps={{ "data-testid": "correct-invoice-qty", inputMode: "numeric" }}
            error={badInvoiceQty || fieldError("invoiceQty") !== null}
            helperText={badInvoiceQty ? "A whole number, 1 or more" : fieldError("invoiceQty") ?? " "}
          />
          {received ? (
            <TextInput
              label="Quantity received"
              value={receivedQty}
              onChange={setReceivedQty}
              onKeyDown={enterChecks}
              inputProps={{ "data-testid": "correct-received-qty", inputMode: "numeric" }}
              error={badReceivedQty || fieldError("receivedQty") !== null}
              helperText={badReceivedQty ? "A whole number, 0 or more" : fieldError("receivedQty") ?? " "}
            />
          ) : (
            <Box />
          )}
          <MoneyInput label="Unit price" value={price} onChange={setPrice} onKeyDown={enterChecks} inputProps={{ "data-testid": "correct-price" }} error={fieldError("unitPriceCents") !== null} />
          {needsReason ? (
            <SelectField
              label="Why received differs"
              value={difference}
              onChange={setDifference}
              options={REASONS}
              emptyLabel="Choose a reason"
              error={fieldError("differenceReason") !== null}
              helperText={fieldError("differenceReason") ?? undefined}
              inputProps={{ "data-testid": "correct-difference" }}
            />
          ) : (
            <Box />
          )}
        </FormGrid>
        <Button variant="outlined" disabled={!ready || checking || shown !== null} onClick={() => check()} data-testid="correct-check" sx={{ mt: 1 }}>
          {checking ? "Checking…" : "Check what changes"}
        </Button>
      </Box>

      {r && (
        <Box data-testid="correct-preview" sx={{ display: "grid", gap: 2, mb: 2, opacity: shown ? 1 : 0.6 }}>
          {r.status === "received" ? (
            <Box>
              <Table size="small" aria-label="What changes">
                <TableHead>
                  <TableRow>
                    <TableCell>Product</TableCell>
                    <TableCell align="right">Stock</TableCell>
                    <TableCell align="right">Average cost</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {r.products.map((p) => (
                    <TableRow key={p.role}>
                      <TableCell>
                        {p.sku}
                        {p.role !== "same" && (
                          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                            {p.role === "wrong" ? "Entered by mistake" : r.toProductName ?? "The right product"}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right" sx={numbers}>
                        {p.stockBefore === null ? "—" : p.stockBefore === p.stockAfter ? p.stockBefore : `${p.stockBefore} → ${p.stockAfter}`}
                      </TableCell>
                      <TableCell align="right" sx={numbers}>
                        {averageText(p.averageBefore, p.averageAfter)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {r.stockChanges.length > 0 && (
                <Box sx={{ mt: 1 }}>
                  {r.handChanges.count > 0 && (
                    <Alert severity="warning" data-testid="correct-hand-changes">
                      The stock was changed by hand since this line was received:
                      <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                        {r.handChanges.changes.map((c, n) => (
                          <li key={n}>
                            {c.sku} {c.before} → {c.after}, {formatDateTime(c.at)}
                            {c.userName ? `, ${c.userName}` : ""}
                          </li>
                        ))}
                        {r.handChanges.count > r.handChanges.changes.length && <li>and {r.handChanges.count - r.handChanges.changes.length} more</li>}
                      </Box>
                      If that already fixed this mistake, untick &quot;Change the stock&quot;.
                    </Alert>
                  )}
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={changeStock}
                        disabled={checking}
                        onChange={(e) => {
                          setChangeStock(e.target.checked);
                          check({ changeStock: e.target.checked, owed });
                        }}
                      />
                    }
                    label="Change the stock"
                  />
                </Box>
              )}
            </Box>
          ) : (
            <Typography variant="body2">
              {r.countCleared ? "This line was counted but not received. Count it again in Receiving after this." : "This line isn't received yet, so the stock and the average cost don't change."}
            </Typography>
          )}

          {r.money && (
            <Box data-testid="correct-money">
              <DetailList items={moneyRows(r.money)} />
              {asksIfOwed(r.money) && (
                <FormControlLabel
                  sx={{ mt: 0.5 }}
                  control={
                    <Checkbox
                      checked={owed}
                      disabled={checking}
                      onChange={(e) => {
                        setOwed(e.target.checked);
                        check({ changeStock, owed: e.target.checked });
                      }}
                    />
                  }
                  label={`The extra ${formatCents(r.money.differenceCents)} is owed to ${r.vendorName ?? "the vendor"}`}
                />
              )}
              {note && (
                <Typography variant="body2" sx={{ mt: 1 }}>
                  {note}
                </Typography>
              )}
              {r.money.otherInvoices.length > 0 && (
                <Box sx={{ mt: 1 }} data-testid="correct-other-invoices">
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    New due dates from the credit limit
                  </Typography>
                  <Box component="ul" sx={{ m: 0, pl: 2.5, typography: "body2" }}>
                    {r.money.otherInvoices.map((i) => (
                      <li key={i.invoiceId}>
                        Invoice {i.invoiceNumber}: {openLinesText(i.after)} (now {openLinesText(i.before)})
                      </li>
                    ))}
                  </Box>
                </Box>
              )}
            </Box>
          )}

          {r.negative && (
            <Alert severity="warning" data-testid="correct-negative">
              {negativeText(r.negative)}
              <FormControlLabel
                sx={{ display: "flex", mt: 1 }}
                control={<Checkbox checked={understood} onChange={(e) => setUnderstood(e.target.checked)} inputProps={{ "aria-label": "I understand, go ahead" } as Record<string, string>} />}
                label="I understand, go ahead"
              />
            </Alert>
          )}
        </Box>
      )}

      <TextInput
        label="Why is this line corrected?"
        value={reason}
        onChange={setReason}
        multiline
        minRows={2}
        required
        inputProps={{ "data-testid": "correct-reason", maxLength: REASON_MAX }}
        error={fieldError("reason") !== null}
        helperText={fieldError("reason") ?? `${REASON_MIN} to ${REASON_MAX} characters`}
      />
    </SideDrawer>
  );
}
