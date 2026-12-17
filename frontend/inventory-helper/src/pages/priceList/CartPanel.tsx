import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { toast } from "./notify";
import { Delete as DeleteIcon, Download as DownloadIcon } from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  Chip,
  IconButton,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import {
  cartNoticeText,
  money,
  overAvailable,
  plural,
  priceChange,
  type CartItem,
  type DashboardResponse,
} from "./priceListLogic";

type Props = {
  token: string | null;
  canEdit: boolean;
  /** The page's first answer isn't here yet: don't call the cart empty. */
  loading: boolean;
  cartItems: CartItem[];
  /** Takes the cart (and lists) the server sends back after a change. */
  onSummary: (data: Partial<DashboardResponse>) => void;
  /** Runs a change to the cart after the ones already on their way, so the last answer is the newest cart. */
  inTurn: <T>(change: () => Promise<T>) => Promise<T>;
};

const quantitiesOf = (items: CartItem[]) =>
  items.reduce<Record<number, string>>((acc, item) => {
    acc[item.id] = String(item.quantity || 1);
    return acc;
  }, {});

const lineTotal = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.price || 0), 0);
const units = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);

/**
 * The shared team cart, on the right of every tab (on its own tab on narrow screens): the total and the order files at
 * the top, then each vendor's lines, which scroll on their own. It downloads as one order file per vendor.
 */
