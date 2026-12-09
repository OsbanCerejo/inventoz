import { useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { Add as AddIcon, Edit as EditIcon, Link as LinkIcon, Search as SearchIcon } from "@mui/icons-material";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  IconButton,
  InputAdornment,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import {
  groupOffers,
  isBestPrice,
  lastPaidText,
  money,
  plural,
  productLabel,
  stockLine,
  type OfferGroup,
  type SearchOffer,
} from "./priceListLogic";

type SearchResponse = { offers: SearchOffer[]; total: number; limit: number };

type Props = {
  token: string | null;
  canEdit: boolean;
  /** Vendors with an active list, for the vendor filter. */
  activeVendorNames: string[];
  brands: string[];
  /** Changes when the results must be fetched again (a list uploaded or removed, an item linked). */
  searchNonce: number;
  /** Adds the offer to the shared cart; true when it was added. */
  onAdd: (offerId: number, quantity: number) => Promise<boolean>;
  /** Opens "Link to our product" for the offer. */
  onLink: (offer: SearchOffer) => void;
};

/** The card's heading: our product(s) with stock and sales, or the vendor's item when it isn't matched to ours. */
const CardHeading = ({ group }: { group: OfferGroup }) => {
  const first = group.offers[0];
  const vendors = group.offers.length > 1 ? `${plural(group.offers.length, "vendor", "vendors")}, cheapest first` : null;
  if (group.ours.length === 0) {
    return (
      <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={1}>
        <Box>
          {first.brand && (
            <Typography variant="caption" color="text.secondary" component="div">
              {first.brand}
            </Typography>
          )}
          <Typography variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.3 }}>
            {first.productName}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {[group.upc ? `UPC ${group.upc}` : "No UPC", vendors].filter(Boolean).join(" · ")}
          </Typography>
        </Box>
        <Typography variant="body2" color="warning.dark" fontWeight={600}>
          Not matched to our products
        </Typography>
      </Stack>
    );
  }
  return (
    <Stack spacing={0.5}>
      {group.ours.map((product) => (
        <Stack key={product.sku} direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={1}>
          <Typography variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.3 }}>
            {productLabel(product)}
          </Typography>
          <Typography variant="body2" color={product.onHand <= 0 ? "error.main" : "text.secondary"} sx={{ whiteSpace: "nowrap" }}>
            {stockLine(product)}
          </Typography>
        </Stack>
      ))}
      {vendors && (
        <Typography variant="caption" color="text.secondary">
          {vendors}
        </Typography>
      )}
    </Stack>
  );
};

/**
 * The "Find and compare" tab: search every active vendor list, one card per product with its vendors cheapest
 * first, our stock once at the top, and "Link to our product" on items that aren't matched.
 */
