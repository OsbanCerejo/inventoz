import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "./priceList/notify";
import { Box, Chip, Paper, Stack, Tab, Tabs, useMediaQuery, type ChipProps } from "@mui/material";
import { getApiUrl } from "../config/api";
import { useAuth } from "../context/AuthContext";
import {
  isStaleList,
  type CartItem,
  type DashboardResponse,
  type OfferGroup,
  type SearchOffer,
  type UploadSummary,
  type VendorOption,
} from "./priceList/priceListLogic";
import { apiError } from "./priceList/apiError";
import { CART_BESIDE, SCROLLED, SCROLLED_MARK, TABS_HEIGHT, WHEN_SCROLLED, jumpTo } from "./priceList/layout";
import CartPanel from "./priceList/CartPanel";
import LinkProductDialog from "./priceList/LinkProductDialog";
import PriceHistoryDialog from "./priceList/PriceHistoryDialog";
import ReorderPanel from "./priceList/ReorderPanel";
import SearchPanel from "./priceList/SearchPanel";
import VendorListsPanel from "./priceList/VendorListsPanel";

type TabId = "search" | "reorder" | "cart" | "lists";

type AddResponse = DashboardResponse & { warning?: string | null; message?: string };

const TabLabel = ({ text, count, color }: { text: string; count: string | null; color: ChipProps["color"] }) => (
  <Stack direction="row" spacing={1} alignItems="center">
    <span>{text}</span>
    {count ? <Chip size="small" label={count} color={color} sx={{ height: 20, fontSize: 12, fontWeight: 700 }} /> : null}
  </Stack>
);

/**
 * The Price List page: one tab per task, and the shared team cart always on the right (Dec 17, 2026). Find and compare
 * (opens first) searches the vendor lists; Reorder says what to buy and adds every ticked row at once (its count is
 * worked out quietly after the page opens); Vendor lists is where lists are uploaded. The tabs, the open tab's search
 * bar and the cart stay in view while the page scrolls. A screen too narrow for the cart beside the results (under
 * 1200 px) has it on a Cart tab instead.
 */
