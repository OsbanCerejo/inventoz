import { Fragment, memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Add as AddIcon,
  Edit as EditIcon,
  Link as LinkIcon,
  PhotoOutlined as PhotoIcon,
  Search as SearchIcon,
  ShowChart as ShowChartIcon,
} from "@mui/icons-material";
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
  Popover,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableRow,
  TextField,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import UpcLink from "./UpcLink";
import {
  CARDS_STEP,
  groupOffers,
  isBestPrice,
  isStaleList,
  lastPaidText,
  listAgeDays,
  money,
  moreCards,
  plural,
  priceChangeTag,
  productTitle,
  stockFacts,
  type OfferGroup,
  type OurProduct,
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
  /** Opens "Link to our product" for these offers: one vendor line, or every vendor's item on a card not matched yet. */
  onLink: (offers: SearchOffer[]) => void;
  /** Opens the price history graph for a card. */
  onHistory: (group: OfferGroup) => void;
};

/** The card's "Price history" button (top right of every card). */
const HistoryButton = ({ group, title, onHistory }: { group: OfferGroup; title: string; onHistory: Props["onHistory"] }) => (
  <Tooltip title="Price history">
    <IconButton size="small" aria-label={`Price history of ${title}`} onClick={() => onHistory(group)}>
      <ShowChartIcon fontSize="small" />
    </IconButton>
  </Tooltip>
);

/** Caption parts with " · " between them; empty parts are left out. */
const Dotted = ({ parts }: { parts: ReactNode[] }) => (
  <>
    {parts
      .filter((part) => part !== null && part !== undefined && part !== false && part !== "")
      .map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? " · " : null}
          {part}
        </Fragment>
      ))}
  </>
);

/**
 * A small photo button beside our product's name: the product's own picture (as on its product page) opens only
 * when clicked, so search results never load pictures.
 */
const ProductPhoto = ({ product }: { product: OurProduct }) => {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [failed, setFailed] = useState(false);
  if (!product.image) return null;
  return (
    <>
      <Tooltip title="See our photo">
        <IconButton
          size="small"
          aria-label={`See our photo of ${product.sku}`}
          onClick={(event) => {
            setFailed(false);
            setAnchor(event.currentTarget);
          }}
        >
          <PhotoIcon fontSize="small" />
        </IconButton>
      </Tooltip>
      <Popover
        open={Boolean(anchor)}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
        slotProps={{ paper: { sx: { p: 1 } } }}
      >
        {failed ? (
          <Typography variant="body2" color="text.secondary" sx={{ p: 1 }}>
            The photo couldn't be loaded.
          </Typography>
        ) : (
          <Box
            component="img"
            src={product.image}
            alt={productTitle(product)}
            onError={() => setFailed(true)}
            sx={{ display: "block", width: 260, height: 260, objectFit: "contain" }}
          />
        )}
      </Popover>
    </>
  );
};

/** Three boxes under our product's name: on hand, sales per month, how long it lasts. */
const StockBoxes = ({ product }: { product: OurProduct }) => (
  <Box
    sx={{
      display: "grid",
      gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
      gap: 1,
      mt: 1,
    }}
  >
    {stockFacts(product).map((fact) => (
      <Box
        key={fact.label}
        aria-label={`${fact.label}: ${fact.value}`}
        sx={{ bgcolor: "grey.100", borderRadius: 1, px: 1.25, py: 0.5 }}
      >
        <Typography variant="caption" color="text.secondary" component="div">
          {fact.label}
        </Typography>
        <Typography
          variant="h6"
          fontWeight={fact.muted ? 400 : 700}
          sx={{ lineHeight: 1.25 }}
          color={fact.alert ? "error.main" : fact.muted ? "text.secondary" : "text.primary"}
        >
          {fact.value}
        </Typography>
      </Box>
    ))}
  </Box>
);

/**
 * The card's heading: our product(s) with stock and sales in big numbers (and our photo on click), or, when no
 * product of ours matches, the first vendor's item with a small amber "Not matched to our products" tag and, under
 * it, the link button for every vendor's item on the card. The card's top edge carries the colour. Every UPC opens
 * Google Images.
 */
