import { useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "./notify";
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
import { AddShoppingCart as AddShoppingCartIcon, Search as SearchIcon } from "@mui/icons-material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import { searchBarSx } from "./layout";
import UpcLink from "./UpcLink";
import {
  chosenOfferFor,
  filterReorder,
  isTicked,
  lastPaidText,
  money,
  plural,
  productLabel,
  quantityFor,
  reorderReason,
  reorderSelection,
  salesMonthsLabel,
  type ReorderChoices,
  type ReorderOffer,
  type ReorderResponse,
  type ReorderRow,
} from "./priceListLogic";

type Props = {
  token: string | null;
  canEdit: boolean;
  /** Changes whenever the cart changes, so "In cart" and "Buy" stay current. */
  cartKey: string;
  /**
   * The tab is showing. When the page opens only the count is fetched, quietly (so the tab's count shows); the list
   * itself is fetched each time the tab is opened and, while it is open, when the cart or weeks change.
   */
  active: boolean;
  /** Adds the lines to the shared cart in one go; true when they were added. */
  onAddMany: (items: { offerId: number; quantity: number }[]) => Promise<boolean>;
  /** How many products need ordering, for the tab's count. */
  onTotal?: (total: number) => void;
};

const offerLabel = (offer: ReorderOffer) =>
  [offer.vendorName, money(offer.price), offer.availableQty === null ? null : `${offer.availableQty} avail.`]
    .filter(Boolean)
    .join(" · ");

const ROWS_PER_PAGE = 50;

const withoutKeys = <T,>(record: Record<string, T>, keys: string[]) => {
  const next = { ...record };
  keys.forEach((key) => delete next[key]);
  return next;
};

/**
 * The Reorder tab: our products running out within the chosen weeks at their sales rate, what to buy, and the
 * cheapest vendor offer for each (another vendor can be picked). Rows a vendor has start ticked; "Add selected" puts
 * every ticked row in the cart at once, each with its own vendor and Buy number.
 */
const ReorderPanel = ({ token, canEdit, cartKey, active, onAddMany, onTotal }: Props) => {
  const [weeksInput, setWeeksInput] = useState("4");
  const [data, setData] = useState<ReorderResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState("");
  const [onlyWithOffers, setOnlyWithOffers] = useState(false);
  const [page, setPage] = useState(0);
  const [choices, setChoices] = useState<ReorderChoices>({ ticks: {}, quantities: {}, chosenOffer: {} });
  const [adding, setAdding] = useState(false);
  const requestRef = useRef(0);

  const weeks = Math.min(26, Math.max(1, Math.round(Number(weeksInput)) || 4));

  // Not opened yet: only the tab's count, once, after the page's own requests (the list is about 1.6 MB for 2,000
  // products; the count is a few bytes).
  const [counted, setCounted] = useState(false);
  useEffect(() => {
    if (!token || active || data !== null || counted) return;
    const timer = window.setTimeout(async () => {
      try {
        const response = await axios.get<{ weeks: number; total: number }>(getApiUrl("api/price-list/reorder/count"), {
          params: { weeks },
          headers: { Authorization: `Bearer ${token}` },
        });
        setCounted(true);
        onTotal?.(response.data.total);
      } catch {
        // Quiet: opening Reorder loads the list and says what went wrong.
      }
    }, 1500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, active, data, counted]);

  useEffect(() => {
    if (!token || !active) return;
    const timer = window.setTimeout(async () => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      try {
        setLoading(true);
        const response = await axios.get<ReorderResponse>(getApiUrl("api/price-list/reorder"), {
          params: { weeks },
          headers: { Authorization: `Bearer ${token}` },
        });
        if (requestId === requestRef.current) {
          setData(response.data);
          onTotal?.(response.data.total);
        }
      } catch (error) {
        if (requestId === requestRef.current) toast.error(apiError(error, "Failed to load the reorder list."));
      } finally {
        if (requestId === requestRef.current) setLoading(false);
      }
    }, data === null ? 0 : 350); // the pause is for typing the weeks; the first open fetches at once
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, weeks, cartKey, active]);

  const rows = useMemo(() => filterReorder(data?.rows || [], { text, onlyWithOffers }), [data, text, onlyWithOffers]);
  const pageRows = rows.slice(page * ROWS_PER_PAGE, (page + 1) * ROWS_PER_PAGE);
  const selection = useMemo(() => reorderSelection(rows, choices), [rows, choices]);

  useEffect(() => setPage(0), [text, onlyWithOffers, weeks]);

  const setTick = (skus: string[], ticked: boolean) =>
    setChoices((prev) => ({ ...prev, ticks: { ...prev.ticks, ...Object.fromEntries(skus.map((sku) => [sku, ticked])) } }));

  const tickAll = () =>
    setTick(
      rows.filter((row) => chosenOfferFor(row, choices.chosenOffer)).map((row) => row.sku),
      !selection.allTicked
    );

  const addSelected = async () => {
    if (selection.noQuantity.length > 0) {
      toast.warning(`Not added: ${selection.noQuantity.join(", ")}. Enter how many to buy.`);
    }
    if (selection.items.length === 0) return;
    setAdding(true);
    const added = await onAddMany(selection.items.map(({ offerId, quantity }) => ({ offerId, quantity })));
    setAdding(false);
    if (added) {
      // The cart now holds them: their rows go back to the (new) suggestion, unticked once covered.
      const skus = selection.items.map((item) => item.sku);
      setChoices((prev) => ({ ...prev, ticks: withoutKeys(prev.ticks, skus), quantities: withoutKeys(prev.quantities, skus) }));
    }
  };

  const someTicked = selection.selected > 0 && !selection.allTicked;

  return (
    <Box>
      <Stack direction={{ xs: "column", md: "row" }} spacing={2} alignItems={{ md: "center" }} sx={searchBarSx}>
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
          Products that would run out within {plural(data.weeks, "week", "weeks")} at their recent sales (monthly
          average of {salesMonthsLabel(data.sales)}; HBA orders not counted). Buy = enough for{" "}
          {plural(data.weeks, "week", "weeks")} of sales, minus what we have and what the cart already has. Most urgent
          first.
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
        <Paper variant="outlined" sx={{ mt: 1.5 }}>
          <Stack
            direction="row"
            alignItems="center"
            spacing={1.5}
            useFlexGap
            flexWrap="wrap"
            sx={{ px: 1, py: 1, bgcolor: "action.hover", borderBottom: 1, borderColor: "divider" }}
          >
            <Checkbox
              checked={selection.allTicked}
              indeterminate={someTicked}
              disabled={!canEdit || selection.tickable === 0}
              onChange={tickAll}
              inputProps={{ "aria-label": "Tick all rows" }}
            />
            <Typography variant="body2">
              {selection.selected} of {plural(selection.tickable, "row", "rows")} ticked
              {rows.length > ROWS_PER_PAGE ? " (all pages)" : ""}
            </Typography>
            <Box sx={{ flex: 1 }} />
            {selection.items.length > 0 && (
              <Typography variant="body2" color="text.secondary">
                {money(selection.total)} from {plural(selection.vendorCount, "vendor", "vendors")}
              </Typography>
            )}
            <Button
              variant="contained"
              startIcon={adding ? <CircularProgress size={16} color="inherit" /> : <AddShoppingCartIcon />}
              disabled={!canEdit || adding || selection.selected === 0}
              onClick={addSelected}
              sx={{ whiteSpace: "nowrap" }}
            >
              {selection.selected > 0 ? `Add ${selection.selected} selected` : "Add selected"}
            </Button>
          </Stack>
          <TableContainer>
            {/* Narrow columns: beside the cart, every one of them still fits on a 1366 px screen. */}
            <Table size="small" sx={{ "& .MuiTableCell-root:not(.MuiTableCell-paddingCheckbox)": { px: 1 } }}>
              <TableHead>
                <TableRow>
                  <TableCell padding="checkbox" />
                  <TableCell>Our product</TableCell>
                  <TableCell align="right">On hand</TableCell>
                  <TableCell align="right">Sells/mo</TableCell>
                  <TableCell>Why</TableCell>
                  <TableCell sx={{ width: 120 }}>Buy</TableCell>
                  <TableCell>Vendor offer</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {pageRows.map((row: ReorderRow) => {
                  const offer = chosenOfferFor(row, choices.chosenOffer);
                  const cheapest = row.offers[0];
                  const ticked = isTicked(row, choices);
                  const quantityText = quantityFor(row, choices.quantities);
                  const quantity = Number(quantityText);
                  const short = offer && offer.availableQty !== null && quantity > offer.availableQty;
                  const covered = row.toBuy === 0;
                  const paid = offer ? lastPaidText(offer.price, row) : null;
                  const extra = offer && cheapest && offer.offerId !== cheapest.offerId ? offer.price - cheapest.price : 0;
                  return (
                    <TableRow key={row.sku} selected={ticked} sx={covered && !ticked ? { opacity: 0.6 } : undefined}>
                      <TableCell padding="checkbox">
                        <Checkbox
                          checked={ticked}
                          disabled={!canEdit || !offer}
                          onChange={(event) => setTick([row.sku], event.target.checked)}
                          inputProps={{ "aria-label": `Tick ${row.sku}` }}
                        />
                      </TableCell>
                      <TableCell sx={{ minWidth: 160 }}>
                        <Typography variant="body2" fontWeight={600}>
                          {productLabel(row)}
                        </Typography>
                        {row.upc && (
                          <Typography variant="caption" color="text.secondary">
                            <UpcLink upc={row.upc} />
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right" sx={{ color: row.onHand <= 0 ? "error.main" : undefined }}>
                        {row.onHand}
                      </TableCell>
                      <TableCell align="right">{row.soldPerMonth > 0 ? row.soldPerMonth : "-"}</TableCell>
                      <TableCell>
                        <Stack spacing={0.5} alignItems="flex-start">
                          {reorderReason(row).map((reason) => (
                            <Chip
                              key={reason}
                              label={reason}
                              size="small"
                              color={reason === "Sold out" ? "error" : "default"}
                              variant={reason === "Sold out" ? "filled" : "outlined"}
                            />
                          ))}
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <TextField
                          size="small"
                          type="number"
                          value={quantityText}
                          disabled={!canEdit || !offer}
                          onChange={(event) => {
                            const value = event.target.value;
                            setChoices((prev) => ({
                              ...prev,
                              quantities: { ...prev.quantities, [row.sku]: value },
                              // Typing a number means "buy this": tick the row.
                              ticks: Number(value) > 0 ? { ...prev.ticks, [row.sku]: true } : prev.ticks,
                            }));
                          }}
                          inputProps={{ min: 1, step: 1, "aria-label": `How many ${row.sku} to buy` }}
                          helperText={
                            short
                              ? `only ${offer?.availableQty} available`
                              : row.inCart > 0
                                ? `In cart: ${row.inCart}${covered ? " · enough" : ""}`
                                : `Suggested ${row.suggested}`
                          }
                          sx={{ width: 96 }}
                          FormHelperTextProps={{
                            sx: { mx: 0, whiteSpace: "nowrap", color: short ? "error.main" : covered ? "success.main" : undefined },
                          }}
                        />
                      </TableCell>
                      <TableCell sx={{ minWidth: 190, maxWidth: 280 }}>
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
                            disabled={!canEdit}
                            renderValue={() => offer.vendorName}
                            onChange={(event) =>
                              setChoices((prev) => ({ ...prev, chosenOffer: { ...prev.chosenOffer, [row.sku]: Number(event.target.value) } }))
                            }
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
                              row.offers.length > 1 && extra === 0 ? "cheapest" : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Typography>
                        )}
                        {extra > 0 && (
                          <Typography variant="caption" color="warning.dark" component="div">
                            {money(extra)} more than the cheapest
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
        </Paper>
      )}
    </Box>
  );
};

export default ReorderPanel;
