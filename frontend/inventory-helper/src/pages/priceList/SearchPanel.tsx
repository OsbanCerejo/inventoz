import { Fragment, memo, startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import axios from "axios";
import { toast } from "./notify";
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
} from "@mui/material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import { NOT_MATCHED, TABS_HEIGHT, cardNameSx, jumpTo, searchBarSx } from "./layout";
import UpcLink from "./UpcLink";
import {
  CARDS_STEP,
  appendGroups,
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
  repeatsHeadingUpc,
  stockFacts,
  type OfferGroup,
  type OurProduct,
  type SearchOffer,
} from "./priceListLogic";

/** One batch of products, A to Z; nextOffset is where the next batch starts (null when there is none). */
type SearchResponse = { offers: SearchOffer[]; total: number; products: number; nextOffset: number | null };

type SearchParams = { query: string; vendors: string[]; brand: string };

/** The results on screen: what was searched, the cards loaded so far, and how many matches and products there are in all. */
type Found = { id: number; params: SearchParams; groups: OfferGroup[]; total: number; products: number; nextOffset: number | null };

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
 * product of ours matches, the first vendor's item with a small soft "Not matched to our products" tag and, under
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
  if (group.ours.length === 0) {
    return (
      <Box sx={{ px: 2, py: 1.5 }}>
        <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={1}>
          <Box>
            <Typography variant="subtitle1" data-card-name="" sx={cardNameSx}>
              {[first.brand, first.productName].filter(Boolean).join(" · ")}
            </Typography>
            <Typography variant="caption" color="text.secondary">
              {group.upc ? <UpcLink upc={group.upc} /> : "No UPC"}
            </Typography>
          </Box>
          <Stack spacing={0.25} alignItems={{ xs: "flex-start", md: "flex-end" }} sx={{ flexShrink: 0 }}>
            <Chip
              label="Not matched to our products"
              size="small"
              sx={{ bgcolor: NOT_MATCHED.tag, color: NOT_MATCHED.text }}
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
                    sx={{ color: NOT_MATCHED.text }}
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
              <Typography variant="subtitle1" data-card-name="" sx={cardNameSx}>
                {productTitle(product)}
              </Typography>
              <ProductPhoto product={product} />
            </Stack>
            <Typography variant="caption" color="text.secondary">
              <Dotted parts={[`SKU ${product.sku}`, product.upc ? <UpcLink upc={product.upc} /> : null]} />
            </Typography>
            <StockBoxes product={product} />
          </Box>
        ))}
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
          <Dotted
            parts={[
              `“${offer.productName}”`,
              repeatsHeadingUpc(group, offer) ? null : offer.upc ? <UpcLink upc={offer.upc} /> : "no UPC",
            ]}
          />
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
        borderTopColor: group.ours.length > 0 ? "primary.main" : NOT_MATCHED.edge,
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

const NO_GROUPS: OfferGroup[] = [];

const sameSearch = (a: SearchParams | null, b: SearchParams) =>
  a !== null && a.query === b.query && a.brand === b.brand && a.vendors.join("\n") === b.vendors.join("\n");

/** The latest `fn` behind a function that never changes, so the cards are not drawn again when the page passes a new one. */
const useSteadyCallback = <A extends unknown[], R>(fn: (...args: A) => R) => {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  }, [fn]);
  return useCallback((...args: A) => latest.current(...args), []);
};

/**
 * The "Find and compare" tab: search every active vendor list. One card per product, A to Z by the name on the card
 * (Dec 17, 2026), with its vendors cheapest first, our stock once at the top, and a "list N days old" tag on prices
 * from a list over 30 days old. The server sends the products in batches; the next one is fetched before the last
 * loaded card is drawn, so scrolling goes on to the end of the alphabet.
 */
