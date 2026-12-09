import { useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  FormControlLabel,
  InputAdornment,
  MenuItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import { Add as AddIcon, Search as SearchIcon } from "@mui/icons-material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import {
  filterReorder,
  lastPaidText,
  money,
  productLabel,
  reorderReason,
  salesMonthsLabel,
  type ReorderOffer,
  type ReorderResponse,
  type ReorderRow,
} from "./priceListLogic";

type Props = {
  token: string | null;
  canEdit: boolean;
  /** Changes whenever the cart changes, so "In cart" and "Buy" stay current. */
  cartKey: string;
  /** Adds the offer to the shared cart; true when it was added. */
  onAdd: (offerId: number, quantity: number) => Promise<boolean>;
};

const offerLabel = (offer: ReorderOffer) =>
  [offer.vendorName, money(offer.price), offer.availableQty === null ? null : `${offer.availableQty} avail.`]
    .filter(Boolean)
    .join(" · ");

const ROWS_PER_PAGE = 50;

/**
 * The Reorder tab: our products below their minimum or running out within the chosen weeks, what to buy, and the
 * cheapest vendor offer for each (another vendor can be picked).
 */
const ReorderPanel = ({ token, canEdit, cartKey, onAdd }: Props) => {
  const [weeksInput, setWeeksInput] = useState("4");
  const [data, setData] = useState<ReorderResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState("");
  const [onlyWithOffers, setOnlyWithOffers] = useState(false);
  const [page, setPage] = useState(0);
  const [chosenOffer, setChosenOffer] = useState<Record<string, number>>({});
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState<string | null>(null);
  const requestRef = useRef(0);

  const weeks = Math.min(26, Math.max(1, Math.round(Number(weeksInput)) || 4));

  useEffect(() => {
    if (!token) return;
    const timer = window.setTimeout(async () => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      try {
        setLoading(true);
        const response = await axios.get<ReorderResponse>(getApiUrl("api/price-list/reorder"), {
          params: { weeks },
          headers: { Authorization: `Bearer ${token}` },
        });
        if (requestId === requestRef.current) setData(response.data);
      } catch (error) {
        if (requestId === requestRef.current) toast.error(apiError(error, "Failed to load the reorder list."));
      } finally {
        if (requestId === requestRef.current) setLoading(false);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [token, weeks, cartKey]);

  const rows = useMemo(() => filterReorder(data?.rows || [], { text, onlyWithOffers }), [data, text, onlyWithOffers]);
  const pageRows = rows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE);

  useEffect(() => setPage(0), [text, onlyWithOffers, weeks]);

  const offerFor = (row: ReorderRow): ReorderOffer | null =>
    row.offers.find((offer) => offer.offerId === chosenOffer[row.sku]) || row.offers[0] || null;

  const quantityFor = (row: ReorderRow) => quantities[row.sku] ?? (row.toBuy > 0 ? String(row.toBuy) : "");

  const add = async (row: ReorderRow) => {
    const offer = offerFor(row);
    const quantity = Math.floor(Number(quantityFor(row)));
    if (!offer) return;
    if (!Number.isFinite(quantity) || quantity < 1) {
      toast.error("Enter how many to buy.");
      return;
    }
    setAdding(row.sku);
    const added = await onAdd(offer.offerId, quantity);
    setAdding(null);
    if (added) {
      setQuantities((prev) => {
        const next = { ...prev };
        delete next[row.sku];
        return next;
      });
    }
  };

  return (
    <Box>
      <Stack direction={{ xs: "column", md: "row" }} spacing={2} alignItems={{ md: "center" }}>
        <TextField
          label="Cover"
          type="number"
          value={weeksInput}
          onChange={(event) => setWeeksInput(event.target.value)}
          inputProps={{ min: 1, max: 26, step: 1, "aria-label": "Weeks of sales to cover" }}
          InputProps={{ endAdornment: <InputAdornment position="end">weeks</InputAdornment> }}
          sx={{ width: 150 }}
        />
        <TextField
          label="Filter by SKU, brand, name or UPC"
          value={text}
          onChange={(event) => setText(event.target.value)}
          sx={{ flex: 1 }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            ),
            endAdornment: loading ? <CircularProgress size={18} /> : null,
          }}
        />
        <FormControlLabel
          control={<Checkbox checked={onlyWithOffers} onChange={(event) => setOnlyWithOffers(event.target.checked)} />}
          label="Only items a vendor has"
        />
      </Stack>

      {data && (
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
          Products below their minimum, or that would run out within {data.weeks} week{data.weeks === 1 ? "" : "s"} at
          their recent sales (monthly average of {salesMonthsLabel(data.sales)}; HBA orders not counted). Buy = enough for{" "}
          {data.weeks} week{data.weeks === 1 ? "" : "s"} of sales, never less than refilling to the minimum, minus what the
          cart already has. Most urgent first.
        </Typography>
      )}

      {data && data.total > data.limit && (
        <Alert severity="info" sx={{ mt: 1 }}>
          Showing the {data.limit} most urgent of {data.total} products.
        </Alert>
      )}

      {data && !loading && rows.length === 0 && (
        <Alert severity="success" sx={{ mt: 2 }}>
          {data.rows.length === 0 ? "Nothing needs reordering for this many weeks." : "No product matches the filter."}
        </Alert>
      )}

      {rows.length > 0 && (
        <>
          <TableContainer component={Paper} variant="outlined" sx={{ mt: 1.5 }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Our product</TableCell>
                  <TableCell align="right">On hand</TableCell>
                  <TableCell align="right">Min</TableCell>
                  <TableCell align="right">Sells/mo</TableCell>
                  <TableCell>Why</TableCell>
                  <TableCell sx={{ width: 120 }}>Buy</TableCell>
                  <TableCell>Vendor offer</TableCell>
                  <TableCell align="right">Action</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {pageRows.map((row) => {
                  const offer = offerFor(row);
                  const quantity = Number(quantityFor(row));
                  const short = offer && offer.availableQty !== null && quantity > offer.availableQty;
                  const paid = offer ? lastPaidText(offer.price, row) : null;
                  return (
                    <TableRow key={row.sku}>
                      <TableCell sx={{ minWidth: 200 }}>
                        <Typography variant="body2" fontWeight={600}>
                          {productLabel(row)}
                        </Typography>
                        {row.upc && (
                          <Typography variant="caption" color="text.secondary">
                            UPC {row.upc}
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right" sx={{ color: row.onHand <= 0 ? "error.main" : undefined }}>
                        {row.onHand}
                      </TableCell>
                      <TableCell align="right">{row.minimum ?? "-"}</TableCell>
                      <TableCell align="right">{row.soldPerMonth > 0 ? row.soldPerMonth : "-"}</TableCell>
                      <TableCell>
                        <Stack spacing={0.5} alignItems="flex-start">
                          {reorderReason(row).map((reason) => (
                            <Chip
                              key={reason}
                              label={reason}
                              size="small"
                              color={reason === "Sold out" ? "error" : reason === "Below minimum" ? "warning" : "default"}
                              variant={reason === "Sold out" ? "filled" : "outlined"}
                            />
                          ))}
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <TextField
                          size="small"
                          type="number"
                          value={quantityFor(row)}
                          onChange={(event) => setQuantities((prev) => ({ ...prev, [row.sku]: event.target.value }))}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && canEdit && offer) add(row);
                          }}
                          inputProps={{ min: 1, step: 1, "aria-label": `How many ${row.sku} to buy` }}
                          helperText={
                            short
                              ? `only ${offer?.availableQty} available`
                              : row.inCart > 0
                                ? `In cart: ${row.inCart}`
                                : `Suggested ${row.suggested}`
                          }
                          sx={{ width: 96 }}
                          FormHelperTextProps={{ sx: { mx: 0, whiteSpace: "nowrap", color: short ? "error.main" : undefined } }}
                        />
                      </TableCell>
                      <TableCell sx={{ minWidth: 200, maxWidth: 260 }}>
                        {!offer ? (
                          <Typography variant="body2" color="text.secondary">
                            Not on any price list
                          </Typography>
                        ) : row.offers.length === 1 ? (
                          <Typography variant="body2">{offer.vendorName}</Typography>
                        ) : (
                          <Select
                            size="small"
                            fullWidth
                            value={offer.offerId}
                            renderValue={() => offer.vendorName}
                            onChange={(event) => setChosenOffer((prev) => ({ ...prev, [row.sku]: Number(event.target.value) }))}
                            inputProps={{ "aria-label": `Vendor for ${row.sku}` }}
                          >
                            {row.offers.map((option, index) => (
                              <MenuItem key={option.offerId} value={option.offerId}>
                                {offerLabel(option)}
                                {index === 0 ? " · cheapest" : ""}
                              </MenuItem>
                            ))}
                          </Select>
                        )}
                        {offer && (
                          <Typography variant="body2" component="div" sx={{ mt: row.offers.length > 1 ? 0.5 : 0 }}>
                            {[
                              money(offer.price),
                              offer.availableQty === null ? null : `${offer.availableQty} avail.`,
                              row.offers.length > 1 && offer.offerId === row.offers[0].offerId ? "cheapest" : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Typography>
                        )}
                        {offer && row.offers.length > 1 && (
                          <Typography variant="caption" color="text.secondary" component="div">
                            {row.offers.length} vendors have it
                          </Typography>
                        )}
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
                      <TableCell align="right">
                        <Button
                          variant="contained"
                          size="small"
                          startIcon={adding === row.sku ? <CircularProgress size={14} color="inherit" /> : <AddIcon />}
                          disabled={!canEdit || !offer || adding !== null}
                          onClick={() => add(row)}
                        >
                          Add
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
          <TablePagination
            component="div"
            count={rows.length}
            page={page}
            onPageChange={(_, next) => setPage(next)}
            rowsPerPage={ROWS_PER_PAGE}
            rowsPerPageOptions={[ROWS_PER_PAGE]}
          />
        </>
      )}
    </Box>
  );
};

export default ReorderPanel;