const CardHeading = ({
  group,
  canEdit,
  onLink,
  onHistory,
}: {
  group: OfferGroup;
  canEdit: boolean;
  onLink: Props["onLink"];
  onHistory: Props["onHistory"];
}) => {
  const first = group.offers[0];
  const vendors = `${plural(group.offers.length, "vendor", "vendors")}${group.offers.length > 1 ? ", cheapest first" : ""}`;
  if (group.ours.length === 0) {
    return (
      <Box sx={{ px: 2, py: 1.5 }}>
        <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={1}>
          <Box>
            <Typography variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.3 }}>
              {[first.brand, first.productName].filter(Boolean).join(" · ")}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              <Dotted parts={[group.upc ? <UpcLink upc={group.upc} /> : "No UPC", vendors]} />
            </Typography>
          </Box>
          <Stack spacing={0.25} alignItems={{ xs: "flex-start", md: "flex-end" }} sx={{ flexShrink: 0 }}>
            <Chip
              label="Not matched to our products"
              size="small"
              sx={{ bgcolor: (theme) => alpha(theme.palette.warning.main, 0.16), color: "warning.dark", fontWeight: 600 }}
            />
            <Stack direction="row" spacing={0.25}>
              <HistoryButton group={group} title={first.productName} onHistory={onHistory} />
              {canEdit && (
                <Tooltip
                  title={
                    group.offers.length > 1
                      ? `Link to our product (all ${group.offers.length} vendors' items on this card)`
                      : "Link to our product"
                  }
                >
                  <IconButton
                    size="small"
                    aria-label={`Link ${first.productName} to our product`}
                    onClick={() => onLink(group.offers)}
                    sx={{ color: "warning.dark" }}
                  >
                    <LinkIcon fontSize="small" />
                  </IconButton>
                </Tooltip>
              )}
            </Stack>
          </Stack>
        </Stack>
      </Box>
    );
  }
  return (
    <Box sx={{ px: 2, py: 1.5, position: "relative" }}>
      <Box sx={{ position: "absolute", top: 8, right: 8 }}>
        <HistoryButton group={group} title={group.ours.map(productTitle).join(" / ")} onHistory={onHistory} />
      </Box>
      <Stack spacing={1.5} sx={{ pr: 5 }}>
        {group.ours.map((product) => (
          <Box key={product.sku}>
            <Stack direction="row" spacing={0.5} alignItems="center">
              <Typography variant="subtitle1" fontWeight={700} sx={{ lineHeight: 1.3 }}>
                {productTitle(product)}
              </Typography>
              <ProductPhoto product={product} />
            </Stack>
            <Typography variant="caption" color="text.secondary">
              <Dotted
                parts={[
                  `SKU ${product.sku}`,
                  product.upc ? <UpcLink upc={product.upc} /> : null,
                  group.ours.length === 1 ? vendors : null,
                ]}
              />
            </Typography>
            <StockBoxes product={product} />
          </Box>
        ))}
        {group.ours.length > 1 && (
          <Typography variant="caption" color="text.secondary">
            {vendors}
          </Typography>
        )}
      </Stack>
    </Box>
  );
};

/**
 * One vendor's line on a card. Its quantity box keeps its own value, so typing in it redraws only this line, not every
 * card on the page.
 */
const OfferRow = ({
  group,
  offer,
  canEdit,
  onAdd,
  onLink,
}: {
  group: OfferGroup;
  offer: SearchOffer;
  canEdit: boolean;
  onAdd: Props["onAdd"];
  onLink: Props["onLink"];
}) => {
  const [quantity, setQuantity] = useState("");
  const best = isBestPrice(group, offer);
  const paid = lastPaidText(offer.price, offer.ours?.[0]);
  const change = priceChangeTag(offer);
  const matched = (offer.ours || []).length > 0;

  const add = async () => {
    const raw = Number(quantity || 1);
    const amount = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
    if (await onAdd(offer.id, amount)) setQuantity("");
  };

  return (
    <TableRow>
      <TableCell sx={{ width: "36%", pl: 2 }}>
        <Stack direction="row" spacing={0.5} alignItems="center" useFlexGap flexWrap="wrap">
          <Typography variant="body2" fontWeight={600}>
            {offer.vendorName}
          </Typography>
          {offer.linkId ? <Chip label="Linked by hand" size="small" variant="outlined" color="primary" /> : null}
          {offer.listDate && isStaleList(offer.listDate) ? (
            <Tooltip
              title={`${offer.vendorName}'s list was uploaded on ${new Date(offer.listDate).toLocaleDateString()}. Prices may have changed since.`}
            >
              <Chip
                label={`list ${listAgeDays(offer.listDate)} days old`}
                size="small"
                sx={{ bgcolor: "grey.200", color: "text.secondary", fontWeight: 600 }}
              />
            </Tooltip>
          ) : null}
          {canEdit && matched && (
            <Tooltip title={offer.linkId ? "Change or remove the link" : "Link to a different product of ours"}>
              <IconButton
                size="small"
                aria-label={`Change our product for ${offer.productName} from ${offer.vendorName}`}
                onClick={() => onLink([offer])}
              >
                <EditIcon fontSize="inherit" />
              </IconButton>
            </Tooltip>
          )}
        </Stack>
        <Typography variant="caption" color="text.secondary" component="div">
          <Dotted parts={[`“${offer.productName}”`, offer.upc ? <UpcLink upc={offer.upc} /> : "no UPC"]} />
        </Typography>
      </TableCell>
      <TableCell sx={{ width: "26%" }}>
        <Stack direction="row" spacing={1} alignItems="center">
          <Typography variant="body2" fontWeight={600}>
            {money(offer.price)}
          </Typography>
          {best && <Chip label="Best price" size="small" color="success" />}
        </Stack>
        {change && (
          <Tooltip title={change.detail}>
            <Typography
              variant="caption"
              component="div"
              fontWeight={600}
              data-price-change=""
              color={change.down ? "success.dark" : "error.main"}
              sx={{ width: "fit-content" }}
            >
              {change.text}
            </Typography>
          </Tooltip>
        )}
        {paid && (
          <Typography variant="caption" component="div" color="text.secondary">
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
          value={quantity}
          onChange={(event) => setQuantity(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && canEdit) add();
          }}
        />
      </TableCell>
      <TableCell align="right" sx={{ pr: 2 }}>
        <Button variant="contained" size="small" startIcon={<AddIcon />} disabled={!canEdit} onClick={add}>
          Add
        </Button>
      </TableCell>
    </TableRow>
  );
};

/**
 * One product's card. Drawn again only when its own results change: typing in the search box, adding to the cart or
 * switching tabs leaves the cards already on the page alone.
 */
const ResultCard = memo(function ResultCard({
  group,
  canEdit,
  onAdd,
  onLink,
  onHistory,
}: {
  group: OfferGroup;
  canEdit: boolean;
  onAdd: Props["onAdd"];
  onLink: Props["onLink"];
  onHistory: Props["onHistory"];
}) {
  return (
    <Paper
      data-price-card=""
      elevation={1}
      sx={{
        overflow: "hidden",
        borderRadius: 2,
        border: 1,
        borderColor: "grey.300",
        borderTop: 4,
        borderTopColor: group.ours.length > 0 ? "primary.main" : "warning.main",
      }}
    >
      <CardHeading group={group} canEdit={canEdit} onLink={onLink} onHistory={onHistory} />
      <Table size="small" sx={{ "& td": { borderBottom: 0, borderTop: 1, borderColor: "divider" } }}>
        <TableBody>
          {group.offers.map((offer) => (
            <OfferRow key={offer.id} group={group} offer={offer} canEdit={canEdit} onAdd={onAdd} onLink={onLink} />
          ))}
        </TableBody>
      </Table>
    </Paper>
  );
});

/** The latest `fn` behind a function that never changes, so the cards are not drawn again when the page passes a new one. */
const useSteadyCallback = <A extends unknown[], R>(fn: (...args: A) => R) => {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  }, [fn]);
  return useCallback((...args: A) => latest.current(...args), []);
};

