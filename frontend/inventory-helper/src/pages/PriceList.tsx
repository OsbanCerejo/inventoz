import { useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { ShoppingCart as ShoppingCartIcon } from "@mui/icons-material";
import { Box, Button, Card, CardContent, Chip, Stack, Tab, Tabs, Typography, type ChipProps } from "@mui/material";
import { getApiUrl } from "../config/api";
import { useAuth } from "../context/AuthContext";
import {
  isStaleList,
  listAgeDays,
  listAgeText,
  money,
  plural,
  type CartItem,
  type DashboardResponse,
  type OfferGroup,
  type SearchOffer,
  type UploadSummary,
  type VendorOption,
} from "./priceList/priceListLogic";
import { apiError } from "./priceList/apiError";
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
 * The Price List page (layout A, Dec 9 2026): four tabs, one task each. Find and compare (opens first, since Dec 10)
 * searches the vendor lists; Reorder says what to buy and adds every ticked row at once (its count is worked out
 * quietly after the page opens); Cart is the shared team cart; Vendor lists is where lists are uploaded. The cart's
 * size and total stay in the header on every tab.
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

  const activeVendorNames = useMemo(() => uploads.map((u) => u.vendorName), [uploads]);
  // Changes whenever the cart does, so the Reorder tab's "In cart" and "Buy" are read again.
  const cartKey = useMemo(() => cartItems.map((item) => `${item.id}:${item.quantity}`).join(","), [cartItems]);
  const cartTotal = useMemo(() => cartItems.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.price || 0), 0), [cartItems]);
  const staleCount = useMemo(() => uploads.filter((u) => isStaleList(u.createdAt)).length, [uploads]);
  const newestUpload = useMemo(
    () => uploads.reduce<string | null>((newest, u) => (!newest || u.createdAt > newest ? u.createdAt : newest), null),
    [uploads]
  );

  /** Adds an offer to the shared cart (Find and compare); true when it was added. */
  const addOffer = async (offerId: number, quantity: number): Promise<boolean> => {
    try {
      const response = await axios.post<AddResponse>(getApiUrl("api/price-list/cart/items"), { offerId, quantity }, { headers: authHeaders });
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
      const response = await axios.post<AddResponse>(getApiUrl("api/price-list/cart/items/bulk"), { items }, { headers: authHeaders });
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

  return (
    <Box sx={{ mt: 3, mb: 4, px: 3 }}>
      <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" alignItems={{ md: "flex-end" }} spacing={2} sx={{ mb: 2 }}>
        <Box>
          <Typography variant="h4" fontWeight={700}>
            Price list
          </Typography>
          <Typography color="text.secondary">
            {loading
              ? " "
              : newestUpload
                ? `${plural(uploads.length, "vendor list", "vendor lists")} · newest uploaded ${listAgeText(listAgeDays(newestUpload))}`
                : "No vendor lists yet. Upload one on the Vendor lists tab."}
          </Typography>
        </Box>
        <Button
          variant="outlined"
          startIcon={<ShoppingCartIcon />}
          onClick={() => setTab("cart")}
          sx={{ whiteSpace: "nowrap", flexShrink: 0, alignSelf: { xs: "flex-start", md: "auto" } }}
        >
          Cart · {plural(cartItems.length, "line", "lines")} · {money(cartTotal)}
        </Button>
      </Stack>

      <Card>
        <CardContent>
          <Tabs
            value={tab}
            onChange={(_, value: TabId) => setTab(value)}
            variant="scrollable"
            allowScrollButtonsMobile
            sx={{ mb: 2, borderBottom: 1, borderColor: "divider", "& .MuiTab-root": { fontWeight: 700 } }}
          >
            <Tab value="search" label="Find and compare" />
            <Tab value="reorder" label={<TabLabel text="Reorder" count={reorderTotal ? String(reorderTotal) : null} color="error" />} />
            <Tab value="cart" label={<TabLabel text="Cart" count={cartItems.length ? String(cartItems.length) : null} color="primary" />} />
            <Tab value="lists" label={<TabLabel text="Vendor lists" count={staleCount ? `${staleCount} old` : null} color="warning" />} />
          </Tabs>

          {/* Every tab stays mounted (hidden), so a search, ticks or a chosen file survive switching tabs. */}
          <Box role="tabpanel" hidden={tab !== "search"}>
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
          <Box role="tabpanel" hidden={tab !== "reorder"}>
            <ReorderPanel
              token={token}
              canEdit={canEdit}
              cartKey={cartKey}
              active={tab === "reorder"}
              onAddMany={addMany}
              onTotal={setReorderTotal}
            />
          </Box>
          <Box role="tabpanel" hidden={tab !== "cart"}>
            <CartPanel token={token} canEdit={canEdit} cartItems={cartItems} onSummary={applySummary} />
          </Box>
          <Box role="tabpanel" hidden={tab !== "lists"}>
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
        </CardContent>
      </Card>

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