const SearchPanel = ({ token, canEdit, activeVendorNames, brands, searchNonce, onAdd, onLink, onHistory }: Props) => {
  const [searchQuery, setSearchQuery] = useState("");
  const [vendorFilter, setVendorFilter] = useState<string[]>([]);
  const [brandFilter, setBrandFilter] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [searching, setSearching] = useState(false);
  const [shown, setShown] = useState(CARDS_STEP);
  const requestRef = useRef(0);
  // What the cards on screen were searched for.
  const lastSearchRef = useRef<SearchParams | null>(null);
  // The batch being fetched ("search id:offset"), so the same one isn't asked for twice.
  const loadingMoreRef = useRef<string | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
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

  // Words, vendors and brand; products A to Z. A newer search always wins over a slower older one.
  useEffect(() => {
    if (!token) return;
    const query = searchQuery.trim();
    const brand = brandFilter.trim();
    if (!query && vendorFilter.length === 0 && !brand) {
      requestRef.current += 1;
      lastSearchRef.current = null;
      setFound(null);
      setShown(CARDS_STEP);
      setSearching(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      requestRef.current += 1;
      const requestId = requestRef.current;
      const params: SearchParams = { query, vendors: vendorFilter, brand };
      try {
        setSearching(true);
        const response = await axios.get<SearchResponse>(getApiUrl("api/price-list/search"), {
          params,
          headers: { Authorization: `Bearer ${token}` },
        });
        if (requestId !== requestRef.current) return;
        const { data } = response;
        // The same search fetched again keeps the same `params` object and the cards drawn so far.
        const again = sameSearch(lastSearchRef.current, params);
        const searchedFor = again && lastSearchRef.current ? lastSearchRef.current : params;
        lastSearchRef.current = searchedFor;
        // Drawn as a transition, so the search box keeps up with typing while the new cards are drawn.
        startTransition(() => {
          setFound({
            id: requestId,
            params: searchedFor,
            groups: groupOffers(data.offers || []),
            total: data.total || 0,
            products: data.products || 0,
            nextOffset: data.nextOffset ?? null,
          });
          if (!again) setShown(CARDS_STEP);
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

  const groups = found ? found.groups : NO_GROUPS;
  const searched = Boolean(searchQuery.trim() || vendorFilter.length > 0 || brandFilter.trim());
  // Every product the search found, loaded or not.
  const productCount = found && found.nextOffset !== null ? found.products : groups.length;
  const more = moreCards(Math.min(shown, groups.length), productCount);
  const next = more ? more.next : null;

  /** Fetches the next batch of products and puts it after the ones on screen. */
  const loadMore = useCallback(async () => {
    if (!found || found.nextOffset === null) return;
    const batch = `${found.id}:${found.nextOffset}`;
    if (loadingMoreRef.current === batch) return;
    loadingMoreRef.current = batch;
    try {
      const { data } = await axios.get<SearchResponse>(getApiUrl("api/price-list/search"), {
        params: { ...found.params, offset: found.nextOffset },
        headers: { Authorization: `Bearer ${token}` },
      });
      startTransition(() => {
        // Only onto the search it was asked for: a newer one may be on screen by now.
        setFound((current) =>
          current && current.id === found.id && current.nextOffset === found.nextOffset
            ? { ...current, groups: appendGroups(current.groups, groupOffers(data.offers || [])), nextOffset: data.nextOffset ?? null }
            : current
        );
      });
    } catch (error) {
      toast.error(apiError(error, "Failed to load more products."));
    } finally {
      if (loadingMoreRef.current === batch) loadingMoreRef.current = null;
    }
  }, [found, token]);

  useEffect(() => {
    if (shown + CARDS_STEP > groups.length) loadMore();
  }, [shown, groups.length, loadMore]);

  // The search bar is in reach from far down the list: a new search starts at its first product, not where the last one
  // was left. (The same search fetched again, after linking an item say, stays where it is.)
  const foundParams = found ? found.params : null;
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!foundParams || !panel || panel.offsetParent === null) return;
    const top = panel.getBoundingClientRect().top + window.scrollY - TABS_HEIGHT;
    if (window.scrollY > top) jumpTo(top);
  }, [foundParams]);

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
    <Box ref={panelRef}>
      <Stack data-search-bar="" direction={{ xs: "column", md: "row" }} spacing={2} sx={searchBarSx}>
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
          limitTags={2} // the bar stays at the top of the window: many vendors must not make it tall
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

      <Box sx={{ mt: 0.5 }}>
        {!searched && (
          <Typography variant="body2" color="text.secondary">
            Type a name, UPC or brand to see what each vendor charges beside our stock. Products are listed A to Z.
          </Typography>
        )}
        {searched && !searching && groups.length < 1 && <Alert severity="info">No active offers matched that search.</Alert>}
        {found && groups.length > 0 && (
          <Typography variant="body2" color="text.secondary">
            {`${plural(found.total, "match", "matches")} in ${plural(found.products, "product", "products")}, A to Z.`}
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
          <Button
            variant="outlined"
            onClick={() => {
              setShown(more.next);
              loadMore(); // Again after a failed try; does nothing when the next products are loaded or on their way.
            }}
          >
            {more.button}
          </Button>
        </Stack>
      )}
    </Box>
  );
};

export default SearchPanel;