/**
 * The "Find and compare" tab: search every active vendor list, one card per product with its vendors cheapest
 * first, our stock once at the top, and a "list N days old" tag on prices from a list over 30 days old.
 */
const SearchPanel = ({ token, canEdit, activeVendorNames, brands, searchNonce, onAdd, onLink, onHistory }: Props) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [vendorFilter, setVendorFilter] = useState<string[]>([]);
  const [brandFilter, setBrandFilter] = useState("");
  const [results, setResults] = useState<SearchOffer[]>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(500);
  const [searching, setSearching] = useState(false);
  const [shown, setShown] = useState(CARDS_STEP);
  const requestRef = useRef(0);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const addOffer = useSteadyCallback(onAdd);
  const linkOffers = useSteadyCallback(onLink);
  const showHistory = useSteadyCallback(onHistory);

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
      setShown(CARDS_STEP);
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
        const { data } = response;
        // Drawn as a transition, so the search box keeps up with typing while the new cards are drawn.
        startTransition(() => {
          setResults(data.offers || []);
          setTotal(data.total || 0);
          setLimit(data.limit || 500);
          setShown(CARDS_STEP);
          setSearching(false);
        });
      } catch (error) {
        if (requestId === requestRef.current) {
          toast.error(apiError(error, "Failed to search price lists."));
          setSearching(false);
        }
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchQuery, vendorFilter, brandFilter, token, searchNonce]);

  const groups = useMemo(() => groupOffers(results), [results]);
  const searched = Boolean(searchQuery.trim() || vendorFilter.length > 0 || brandFilter.trim());
  const more = moreCards(Math.min(shown, groups.length), groups.length);
  const next = more ? more.next : null;

  // Scrolling near the last drawn card draws the next ones, so a long search still reads top to bottom.
  useEffect(() => {
    const element = moreRef.current;
    if (!element || next === null || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) startTransition(() => setShown(next));
      },
      { rootMargin: "800px 0px" }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [next]);

  return (
    <Box>
      <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
        <TextField
          // The page opens on this tab: the cursor starts here.
          autoFocus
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

      <Stack spacing={2} sx={{ mt: 1.5 }}>
        {groups.slice(0, shown).map((group) => (
          <ResultCard key={group.key} group={group} canEdit={canEdit} onAdd={addOffer} onLink={linkOffers} onHistory={showHistory} />
        ))}
      </Stack>
      {more && (
        <Stack ref={moreRef} data-more-cards="" direction="row" spacing={2} alignItems="center" justifyContent="center" sx={{ mt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            {more.text}
          </Typography>
          <Button variant="outlined" onClick={() => setShown(more.next)}>
            {more.button}
          </Button>
        </Stack>
      )}
    </Box>
  );
};

export default SearchPanel;
