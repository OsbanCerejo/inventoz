// Correct SKU (Release 5.3): type the right SKU, check what would change (the server's preview, nothing kept), give a
// reason and confirm. When the wrong product would go below zero the admin must tick that they understand (SC-4).
import { useRef, useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, Table, TableBody, TableCell, TableHead, TableRow, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../ui";
import { TextInput } from "../shared/fields";
import { SaveError } from "../shared/states";
import { useOpenReset } from "../shared/useOpenReset";
import { newRequestKey, toApiError, type ApiError } from "../http";
import { correctionsApi, type CorrectionLine, type CorrectionResult } from "./correctionsApi";
import { REASON_MAX, REASON_MIN, averageText, movesText, negativeText, statusLabel } from "./words";

export function CorrectSkuDrawer({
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
  const [reason, setReason] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [preview, setPreview] = useState<CorrectionResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const key = useRef<{ payload: string; key: string } | null>(null);
  useOpenReset(open, () => {
    setSku("");
    setReason("");
    setUnderstood(false);
    setPreview(null);
    setChecking(false);
    setBusy(false);
    setError(null);
    key.current = null;
  });

  const typed = sku.trim();
  const checked = preview !== null && preview.toSku.toLowerCase() === typed.toLowerCase();
  const reasonText = reason.trim();
  const reasonOk = reasonText.length >= REASON_MIN && reasonText.length <= REASON_MAX;
  const needsConfirm = Boolean(checked && preview?.negative);
  const canSave = checked && reasonOk && (!needsConfirm || understood) && !busy;

  const check = async () => {
    if (!line || !typed) return;
    setChecking(true);
    setError(null);
    setPreview(null);
    setUnderstood(false);
    try {
      setPreview(await correctionsApi.preview({ invoiceId, rowId: line.rowId, fromSku: line.sku, sku: typed }));
    } catch (e) {
      setError(toApiError(e));
    } finally {
      setChecking(false);
    }
  };

  const save = async () => {
    if (!line || !preview) return;
    const body = { invoiceId, rowId: line.rowId, fromSku: line.sku, sku: preview.toSku, reason: reasonText, allowNegative: needsConfirm && understood };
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

  const productRows = preview?.products ?? [];
  return (
    <SideDrawer
      open={open}
      title="Correct SKU"
      subtitle={line ? `${line.sku} · ${line.expectedQty} on the invoice · ${statusLabel(line.status)}` : undefined}
      dirty={!busy && (typed !== "" || reasonText !== "")}
      onClose={onClose}
      width={560}
      actions={
        <Button variant="contained" disabled={!canSave} onClick={save} data-testid="correct-confirm">
          {busy ? "Correcting…" : checked ? `Correct to ${preview?.toSku}` : "Correct"}
        </Button>
      }
    >
      <SaveError error={error} />
      {line && (
        <Typography variant="body2" sx={{ color: tokens.color.muted, mb: 2 }}>
          {line.productName ? `Now: ${line.productName}. ` : ""}
          The line&apos;s name follows the product you choose.
        </Typography>
      )}
      <Box sx={{ display: "flex", gap: 1, alignItems: "flex-start", mb: 2 }}>
        <TextInput
          label="Right SKU"
          value={sku}
          onChange={(v) => {
            setSku(v);
            if (error?.field === "sku") setError(null);
          }}
          autoFocus
          inputProps={{ "data-testid": "correct-sku", maxLength: 100 }}
          error={error?.field === "sku"}
          helperText={error?.field === "sku" ? error.message : "An existing product. Check shows what will change before anything is saved."}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              check();
            }
          }}
        />
        <Button variant="outlined" sx={{ mt: 0.25, flexShrink: 0 }} disabled={!typed || checking} onClick={check} data-testid="correct-check">
          {checking ? "Checking…" : "Check"}
        </Button>
      </Box>

      {checked && preview && (
        <Box data-testid="correct-preview" sx={{ display: "grid", gap: 1.5, mb: 2 }}>
          <Typography variant="body2">
            <strong>{preview.toSku}</strong>
            {preview.toProductName ? ` · ${preview.toProductName}` : ""}
          </Typography>
          <Typography variant="body2">{movesText(preview)}</Typography>
          <Table size="small" aria-label="What changes">
            <TableHead>
              <TableRow>
                <TableCell>Product</TableCell>
                <TableCell align="right">Stock</TableCell>
                <TableCell align="right">Average cost</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {productRows.map((p) => (
                <TableRow key={p.role}>
                  <TableCell>
                    {p.sku}
                    <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
                      {p.role === "wrong" ? "Entered by mistake" : "The right product"}
                    </Typography>
                  </TableCell>
                  <TableCell align="right" sx={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {p.stockBefore === null ? "—" : p.stockBefore === p.stockAfter ? p.stockBefore : `${p.stockBefore} → ${p.stockAfter}`}
                  </TableCell>
                  <TableCell align="right" sx={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {averageText(p.averageBefore, p.averageAfter)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {preview.negative && (
            <Alert severity="warning" data-testid="correct-negative">
              {negativeText(preview.negative)}
              <FormControlLabel
                sx={{ display: "flex", mt: 1 }}
                control={<Checkbox checked={understood} onChange={(e) => setUnderstood(e.target.checked)} inputProps={{ "aria-label": "I understand, go ahead" } as Record<string, string>} />}
                label="I understand, go ahead"
              />
            </Alert>
          )}
          <Typography variant="caption" sx={{ color: tokens.color.muted }}>
            The invoice&apos;s total, payments and credits don&apos;t change. To undo this later, correct the line back.
          </Typography>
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
        error={error?.field === "reason"}
        helperText={error?.field === "reason" ? error.message : `${REASON_MIN} to ${REASON_MAX} characters. Kept with the correction.`}
      />
      {!checked && typed && !checking && (
        <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, mt: 1 }}>
          Click Check to see what this changes.
        </Typography>
      )}
    </SideDrawer>
  );
}
