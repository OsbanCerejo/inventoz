// New labels with the new SKU, printed before the change so they are ready to put on right after it. The same label as
// the product page's.
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from "@mui/material";
import { useReactToPrint } from "react-to-print";
import PrintableLabel from "../components/PrintableLabel";
import { api } from "./api";
import { LABELS_MAX, labelCopies, withNewSku, type Pair } from "./logic";

type Label = ComponentProps<typeof PrintableLabel>;

export function LabelsDialog({ pair, stock, onClose }: { pair: Pair | null; stock: number; onClose: () => void }) {
  const [data, setData] = useState<{ product: Label["product"]; details: Label["productDetails"] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [copies, setCopies] = useState("1");
  const sheet = useRef<HTMLDivElement>(null);
  const from = pair?.from;

  useEffect(() => {
    if (!from) return undefined;
    let live = true;
    setData(null);
    setFailed(false);
    setCopies(String(labelCopies(stock)));
    api
      .labelData(from)
      .then((d) => live && (d.product ? setData(d) : setFailed(true)))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [from, stock]);

  const n = Number(copies);
  const valid = Number.isInteger(n) && n >= 1 && n <= LABELS_MAX;
  const print = useReactToPrint({ content: () => sheet.current, documentTitle: `Label-${pair?.to}` });
  const product = data && pair ? withNewSku(data.product, pair.to) : null;

  return (
    <Dialog open={pair !== null} onClose={onClose} maxWidth="md">
      <DialogTitle sx={{ fontWeight: 700, fontSize: 17 }}>Labels for {pair?.to}</DialogTitle>
      <DialogContent>
        {failed && <Alert severity="error">The product could not be read. Close this and try again.</Alert>}
        {!failed && !product && <CircularProgress size={24} />}
        {product && data && (
          <>
            <TextField
              label="How many"
              value={copies}
              onChange={(e) => setCopies(e.target.value.trim())}
              size="small"
              error={!valid}
              helperText={valid ? `${stock} in stock` : `1 to ${LABELS_MAX}`}
              inputProps={{ inputMode: "numeric", "data-testid": "sku-label-copies" }}
              sx={{ mt: 1, mb: 2, width: 160 }}
            />
            <Box sx={{ border: "1px solid #cbd5e1", borderRadius: 1, overflow: "auto", maxWidth: "100%" }} data-testid="sku-label">
              <PrintableLabel product={product} productDetails={data.details || {}} />
            </Box>
            <Box sx={{ display: "none" }}>
              <div ref={sheet}>
                {Array.from({ length: valid ? n : 0 }, (_, i) => (
                  <div key={i} style={{ breakAfter: i < n - 1 ? "page" : "auto" }}>
                    <PrintableLabel product={product} productDetails={data.details || {}} />
                  </div>
                ))}
              </div>
            </Box>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
        <Button variant="contained" disabled={!product || !valid} onClick={print} data-testid="sku-label-print">
          Print
        </Button>
      </DialogActions>
    </Dialog>
  );
}