const CartPanel = ({ token, canEdit, loading, cartItems, onSummary, inTurn }: Props) => {
  const authHeaders = { Authorization: `Bearer ${token}` };
  const [cartQuantities, setCartQuantities] = useState<Record<number, string>>({});
  const [savingCart, setSavingCart] = useState(false);
  const [clearingCart, setClearingCart] = useState(false);

  useEffect(() => setCartQuantities(quantitiesOf(cartItems)), [cartItems]);

  const cartGroups = useMemo(
    () =>
      cartItems.reduce<Record<string, CartItem[]>>((acc, item) => {
        if (!acc[item.vendorName]) acc[item.vendorName] = [];
        acc[item.vendorName].push(item);
        return acc;
      }, {}),
    [cartItems]
  );
  const vendorCount = Object.keys(cartGroups).length;
  const cartNotice = useMemo(() => cartNoticeText(cartItems), [cartItems]);

  const handleCartQuantityUpdate = async (item: CartItem) => {
    const rawQuantity = Number(cartQuantities[item.id] || item.quantity || 1);
    const quantity = Number.isFinite(rawQuantity) && rawQuantity > 0 ? Math.floor(rawQuantity) : 1;
    if (quantity === Number(item.quantity)) {
      setCartQuantities((prev) => ({ ...prev, [item.id]: String(item.quantity) }));
      return;
    }
    try {
      const response = await inTurn(() =>
        axios.patch<DashboardResponse & { warning?: string | null }>(
          getApiUrl(`api/price-list/cart/items/${item.id}`),
          { quantity },
          { headers: authHeaders }
        )
      );
      onSummary(response.data);
      if (response.data.warning) toast.warning(response.data.warning);
    } catch (error) {
      toast.error(apiError(error, "Failed to update cart quantity."));
    }
  };

  const handleDeleteCartItem = async (itemId: number) => {
    try {
      const response = await inTurn(() =>
        axios.delete<DashboardResponse & { message?: string }>(getApiUrl(`api/price-list/cart/items/${itemId}`), { headers: authHeaders })
      );
      onSummary(response.data);
      toast.success(response.data.message || "Cart item removed.");
    } catch (error) {
      toast.error(apiError(error, "Failed to delete cart item."));
    }
  };

  const handleClearCart = async () => {
    const what = `${plural(cartItems.length, "line", "lines")}, ${money(lineTotal(cartItems))}`;
    if (!window.confirm(`Clear the whole team cart (${what})? This can't be undone.`)) return;
    try {
      setClearingCart(true);
      const response = await inTurn(() =>
        axios.delete<DashboardResponse & { message?: string }>(getApiUrl("api/price-list/cart/clear"), { headers: authHeaders })
      );
      onSummary(response.data);
      toast.success(response.data.message || "Cart cleared.");
    } catch (error) {
      toast.error(apiError(error, "Failed to clear cart."));
    } finally {
      setClearingCart(false);
    }
  };

  const handleSaveCart = async () => {
    try {
      setSavingCart(true);
      const response = await axios.get(getApiUrl("api/price-list/cart/export"), {
        headers: authHeaders,
        responseType: "blob",
      });
      const blob = new Blob([response.data], { type: "application/zip" });
      const downloadUrl = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = downloadUrl;
      link.download = `pricelist-cart-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(downloadUrl);
      toast.success("Vendor order files downloaded.");
    } catch (error) {
      toast.error(apiError(error, "Failed to export cart."));
    } finally {
      setSavingCart(false);
    }
  };

  return (
    <Box sx={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
      <Stack direction="row" justifyContent="space-between" alignItems="baseline" spacing={1}>
        <Typography variant="h6" component="h2" fontWeight={700}>
          Team cart
        </Typography>
        <Typography variant="h6" component="div" fontWeight={700} data-cart-total="">
          {money(lineTotal(cartItems))}
        </Typography>
      </Stack>
      <Typography variant="body2" color="text.secondary" data-cart-count="">
        {`${plural(cartItems.length, "line", "lines")} · ${plural(units(cartItems), "unit", "units")} · ${plural(vendorCount, "vendor", "vendors")}`}
      </Typography>

      <Stack direction="row" spacing={1} sx={{ mt: 1.5, "& .MuiButton-root": { whiteSpace: "nowrap" } }}>
        <Button
          variant="contained"
          size="small"
          startIcon={<DownloadIcon />}
          onClick={handleSaveCart}
          disabled={savingCart || cartItems.length < 1}
          sx={{ flex: 1 }}
        >
          {savingCart ? "Preparing..." : vendorCount > 0 ? `Download ${plural(vendorCount, "order file", "order files")}` : "Download order files"}
        </Button>
        <Button variant="text" size="small" color="inherit" onClick={handleClearCart} disabled={!canEdit || clearingCart || cartItems.length < 1}>
          {clearingCart ? "Clearing..." : "Clear cart"}
        </Button>
      </Stack>

      {cartNotice && (
        <Alert severity="warning" sx={{ mt: 1.5, py: 0 }}>
          {cartNotice}
        </Alert>
      )}

      {cartItems.length < 1 ? (
        !loading && (
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
            The cart is empty.
          </Typography>
        )
      ) : (
        <Box data-cart-lines="" sx={{ mt: 1.5, mx: -2, px: 2, overflowY: "auto", minHeight: 0 }}>
          {Object.entries(cartGroups).map(([vendor, items]) => (
            <Box key={vendor} data-cart-vendor={vendor} sx={{ pb: 1.5 }}>
              <Box sx={{ bgcolor: "grey.100", borderRadius: 1, px: 1, py: 0.5 }}>
                <Typography variant="body2" fontWeight={700}>
                  {vendor}
                </Typography>
                <Typography variant="caption" color="text.secondary" component="div">
                  {`${plural(items.length, "line", "lines")} · ${plural(units(items), "unit", "units")} · ${money(lineTotal(items))}`}
                </Typography>
              </Box>
              {items.map((item) => {
                const change = priceChange(item);
                const missing = Boolean(item.missingFromListAt);
                const tooMany = !missing && overAvailable(item);
                const available = item.availableQty === null || item.availableQty === undefined ? null : `${item.availableQty} avail.`;
                return (
                  <Box
                    key={item.id}
                    data-cart-line=""
                    sx={{ px: 1, py: 1, borderBottom: 1, borderColor: "divider", bgcolor: missing ? "rgba(211, 47, 47, 0.06)" : undefined }}
                  >
                    <Stack direction="row" spacing={0.5} alignItems="flex-start">
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <Typography variant="body2" sx={{ lineHeight: 1.3, overflowWrap: "anywhere" }}>
                          {[item.brand, item.productName].filter(Boolean).join(" · ")}
                        </Typography>
                        <Typography variant="caption" color="text.secondary" component="div">
                          {[item.upc ? `UPC ${item.upc}` : null, available].filter(Boolean).join(" · ")}
                        </Typography>
                        {missing && <Chip label="Not on latest list" size="small" color="error" sx={{ mt: 0.5 }} />}
                      </Box>
                      <IconButton
                        size="small"
                        disabled={!canEdit}
                        onClick={() => handleDeleteCartItem(item.id)}
                        aria-label={`Remove ${item.productName} from cart`}
                      >
                        <DeleteIcon fontSize="small" />
                      </IconButton>
                    </Stack>
                    <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 0.5 }}>
                      <TextField
                        size="small"
                        type="number"
                        disabled={!canEdit}
                        inputProps={{ min: 1, step: 1, "aria-label": `Cart quantity of ${item.productName}`, style: { padding: "4px 8px" } }}
                        value={cartQuantities[item.id] ?? String(item.quantity || 1)}
                        onChange={(event) => setCartQuantities((prev) => ({ ...prev, [item.id]: event.target.value }))}
                        onBlur={() => handleCartQuantityUpdate(item)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                        }}
                        sx={{ width: 84 }}
                      />
                      <Typography variant="body2">× {money(item.price)}</Typography>
                      <Box sx={{ flex: 1 }} />
                      <Typography variant="body2" fontWeight={600}>
                        {money(lineTotal([item]))}
                      </Typography>
                    </Stack>
                    {change && (
                      <Typography variant="caption" component="div" sx={{ color: change.direction === "down" ? "success.main" : "error.main" }}>
                        {change.direction === "down" ? "↓" : "↑"} was {money(change.was)}
                      </Typography>
                    )}
                    {tooMany && (
                      <Typography variant="caption" component="div" sx={{ color: "warning.dark" }}>
                        only {item.availableQty} available
                      </Typography>
                    )}
                  </Box>
                );
              })}
            </Box>
          ))}
        </Box>
      )}
    </Box>
  );
};

export default CartPanel;