const PriceList = () => {
  const { token, hasPermission } = useAuth();
  const authHeaders = { Authorization: `Bearer ${token}` };
  const [tab, setTab] = useState<TabId>("search");
  const [loading, setLoading] = useState(true);
  const [uploads, setUploads] = useState<UploadSummary[]>([]);
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [brands, setBrands] = useState<string[]>([]);
  const [cartItems, setCartItems] = useState<CartItem[]>([]);
  const [searchNonce, setSearchNonce] = useState(0);
  // The vendor items "Link to our product" is open for: one line, or every vendor's item on a card not matched yet.
  const [linkOffers, setLinkOffers] = useState<SearchOffer[] | null>(null);
  const [historyGroup, setHistoryGroup] = useState<OfferGroup | null>(null);
  const [reorderTotal, setReorderTotal] = useState<number | null>(null);
  const firstLoad = useRef(true);
  const cartBeside = useMediaQuery(CART_BESIDE, { noSsr: true });
  // The window got wide enough for the cart to move beside the results: its tab is gone.
  const openTab: TabId = cartBeside && tab === "cart" ? "search" : tab;
  const pageRef = useRef<HTMLDivElement | null>(null);
  const scrollOf = useRef<Partial<Record<TabId, number>>>({});

  const canCreate = hasPermission("pricelist", "create");
  const canEdit = hasPermission("pricelist", "edit");
  const canDelete = hasPermission("pricelist", "delete");

  const applySummary = (data: Partial<DashboardResponse>) => {
    if (data.uploads) setUploads(data.uploads);
    if (data.cartItems) setCartItems(data.cartItems);
  };

  const loadDashboard = async () => {
    if (!token) return;
    try {
      setLoading(true);
      const response = await axios.get<DashboardResponse>(getApiUrl("api/price-list/dashboard"), { headers: authHeaders });
      applySummary(response.data);
      // With no vendor list yet there is nothing to search: start where lists are uploaded.
      if (firstLoad.current && (response.data.uploads || []).length === 0) setTab("lists");
      firstLoad.current = false;
    } catch (error) {
      toast.error(apiError(error, "Failed to load price list data."));
    } finally {
      setLoading(false);
    }
  };

  const loadVendorsAndBrands = async () => {
    if (!token) return;
    try {
      const [vendorResponse, brandResponse] = await Promise.all([
        axios.get<VendorOption[]>(getApiUrl("api/price-list/vendors"), { headers: authHeaders }),
        axios.get<string[]>(getApiUrl("api/price-list/brands"), { headers: authHeaders }),
      ]);
      setVendors(vendorResponse.data || []);
      setBrands(brandResponse.data || []);
    } catch (error) {
      toast.error(apiError(error, "Failed to load vendors and brands."));
    }
  };

  useEffect(() => {
    loadDashboard();
    loadVendorsAndBrands();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // The tabs can be clicked from far down a long tab: each one opens at its top, or where it was left.
  const showTab = (next: TabId) => {
    scrollOf.current[openTab] = window.scrollY;
    setTab(next);
  };
  useLayoutEffect(() => {
    if (!pageRef.current) return;
    const top = pageRef.current.getBoundingClientRect().top + window.scrollY;
    const left = scrollOf.current[openTab] ?? 0;
    if (window.scrollY > top || left > top) jumpTo(Math.max(top, left));
  }, [openTab]);

  // Marks the page while it is scrolled under the tabs, which then change colour (layout.ts). Set on the element itself:
  // scrolling must not draw the page again.
  const topRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const top = topRef.current;
    const pageElement = pageRef.current;
    if (!top || !pageElement || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        const { isIntersecting, boundingClientRect } = entries[entries.length - 1];
        pageElement.toggleAttribute(SCROLLED_MARK, !isIntersecting && boundingClientRect.top < 0);
      },
      { rootMargin: "2px 0px 0px 0px" } // at its very top, a fraction of a pixel is not scrolled
    );
    observer.observe(top);
    return () => observer.disconnect();
  }, []);

  const activeVendorNames = useMemo(() => uploads.map((u) => u.vendorName), [uploads]);
  // Changes whenever the cart does, so the Reorder tab's "In cart" and "Buy" are read again.
  const cartKey = useMemo(() => cartItems.map((item) => `${item.id}:${item.quantity}`).join(","), [cartItems]);
  const staleCount = useMemo(() => uploads.filter((u) => isStaleList(u.createdAt)).length, [uploads]);

  /**
   * Changes to the cart go to the server one after another. The cart sits beside the results, so a quantity changed in it
   * and an Add can follow within a moment; answered out of order, the older cart would be left on screen.
   */
  const lastChange = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = <T,>(change: () => Promise<T>): Promise<T> => {
    const result = lastChange.current.then(change);
    lastChange.current = result.catch(() => undefined);
    return result;
  };

  /** Adds an offer to the shared cart (Find and compare); true when it was added. */
  const addOffer = async (offerId: number, quantity: number): Promise<boolean> => {
    try {
      const response = await inTurn(() =>
        axios.post<AddResponse>(getApiUrl("api/price-list/cart/items"), { offerId, quantity }, { headers: authHeaders })
      );
      applySummary(response.data);
      if (response.data.warning) toast.warning(response.data.warning);
      else toast.success(response.data.message || "Added to cart.");
      return true;
    } catch (error) {
      toast.error(apiError(error, "Failed to add item to cart."));
      return false;
    }
  };

  /** Adds the Reorder tab's ticked rows in one go; true when they were added. */
  const addMany = async (items: { offerId: number; quantity: number }[]): Promise<boolean> => {
    try {
      const response = await inTurn(() =>
        axios.post<AddResponse>(getApiUrl("api/price-list/cart/items/bulk"), { items }, { headers: authHeaders })
      );
      applySummary(response.data);
      toast.success(response.data.message || "Added to cart.");
      if (response.data.warning) toast.warning(response.data.warning);
      return true;
    } catch (error) {
      toast.error(apiError(error, "Failed to add the items to the cart."));
      return false;
    }
  };

  const listsChanged = () => {
    setSearchNonce((n) => n + 1);
    loadVendorsAndBrands();
  };

  const cart = (
    <CartPanel token={token} canEdit={canEdit} loading={loading} cartItems={cartItems} onSummary={applySummary} inTurn={inTurn} />
  );

  return (
    <Box
      className="price-list-page"
      sx={{
        mt: 2,
        mb: 4,
        px: { xs: 0, md: 3 },
        display: "grid",
        gridTemplateColumns: cartBeside ? "minmax(0, 1fr) clamp(300px, 24vw, 380px)" : "minmax(0, 1fr)",
        gap: 2,
        alignItems: "start",
      }}
    >
      {/* No "overflow" here: it would stop the tabs and the search bar from staying at the top of the window. */}
      <Paper ref={pageRef} elevation={1} sx={{ px: 2, pb: 2, minWidth: 0 }}>
        <div ref={topRef} />
        <Box
          data-price-tabs=""
          sx={{
            position: "sticky",
            top: 0,
            zIndex: 11,
            height: TABS_HEIGHT,
            mx: -2,
            px: 2,
            bgcolor: "background.paper",
            borderBottom: 1,
            borderColor: "divider",
            [WHEN_SCROLLED]: {
              bgcolor: SCROLLED.background,
              // With a search bar right under the tabs, the shadow is the bar's.
              boxShadow: { xs: SCROLLED.shadow, md: openTab === "search" || openTab === "reorder" ? "none" : SCROLLED.shadow },
              "& .Mui-selected": { color: "primary.dark" },
            },
          }}
        >
          <Tabs
            value={openTab}
            onChange={(_, value: TabId) => showTab(value)}
            variant="scrollable"
            allowScrollButtonsMobile
            sx={{ "& .MuiTab-root": { fontWeight: 700 } }}
          >
            <Tab value="search" label="Find and compare" />
            <Tab value="reorder" label={<TabLabel text="Reorder" count={reorderTotal ? String(reorderTotal) : null} color="error" />} />
            {!cartBeside && <Tab value="cart" label={<TabLabel text="Cart" count={cartItems.length ? String(cartItems.length) : null} color="primary" />} />}
            <Tab value="lists" label={<TabLabel text="Vendor lists" count={staleCount ? `${staleCount} old` : null} color="warning" />} />
          </Tabs>
        </Box>

        {/* Every tab stays mounted (hidden), so a search, ticks or a chosen file survive switching tabs. */}
        <Box role="tabpanel" hidden={openTab !== "search"}>
          <SearchPanel
            token={token}
            canEdit={canEdit}
            activeVendorNames={activeVendorNames}
            brands={brands}
            searchNonce={searchNonce}
            onAdd={addOffer}
            onLink={setLinkOffers}
            onHistory={setHistoryGroup}
          />
        </Box>
        <Box role="tabpanel" hidden={openTab !== "reorder"}>
          <ReorderPanel
            token={token}
            canEdit={canEdit}
            cartKey={cartKey}
            active={openTab === "reorder"}
            onAddMany={addMany}
            onTotal={setReorderTotal}
          />
        </Box>
        {!cartBeside && (
          <Box role="tabpanel" hidden={openTab !== "cart"} sx={{ pt: 2 }}>
            {cart}
          </Box>
        )}
        <Box role="tabpanel" hidden={openTab !== "lists"} sx={{ pt: 2 }}>
          <VendorListsPanel
            token={token}
            canCreate={canCreate}
            canDelete={canDelete}
            loading={loading}
            uploads={uploads}
            vendors={vendors}
            onSummary={applySummary}
            onListsChanged={listsChanged}
          />
        </Box>
      </Paper>

      {cartBeside && (
        <Paper
          component="aside"
          aria-label="Cart"
          elevation={1}
          sx={{ position: "sticky", top: 0, maxHeight: "100vh", display: "flex", flexDirection: "column", p: 2 }}
        >
          {cart}
        </Paper>
      )}

      <LinkProductDialog
        offers={linkOffers}
        token={token}
        onClose={() => setLinkOffers(null)}
        onChanged={() => setSearchNonce((n) => n + 1)}
      />
      <PriceHistoryDialog group={historyGroup} token={token} onClose={() => setHistoryGroup(null)} />
    </Box>
  );
};

export default PriceList;
