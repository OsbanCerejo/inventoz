import { useEffect, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  InputAdornment,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import { Search as SearchIcon } from "@mui/icons-material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import { money, plural, productLabel, type OurProduct, type SearchOffer } from "./priceListLogic";
import UpcLink from "./UpcLink";

type Props = {
  /** One vendor line, or every vendor's item on a card that isn't matched yet (they share a UPC). */
  offers: SearchOffer[] | null;
  token: string | null;
  onClose: () => void;
  /** Called after a link is saved or removed, so the page can refresh its results. */
  onChanged: () => void;
};

const firstWord = (text: string) => text.trim().split(/\s+/)[0] || "";

/**
 * "Link to our product": pick which of our products a vendor's item is. The link is remembered for that vendor's
 * item and still applies when the vendor sends a new list. Opened from a card that isn't matched, it links every
 * vendor's item on the card at once (each is still remembered for its own vendor).
 */
const LinkProductDialog = ({ offers, token, onClose, onChanged }: Props) => {
  const offer = offers && offers.length > 0 ? offers[0] : null;
  const count = offers ? offers.length : 0;
  const many = count > 1;
  const vendorNames = (offers || []).map((item) => item.vendorName).join(", ");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<OurProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const requestRef = useRef(0);

  useEffect(() => {
    if (offer) {
      setQuery(firstWord(offer.productName));
      setResults([]);
    }
  }, [offer]);

  useEffect(() => {
    if (!offer || !token) return;
    const text = query.trim();
    if (!text) {
      requestRef.current += 1;
      setResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      try {
        setSearching(true);
        const response = await axios.get<{ products: OurProduct[] }>(getApiUrl("api/price-list/products"), {
          params: { query: text },
          headers: { Authorization: `Bearer ${token}` },
        });
        if (requestId === requestRef.current) setResults(response.data.products || []);
      } catch (error) {
        if (requestId === requestRef.current) toast.error(apiError(error, "Failed to look up our products."));
      } finally {
        if (requestId === requestRef.current) setSearching(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query, offer, token]);

  const current = !many && offer?.ours?.length === 1 && offer.linkId ? offer.ours[0] : null;

  const link = async (product: OurProduct) => {
    if (!offers || offers.length === 0) return;
    try {
      setSaving(true);
      const response = await axios.post<{ message: string }>(
        getApiUrl("api/price-list/links"),
        { offerIds: offers.map((item) => item.id), sku: product.sku },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      toast.success(response.data.message || "Linked.");
      onChanged();
      onClose();
    } catch (error) {
      toast.error(apiError(error, "Failed to link the item."));
    } finally {
      setSaving(false);
    }
  };

  const unlink = async () => {
    if (!offer?.linkId) return;
    try {
      setSaving(true);
      const response = await axios.delete<{ message: string }>(getApiUrl(`api/price-list/links/${offer.linkId}`), {
        headers: { Authorization: `Bearer ${token}` },
      });
      toast.success(response.data.message || "Link removed.");
      onChanged();
      onClose();
    } catch (error) {
      toast.error(apiError(error, "Failed to remove the link."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(offer)} onClose={saving ? undefined : onClose} maxWidth="md" fullWidth>
      <DialogTitle>Link to our product</DialogTitle>
      <DialogContent dividers>
        {offer && (
          <Stack spacing={2}>
            <Paper variant="outlined" sx={{ p: 1.5 }}>
              <Typography variant="body2" color="text.secondary">
                {many ? `${plural(count, "vendor's item", "vendors' items")}: ${vendorNames}` : `${offer.vendorName}'s item`}
              </Typography>
              <Typography fontWeight={700}>{offer.productName}</Typography>
              <Typography variant="body2" color="text.secondary">
                {offer.brand ? `${offer.brand} · ` : null}
                {offer.upc ? <UpcLink upc={offer.upc} /> : "No UPC"}
                {many ? null : ` · ${money(offer.price)}`}
              </Typography>
            </Paper>

            {current ? (
              <Alert
                severity="info"
                action={
                  <Button color="inherit" size="small" onClick={unlink} disabled={saving}>
                    Remove link
                  </Button>
                }
              >
                Linked by hand to {productLabel(current)}. Removing the link goes back to matching by UPC.
              </Alert>
            ) : (
              <Typography variant="body2" color="text.secondary">
                {many
                  ? `Pick which of our products this is. It's remembered for each of these vendors' items (${vendorNames}), including on their next lists.`
                  : `Pick which of our products this is. It's remembered for ${offer.vendorName}'s item, including on their next lists.`}
              </Typography>
            )}

            <TextField
              autoFocus
              label="Search our products by SKU, UPC, brand or name"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              InputProps={{
                startAdornment: (
                  <InputAdornment position="start">
                    <SearchIcon fontSize="small" />
                  </InputAdornment>
                ),
                endAdornment: searching ? <CircularProgress size={18} /> : null,
              }}
            />

            {!searching && query.trim() && results.length === 0 ? (
              <Alert severity="info">No product of ours matched. Try fewer words, or the SKU.</Alert>
            ) : null}

            {results.length > 0 && (
              <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 360 }}>
                <Table size="small" stickyHeader>
                  <TableBody>
                    {results.map((product) => (
                      <TableRow key={product.sku} hover>
                        <TableCell>
                          <Typography variant="body2" fontWeight={600}>
                            {productLabel(product)}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {product.upc ? `UPC ${product.upc}` : "No UPC"} · {product.onHand} on hand
                          </Typography>
                        </TableCell>
                        <TableCell align="right">
                          <Button size="small" variant="contained" disabled={saving} onClick={() => link(product)}>
                            Link
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          Cancel
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default LinkProductDialog;
