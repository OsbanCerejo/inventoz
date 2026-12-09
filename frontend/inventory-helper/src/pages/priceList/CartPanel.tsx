import { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { Delete as DeleteIcon, Download as DownloadIcon } from "@mui/icons-material";
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  Grid,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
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
  cartItems: CartItem[];
  /** Takes the cart (and lists) the server sends back after a change. */
  onSummary: (data: Partial<DashboardResponse>) => void;
};

const quantitiesOf = (items: CartItem[]) =>
  items.reduce<Record<number, string>>((acc, item) => {
    acc[item.id] = String(item.quantity || 1);
    return acc;
  }, {});

const lineTotal = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.price || 0), 0);
const units = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);

/** The Cart tab: the shared team cart grouped by vendor; it downloads as one order file per vendor. */
const CartPanel = ({ token, canEdit, cartItems, onSummary }: Props) => {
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
      const response = await axios.patch<DashboardResponse & { warning?: string | null }>(
        getApiUrl(`api/price-list/cart/items/${item.id}`),
        { quantity },
        { headers: authHeaders }
      );
      onSummary(response.data);
      if (response.data.warning) toast.warning(response.data.warning);
    } catch (error) {
      toast.error(apiError(error, "Failed to update cart quantity."));
    }
  };

  const handleDeleteCartItem = async (itemId: number) => {
    try {
      const response = await axios.delete<DashboardResponse & { message?: string }>(getApiUrl(`api/price-list/cart/items/${itemId}`), {
        headers: authHeaders,
      });
      onSummary(response.data);
      toast.success(response.data.message || "Cart item removed.");
    } catch (error) {
      toast.error(apiError(error, "Failed to delete cart item."));
    }
  };

  const handleClearCart = async () => {
    try {
      setClearingCart(true);
      const response = await axios.delete<DashboardResponse & { message?: string }>(getApiUrl("api/price-list/cart/clear"), {
        headers: authHeaders,
      });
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
    <Box>
      <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={2} sx={{ mb: 2 }}>
        <Box>
          <Typography variant="h6" fontWeight={700}>
            Shared team cart
          </Typography>
          <Typography color="text.secondary">
            Grouped by vendor and shared until the team clears it. Each vendor gets its own order file. A vendor's new list
            updates its lines here.
          </Typography>
        </Box>
        <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ flexShrink: 0, "& .MuiButton-root": { whiteSpace: "nowrap" } }}>
          <Button variant="outlined" color="error" onClick={handleClearCart} disabled={!canEdit || clearingCart || cartItems.length < 1}>
            {clearingCart ? "Clearing..." : "Clear cart"}
          </Button>
          <Button variant="contained" startIcon={<DownloadIcon />} onClick={handleSaveCart} disabled={savingCart || cartItems.length < 1}>
            {savingCart ? "Preparing..." : vendorCount > 0 ? `Download ${plural(vendorCount, "order file", "order files")}` : "Download order files"}
          </Button>
        </Stack>
      </Stack>

      <Grid container spacing={2} sx={{ mb: 2 }}>
        {[
          ["Vendors", vendorCount],
          ["Lines", cartItems.length],
          ["Units", units(cartItems)],
          ["Cart total", money(lineTotal(cartItems))],
        ].map(([label, value]) => (
          <Grid item xs={6} md={3} key={label}>
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Typography variant="caption" color="text.secondary">
                {label}
              </Typography>
              <Typography variant="h5" fontWeight={700}>
                {value}
              </Typography>
            </Paper>
          </Grid>
        ))}
      </Grid>

      {cartNotice && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          {cartNotice}
        </Alert>
      )}

      {cartItems.length < 1 ? (
        <Alert severity="info">
          The shared cart is empty. On the Reorder tab, tick rows and click Add selected, or add items from Find and compare.
        </Alert>
      ) : (
        <Stack spacing={2}>
          {Object.entries(cartGroups).map(([vendor, items]) => (
            <Paper key={vendor} variant="outlined" sx={{ p: 2 }}>
              <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
                <Typography variant="subtitle1" fontWeight={700}>
                  {vendor}
                </Typography>
                <Chip
                  size="small"
                  label={`${plural(items.length, "line", "lines")} · ${plural(units(items), "unit", "units")} · ${money(lineTotal(items))}`}
                />
              </Stack>
              <Divider sx={{ mb: 1.5 }} />
              <TableContainer>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Brand</TableCell>
                      <TableCell>Item</TableCell>
                      <TableCell>UPC</TableCell>
                      <TableCell>Price</TableCell>
                      <TableCell>Available</TableCell>
                      <TableCell>Qty</TableCell>
                      <TableCell align="right">Action</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {items.map((item) => {
                      const change = priceChange(item);
                      const missing = Boolean(item.missingFromListAt);
                      const tooMany = !missing && overAvailable(item);
                      return (
                        <TableRow key={item.id} sx={missing ? { bgcolor: "rgba(211, 47, 47, 0.06)" } : {}}>
                          <TableCell>{item.brand || "-"}</TableCell>
                          <TableCell>
                            <Stack spacing={0.5} alignItems="flex-start">
                              <span>{item.productName}</span>
                              {missing && <Chip label="Not on latest list" size="small" color="error" />}
                            </Stack>
                          </TableCell>
                          <TableCell>{item.upc || "-"}</TableCell>
                          <TableCell>
                            <Stack spacing={0.25}>
                              <span>{money(item.price)}</span>
                              {change && (
                                <Typography variant="caption" sx={{ color: change.direction === "down" ? "success.main" : "error.main", whiteSpace: "nowrap" }}>
                                  {change.direction === "down" ? "↓" : "↑"} was {money(change.was)}
                                </Typography>
                              )}
                            </Stack>
                          </TableCell>
                          <TableCell sx={tooMany ? { color: "warning.dark", fontWeight: 700 } : {}}>
                            {item.availableQty === null || item.availableQty === undefined ? "-" : item.availableQty}
                          </TableCell>
                          <TableCell sx={{ width: 130 }}>
                            <TextField
                              size="small"
                              type="number"
                              disabled={!canEdit}
                              inputProps={{ min: 1, step: 1, "aria-label": `Cart quantity of ${item.productName}` }}
                              value={cartQuantities[item.id] ?? String(item.quantity || 1)}
                              onChange={(event) => setCartQuantities((prev) => ({ ...prev, [item.id]: event.target.value }))}
                              onBlur={() => handleCartQuantityUpdate(item)}
                              helperText={tooMany ? `only ${item.availableQty} available` : undefined}
                              FormHelperTextProps={{ sx: { color: "warning.dark", mx: 0, whiteSpace: "nowrap" } }}
                            />
                          </TableCell>
                          <TableCell align="right">
                            <IconButton
                              color="error"
                              disabled={!canEdit}
                              onClick={() => handleDeleteCartItem(item.id)}
                              aria-label={`Remove ${item.productName} from cart`}
                            >
                              <DeleteIcon />
                            </IconButton>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            </Paper>
          ))}
        </Stack>
      )}
    </Box>
  );
};

export default CartPanel;