const SearchPanel = ({ token, canEdit, activeVendorNames, brands, searchNonce, onAdd, onLink }: Props) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [vendorFilter, setVendorFilter] = useState<string[]>([]);
  const [brandFilter, setBrandFilter] = useState("");
  const [results, setResults] = useState<SearchOffer[]>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(500);
  const [searching, setSearching] = useState(false);
  const [rowQuantities, setRowQuantities] = useState<Record<number, string>>({});
  const requestRef = useRef(0);

  // A removed list's vendor leaves the filter.
  useEffect(() => {
    setVendorFilter((prev) => {
      const kept = prev.filter((name) => activeVendorNames.includes(name));
      return kept.length === prev.length ? prev : kept;
    });
  }, [activeVendorNames]);

  // Words, vendors and brand; cheapest first. A newer search always wins over a slower older one.
  useEffect(() => {
    if (!token) return;
    const query = searchQuery.trim();
    const brand = brandFilter.trim();
    if (!query && vendorFilter.length === 0 && !brand) {
      requestRef.current += 1;
      setResults([]);
      setTotal(0);
      setSearching(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      try {
        setSearching(true);
        const response = await axios.get<SearchResponse>(getApiUrl("api/price-list/search"), {
          params: { query, vendors: vendorFilter, brand },
          headers: { Authorization: `Bearer ${token}` },
        });
        if (requestId !== requestRef.current) return;
        setResults(response.data.offers || []);
        setTotal(response.data.total || 0);
        setLimit(response.data.limit || 500);
      } catch (error) {
        if (requestId === requestRef.current) toast.error(apiError(error, "Failed to search price lists."));
      } finally {
        if (requestId === requestRef.current) setSearching(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchQuery, vendorFilter, brandFilter, token, searchNonce]);

  const groups = useMemo(() => groupOffers(results), [results]);
  const searched = Boolean(searchQuery.trim() || vendorFilter.length > 0 || brandFilter.trim());

  const add = async (offer: SearchOffer) => {
    const raw = Number(rowQuantities[offer.id] || 1);
    const quantity = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
    if (await onAdd(offer.id, quantity)) {
      setRowQuantities((prev) => {
        const next = { ...prev };
        delete next[offer.id];
        return next;
      });
    }
  };

  return (
    <Box>
      <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
        <TextField
          label="Search by name, UPC, brand or vendor"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
          sx={{ flex: 2 }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            ),
            endAdornment: searching ? <CircularProgress size={18} /> : null,
          }}
        />
        <Autocomplete
          multiple
          options={activeVendorNames}
          value={vendorFilter}
          onChange={(_, value) => setVendorFilter(value)}
          sx={{ flex: 1.5 }}
          renderInput={(params) => <TextField {...params} label="Vendors" placeholder={vendorFilter.length ? "" : "All vendors"} />}
        />
        <Autocomplete
          freeSolo
          options={brands}
          inputValue={brandFilter}
          onInputChange={(_, value) => setBrandFilter(value)}
          sx={{ flex: 1 }}
          renderInput={(params) => <TextField {...params} label="Brand" placeholder="All brands" />}
        />
      </Stack>

      <Box sx={{ mt: 2 }}>
        {!searched && (
          <Typography variant="body2" color="text.secondary">
            Type a name, UPC or brand to see what each vendor charges, cheapest first, beside our stock.
          </Typography>
        )}
        {searched && !searching && results.length < 1 && <Alert severity="info">No active offers matched that search.</Alert>}
        {results.length > 0 && (
          <Typography variant="body2" color="text.secondary">
            {total > limit
              ? `Showing the cheapest ${limit} of ${total} matches. Add a word or a filter to narrow it.`
              : `${plural(total, "match", "matches")} in ${plural(groups.length, "product", "products")}, cheapest first.`}
          </Typography>
        )}
      </Box>

      <Stack spacing={1.5} sx={{ mt: 1.5 }}>
        {groups.map((group) => (
          <Paper key={group.key} variant="outlined" sx={{ p: 1.5 }}>
            <CardHeading group={group} />
            <Table size="small" sx={{ mt: 1, "& td": { borderBottom: 0, borderTop: 1, borderColor: "divider" } }}>
              <TableBody>
                {group.offers.map((offer) => {
                  const best = isBestPrice(group, offer);
                  const paid = lastPaidText(offer.price, offer.ours?.[0]);
                  const matched = (offer.ours || []).length > 0;
                  return (
                    <TableRow key={offer.id}>
                      <TableCell sx={{ width: "36%", pl: 0 }}>
                        <Stack direction="row" spacing={0.5} alignItems="center" useFlexGap flexWrap="wrap">
                          <Typography variant="body2" fontWeight={600}>
                            {offer.vendorName}
                          </Typography>
                          {offer.linkId ? <Chip label="Linked by hand" size="small" variant="outlined" color="primary" /> : null}
                          {canEdit && matched && (
                            <Tooltip title={offer.linkId ? "Change or remove the link" : "Link to a different product of ours"}>
                              <IconButton
                                size="small"
                                aria-label={`Change our product for ${offer.productName} from ${offer.vendorName}`}
                                onClick={() => onLink(offer)}
                              >
                                <EditIcon fontSize="inherit" />
                              </IconButton>
                            </Tooltip>
                          )}
                        </Stack>
                        {matched && (
                          <Typography variant="caption" color="text.secondary" component="div">
                            “{offer.productName}”{offer.upc ? ` · UPC ${offer.upc}` : " · no UPC"}
                          </Typography>
                        )}
                        {!matched && group.offers.length > 1 && offer.productName !== group.offers[0].productName && (
                          <Typography variant="caption" color="text.secondary" component="div">
                            “{offer.productName}”
                          </Typography>
                        )}
                        {canEdit && !matched && (
                          <Button size="small" startIcon={<LinkIcon fontSize="small" />} onClick={() => onLink(offer)} sx={{ px: 0.5, minWidth: 0 }}>
                            Link to our product
                          </Button>
                        )}
                      </TableCell>
                      <TableCell sx={{ width: "26%" }}>
                        <Stack direction="row" spacing={1} alignItems="center">
                          <Typography variant="body2" fontWeight={600}>
                            {money(offer.price)}
                          </Typography>
                          {best && <Chip label="Best price" size="small" color="success" />}
                        </Stack>
                        {paid && (
                          <Typography
                            variant="caption"
                            component="div"
                            color={paid.direction === "down" ? "success.main" : paid.direction === "up" ? "error.main" : "text.secondary"}
                          >
                            {paid.text}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell sx={{ width: "12%" }}>
                        <Typography variant="body2" color="text.secondary">
                          {offer.availableQty === null || offer.availableQty === undefined ? "-" : `${offer.availableQty} avail.`}
                        </Typography>
                      </TableCell>
                      <TableCell sx={{ width: 110 }}>
                        <TextField
                          size="small"
                          type="number"
                          placeholder="1"
                          disabled={!canEdit}
                          inputProps={{ min: 1, step: 1, "aria-label": `Quantity of ${offer.productName} from ${offer.vendorName}` }}
                          value={rowQuantities[offer.id] ?? ""}
                          onChange={(event) => setRowQuantities((prev) => ({ ...prev, [offer.id]: event.target.value }))}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && canEdit) add(offer);
                          }}
                        />
                      </TableCell>
                      <TableCell align="right" sx={{ pr: 0 }}>
                        <Button variant="contained" size="small" startIcon={<AddIcon />} disabled={!canEdit} onClick={() => add(offer)}>
                          Add
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </Paper>
        ))}
      </Stack>
    </Box>
  );
};

export default SearchPanel;
