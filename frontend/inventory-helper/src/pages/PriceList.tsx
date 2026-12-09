import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Add as AddIcon,
  Delete as DeleteIcon,
  Download as DownloadIcon,
  Search as SearchIcon,
  Upload as UploadIcon,
} from "@mui/icons-material";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  Grid,
  IconButton,
  InputAdornment,
  MenuItem,
  Paper,
  Select,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Typography,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import { getApiUrl } from "../config/api";
import { useAuth } from "../context/AuthContext";
import {
  cartNoticeText,
  exactVendor,
  groupOffers,
  isBestPrice,
  lastPaidText,
  money,
  overAvailable,
  priceChange,
  similarVendors,
  type CartItem,
  type SearchOffer,
  type VendorOption,
} from "./priceList/priceListLogic";
import { apiError } from "./priceList/apiError";
import LinkProductDialog from "./priceList/LinkProductDialog";
import OurProductCell from "./priceList/OurProductCell";
import ReorderPanel from "./priceList/ReorderPanel";

type UploadSummary = {
  id: number;
  vendorName: string;
  originalName: string;
  productCount: number;
  createdAt: string;
  columnsSaved: boolean;
};

type DashboardResponse = {
  uploads: UploadSummary[];
  cartItems: CartItem[];
  cartHasItems: boolean;
};

type Field = "price" | "name" | "upc" | "qty" | "brand";
const FIELDS: Field[] = ["price", "name", "upc", "qty", "brand"];
const FIELD_LABELS: Record<Field, string> = {
  price: "Price (your cost)",
  name: "Item name",
  upc: "UPC / barcode",
  qty: "Available qty",
  brand: "Brand",
};

type MappingPreview = {
  headers: string[];
  sampleRows: Record<string, string>[];
  suggestions: Record<Field, string | null>;
  tabs: string[];
  savedFits: boolean;
};

type MappingReason = "first_upload" | "columns_changed" | "not_detected" | "review";

const REASON_TEXT: Record<MappingReason, string> = {
  first_upload:
    "First list from this vendor. Check that each box points at the right column, especially the price: your cost, not the retail price or MSRP. These columns are remembered for this vendor's next lists.",
  columns_changed:
    "This file's columns don't match the ones saved for this vendor. Check them below; your choice replaces the saved columns.",
  not_detected: "The price column couldn't be found. Pick it below, and check the others.",
  review: "These are the columns saved for this vendor. Change any of them; your choice is remembered.",
};

type UploadResponse = Partial<DashboardResponse> & {
  message?: string;
  needsMapping?: boolean;
  reason?: MappingReason;
  vendorName?: string;
  preview?: MappingPreview;
};

type SearchResponse = { offers: SearchOffer[]; total: number; limit: number };

type ColumnMapping = Record<Field, string>;

const NONE = "__none__";
const EMPTY_MAPPING: ColumnMapping = { price: NONE, name: NONE, upc: NONE, qty: NONE, brand: NONE };

const VisuallyHiddenInput = styled("input")({
  clip: "rect(0 0 0 0)",
  clipPath: "inset(50%)",
  height: 1,
  overflow: "hidden",
  position: "absolute",
  bottom: 0,
  left: 0,
  whiteSpace: "nowrap",
  width: 1,
});

const itemCount = (n: number) => `${n} item${n === 1 ? "" : "s"}`;

const shortDate = (value: string) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

const vendorHint = (vendor: VendorOption) => {
  const parts = [
    vendor.priceList
      ? `Price list: ${itemCount(vendor.priceList.productCount)}, ${shortDate(vendor.priceList.createdAt)}`
      : "No price list yet",
    vendor.inPurchasing ? "in your vendor list" : "Price List only",
  ];
  if (vendor.columnsSaved) parts.push("columns saved");
  return parts.join(" · ");
};

const quantitiesOf = (items: CartItem[]) =>
  items.reduce<Record<number, string>>((acc, item) => {
    acc[item.id] = String(item.quantity || 1);
    return acc;
  }, {});

const PriceList = () => {
  const { token, hasPermission } = useAuth();
  const authHeaders = { Authorization: `Bearer ${token}` };
  const [loading, setLoading] = useState(true);
  const [uploads, setUploads] = useState<UploadSummary[]>([]);
  const [vendors, setVendors] = useState<VendorOption[]>([]);
  const [brands, setBrands] = useState<string[]>([]);

  // Upload
  const [vendorInput, setVendorInput] = useState("");
  const [dismissedSimilar, setDismissedSimilar] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [reviewMapping, setReviewMapping] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [mappingOpen, setMappingOpen] = useState(false);
  const [mappingPreview, setMappingPreview] = useState<MappingPreview | null>(null);
  const [mappingReason, setMappingReason] = useState<MappingReason>("first_upload");
  const [mappingVendorName, setMappingVendorName] = useState("");
  const [columnMapping, setColumnMapping] = useState<ColumnMapping>(EMPTY_MAPPING);
  const pendingUploadRef = useRef<{ file: File; vendorName: string } | null>(null);

  // Search
  const [searchQuery, setSearchQuery] = useState("");
  const [vendorFilter, setVendorFilter] = useState<string[]>([]);
  const [brandFilter, setBrandFilter] = useState("");
  const [searchResults, setSearchResults] = useState<SearchOffer[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchLimit, setSearchLimit] = useState(500);
  const [searching, setSearching] = useState(false);
  const [searchNonce, setSearchNonce] = useState(0);
  const searchRequestRef = useRef(0);
  const [rowQuantities, setRowQuantities] = useState<Record<number, string>>({});
  const [offersTab, setOffersTab] = useState<"search" | "reorder">("search");
  const [linkOffer, setLinkOffer] = useState<SearchOffer | null>(null);

  // Cart
  const [cartItems, setCartItems] = useState<CartItem[]>([]);
  const [cartQuantities, setCartQuantities] = useState<Record<number, string>>({});
  const [savingCart, setSavingCart] = useState(false);
  const [clearingCart, setClearingCart] = useState(false);

  const canCreate = hasPermission("pricelist", "create");
  const canEdit = hasPermission("pricelist", "edit");
  const canDelete = hasPermission("pricelist", "delete");

  const applySummary = (data: Partial<DashboardResponse>) => {
    if (data.uploads) setUploads(data.uploads);
    if (data.cartItems) {
      setCartItems(data.cartItems);
      setCartQuantities(quantitiesOf(data.cartItems));
    }
  };

  const loadDashboard = async () => {
    if (!token) return;
    try {
      setLoading(true);
      const response = await axios.get<DashboardResponse>(getApiUrl("api/price-list/dashboard"), { headers: authHeaders });
      applySummary(response.data);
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

  // Search: words, vendors and brand; cheapest first. A newer search always wins over a slower older one.
  useEffect(() => {
    if (!token) return;
    const query = searchQuery.trim();
    const brand = brandFilter.trim();
    if (!query && vendorFilter.length === 0 && !brand) {
      searchRequestRef.current += 1;
      setSearchResults([]);
      setSearchTotal(0);
      setSearching(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      searchRequestRef.current += 1;
      const requestId = searchRequestRef.current;
      try {
        setSearching(true);
        const response = await axios.get<SearchResponse>(getApiUrl("api/price-list/search"), {
          params: { query, vendors: vendorFilter, brand },
          headers: authHeaders,
        });
        if (requestId !== searchRequestRef.current) return;
        setSearchResults(response.data.offers || []);
        setSearchTotal(response.data.total || 0);
        setSearchLimit(response.data.limit || 500);
      } catch (error) {
        if (requestId === searchRequestRef.current) toast.error(apiError(error, "Failed to search price lists."));
      } finally {
        if (requestId === searchRequestRef.current) setSearching(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, vendorFilter, brandFilter, token, searchNonce]);

  const groups = useMemo(() => groupOffers(searchResults), [searchResults]);

  const typedVendor = vendorInput.trim();
  const chosenVendor = useMemo(() => exactVendor(typedVendor, vendors), [typedVendor, vendors]);
  const similar = useMemo(() => similarVendors(typedVendor, vendors), [typedVendor, vendors]);
  const activeVendorNames = useMemo(() => uploads.map((u) => u.vendorName), [uploads]);

  const cartGroups = useMemo(
    () =>
      cartItems.reduce<Record<string, CartItem[]>>((acc, item) => {
        if (!acc[item.vendorName]) acc[item.vendorName] = [];
        acc[item.vendorName].push(item);
        return acc;
      }, {}),
    [cartItems]
  );

  const cartSummary = useMemo(() => {
    const lineTotal = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.price || 0), 0);
    const units = (items: CartItem[]) => items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    return {
      vendorCount: Object.keys(cartGroups).length,
      lineCount: cartItems.length,
      totalUnits: units(cartItems),
      totalValue: lineTotal(cartItems),
      vendorTotals: Object.entries(cartGroups).map(([vendor, items]) => ({
        vendor,
        lines: items.length,
        units: units(items),
        total: lineTotal(items),
      })),
    };
  }, [cartGroups, cartItems]);

  const cartNotice = useMemo(() => cartNoticeText(cartItems), [cartItems]);
  // Changes whenever the cart does, so the Reorder tab's "In cart" and "Buy" are re-read.
  const cartKey = useMemo(() => cartItems.map((item) => `${item.id}:${item.quantity}`).join(","), [cartItems]);

  const doUpload = async (file: File, vendor: string, options: { mapping?: ColumnMapping; review?: boolean } = {}) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("vendorName", vendor);
    if (options.review) formData.append("review", "true");
    if (options.mapping) {
      const chosen = Object.fromEntries(Object.entries(options.mapping).filter(([, v]) => v && v !== NONE));
      formData.append("columnMapping", JSON.stringify(chosen));
    }
    const response = await axios.post<UploadResponse>(getApiUrl("api/price-list/upload"), formData, {
      headers: { ...authHeaders, "Content-Type": "multipart/form-data" },
    });
    return response.data;
  };

  const openMappingDialog = (data: UploadResponse, file: File, vendor: string) => {
    if (!data.preview) return;
    pendingUploadRef.current = { file, vendorName: vendor };
    const s = data.preview.suggestions;
    setColumnMapping({
      price: s.price || NONE,
      name: s.name || NONE,
      upc: s.upc || NONE,
      qty: s.qty || NONE,
      brand: s.brand || NONE,
    });
    setMappingPreview(data.preview);
    setMappingReason(data.reason || "first_upload");
    setMappingVendorName(data.vendorName || vendor);
    setMappingOpen(true);
  };

  const applyUploadResult = (data: UploadResponse) => {
    toast.success(data.message || "Price list uploaded.");
    applySummary(data);
    setVendorInput("");
    setDismissedSimilar(false);
    setSelectedFile(null);
    setReviewMapping(false);
    setSearchNonce((n) => n + 1);
    loadVendorsAndBrands();
  };

  const handleUpload = async () => {
    if (!selectedFile) {
      toast.error("Choose a price list file first.");
      return;
    }
    if (!typedVendor) {
      toast.error("Pick or type the vendor for this list.");
      return;
    }
    try {
      setUploading(true);
      const data = await doUpload(selectedFile, typedVendor, { review: reviewMapping });
      if (data.needsMapping) {
        openMappingDialog(data, selectedFile, typedVendor);
        return;
      }
      applyUploadResult(data);
    } catch (error) {
      toast.error(apiError(error, "Failed to upload price list."));
    } finally {
      setUploading(false);
    }
  };

  const handleMappingConfirm = async () => {
    const pending = pendingUploadRef.current;
    if (!pending) return;
    try {
      setUploading(true);
      const data = await doUpload(pending.file, pending.vendorName, { mapping: columnMapping });
      setMappingOpen(false);
      pendingUploadRef.current = null;
      applyUploadResult(data);
    } catch (error) {
      toast.error(apiError(error, "Failed to upload price list."));
    } finally {
      setUploading(false);
    }
  };

  /** Adds an offer to the shared cart (from Search or Reorder); true when it was added. */
  const addOffer = async (offerId: number, quantity: number): Promise<boolean> => {
    try {
      const response = await axios.post<DashboardResponse & { warning?: string | null; message?: string }>(
        getApiUrl("api/price-list/cart/items"),
        { offerId, quantity },
        { headers: authHeaders }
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

  const handleAddToCart = async (offer: SearchOffer) => {
    const rawQuantity = Number(rowQuantities[offer.id] || 1);
    const quantity = Number.isFinite(rawQuantity) && rawQuantity > 0 ? Math.floor(rawQuantity) : 1;
    if (await addOffer(offer.id, quantity)) {
      setRowQuantities((prev) => {
        const next = { ...prev };
        delete next[offer.id];
        return next;
      });
    }
  };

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
      applySummary(response.data);
      if (response.data.warning) toast.warning(response.data.warning);
    } catch (error) {
      toast.error(apiError(error, "Failed to update cart quantity."));
    }
  };

  const handleDeleteCartItem = async (itemId: number) => {
    try {
      const response = await axios.delete<DashboardResponse & { message?: string }>(
        getApiUrl(`api/price-list/cart/items/${itemId}`),
        { headers: authHeaders }
      );
      applySummary(response.data);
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
      applySummary(response.data);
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

  const handleDeleteUpload = async (upload: UploadSummary) => {
    try {
      const response = await axios.delete<DashboardResponse & { message?: string }>(
        getApiUrl(`api/price-list/uploads/${upload.id}`),
        { headers: authHeaders }
      );
      applySummary(response.data);
      setVendorFilter((prev) => prev.filter((name) => name !== upload.vendorName));
      setSearchNonce((n) => n + 1);
      loadVendorsAndBrands();
      toast.success(response.data.message || "Vendor price list removed.");
    } catch (error) {
      toast.error(apiError(error, "Failed to delete vendor price list."));
    }
  };

  const renderVendorNote = () => {
    if (!typedVendor) return null;
    if (chosenVendor) {
      const parts: string[] = [];
      if (chosenVendor.priceList) {
        parts.push(`Replaces the current list (${itemCount(chosenVendor.priceList.productCount)}, ${shortDate(chosenVendor.priceList.createdAt)}).`);
      }
      parts.push(
        chosenVendor.columnsSaved
          ? "Columns are saved: the file is read without asking, unless its columns changed."
          : "You'll check the columns once; they're remembered after that."
      );
      return (
        <Typography variant="caption" color="text.secondary">
          {parts.join(" ")}
        </Typography>
      );
    }
    if (similar.length > 0 && !dismissedSimilar) {
      return (
        <Alert severity="warning">
          <Typography variant="body2" sx={{ mb: 1 }}>
            “{typedVendor}” isn't listed. Did you mean:
          </Typography>
          <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
            {similar.map((v) => (
              <Button key={v.name} size="small" variant="outlined" onClick={() => setVendorInput(v.name)}>
                {v.name}
                {v.priceList ? " (has a price list)" : ""}
              </Button>
            ))}
            <Button size="small" color="inherit" onClick={() => setDismissedSimilar(true)}>
              No, it's a new vendor
            </Button>
          </Stack>
        </Alert>
      );
    }
    return (
      <Typography variant="caption" color="text.secondary">
        New vendor: its first list asks you to check the columns once.
      </Typography>
    );
  };

  return (
    <Box sx={{ mt: 3, mb: 4, px: 3 }}>
      <Stack spacing={3}>
        <Box>
          <Typography variant="h4" fontWeight={700}>
            PriceList
          </Typography>
          <Typography color="text.secondary">
            Upload the latest vendor price lists, compare prices across vendors, and build a shared cart that saves as one order file per vendor.
          </Typography>
        </Box>

        <Grid container spacing={3}>
          <Grid item xs={12} lg={4}>
            <Card>
              <CardContent>
                <Typography variant="h6" fontWeight={700} sx={{ mb: 2 }}>
                  Upload Price List
                </Typography>
                <Stack spacing={2}>
                  <Autocomplete
                    freeSolo
                    options={vendors}
                    getOptionLabel={(option) => (typeof option === "string" ? option : option.name)}
                    inputValue={vendorInput}
                    onInputChange={(_, value) => {
                      setVendorInput(value);
                      setDismissedSimilar(false);
                    }}
                    disabled={!canCreate || uploading}
                    renderOption={(props, option) => {
                      const { key, ...rest } = props as typeof props & { key: string };
                      return (
                        <Box component="li" key={key} {...rest}>
                          <Stack>
                            <Typography>{option.name}</Typography>
                            <Typography variant="caption" color="text.secondary">
                              {vendorHint(option)}
                            </Typography>
                          </Stack>
                        </Box>
                      );
                    }}
                    renderInput={(params) => (
                      <TextField {...params} label="Vendor" helperText="Pick from your vendor list, or type a new vendor's name." />
                    )}
                  />
                  {renderVendorNote()}
                  <Button component="label" variant="outlined" startIcon={<UploadIcon />} disabled={!canCreate || uploading}>
                    {selectedFile ? selectedFile.name : "Choose File"}
                    <VisuallyHiddenInput
                      type="file"
                      accept=".xlsx,.xls,.csv"
                      onChange={(event) => {
                        setSelectedFile(event.target.files?.[0] || null);
                        event.target.value = "";
                      }}
                    />
                  </Button>
                  <Button
                    variant="contained"
                    onClick={handleUpload}
                    disabled={!canCreate || uploading || !selectedFile || !typedVendor}
                  >
                    {uploading ? "Uploading..." : "Upload Latest Price List"}
                  </Button>
                  <FormControlLabel
                    control={
                      <Checkbox
                        size="small"
                        checked={reviewMapping}
                        onChange={(e) => setReviewMapping(e.target.checked)}
                        disabled={!canCreate || uploading}
                      />
                    }
                    label={<Typography variant="caption">Check the columns before uploading</Typography>}
                    sx={{ ml: 0.5 }}
                  />
                </Stack>
              </CardContent>
            </Card>
          </Grid>

          <Grid item xs={12} lg={8}>
            <Card>
              <CardContent>
                <Typography variant="h6" fontWeight={700} sx={{ mb: 2 }}>
                  Active Vendor Price Lists
                </Typography>
                {loading ? (
                  <Box display="flex" justifyContent="center" py={3}>
                    <CircularProgress />
                  </Box>
                ) : uploads.length < 1 ? (
                  <Typography color="text.secondary">No active vendor price lists uploaded yet.</Typography>
                ) : (
                  <TableContainer component={Paper} variant="outlined">
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Vendor</TableCell>
                          <TableCell>File</TableCell>
                          <TableCell>Items</TableCell>
                          <TableCell>Uploaded</TableCell>
                          <TableCell>Columns</TableCell>
                          <TableCell align="right">Action</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {uploads.map((upload) => (
                          <TableRow key={upload.id}>
                            <TableCell>{upload.vendorName}</TableCell>
                            <TableCell>{upload.originalName}</TableCell>
                            <TableCell>{upload.productCount}</TableCell>
                            <TableCell>{new Date(upload.createdAt).toLocaleString()}</TableCell>
                            <TableCell>
                              {upload.columnsSaved ? (
                                <Chip label="Saved" size="small" color="success" variant="outlined" />
                              ) : (
                                <Typography variant="caption" color="text.secondary">
                                  Asked on next upload
                                </Typography>
                              )}
                            </TableCell>
                            <TableCell align="right">
                              <IconButton
                                color="error"
                                disabled={!canDelete}
                                onClick={() => handleDeleteUpload(upload)}
                                aria-label={`Remove ${upload.vendorName} price list`}
                              >
                                <DeleteIcon />
                              </IconButton>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                )}
              </CardContent>
            </Card>
          </Grid>
        </Grid>

        <Card>
          <CardContent>
            <Tabs
              value={offersTab}
              onChange={(_, value) => setOffersTab(value)}
              sx={{ mb: 2, borderBottom: 1, borderColor: "divider" }}
            >
              <Tab value="search" label="Search Active Offers" sx={{ fontWeight: 700 }} />
              <Tab value="reorder" label="Reorder" sx={{ fontWeight: 700 }} />
            </Tabs>
            {offersTab === "reorder" ? (
              <ReorderPanel token={token} canEdit={canEdit} cartKey={cartKey} onAdd={addOffer} />
            ) : (
            <>
            <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
              <TextField
                label="Search by UPC, brand, or product name"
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
                renderInput={(params) => (
                  <TextField {...params} label="Vendors" placeholder={vendorFilter.length ? "" : "All vendors"} />
                )}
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
              {!searching && searchResults.length < 1 && (searchQuery.trim() || vendorFilter.length > 0 || brandFilter.trim()) ? (
                <Alert severity="info">No active offers matched that search.</Alert>
              ) : null}
              {searchResults.length > 0 && (
                <Typography variant="body2" color="text.secondary">
                  {searchTotal > searchLimit
                    ? `Showing the cheapest ${searchLimit} of ${searchTotal} matches. Add a word or a filter to narrow it.`
                    : `${searchTotal} ${searchTotal === 1 ? "match" : "matches"}, cheapest first.`}
                </Typography>
              )}
            </Box>

            {searchResults.length > 0 && (
              <TableContainer component={Paper} variant="outlined" sx={{ mt: 1 }}>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Vendor</TableCell>
                      <TableCell>Item</TableCell>
                      <TableCell>Price</TableCell>
                      <TableCell>Available</TableCell>
                      <TableCell>Ours</TableCell>
                      <TableCell>Qty</TableCell>
                      <TableCell align="right">Action</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {groups.map((group) => {
                      const isGroup = group.offers.length > 1;
                      return (
                        <Fragment key={group.key}>
                          {isGroup && (
                            <TableRow sx={{ bgcolor: "action.hover" }}>
                              <TableCell colSpan={7} sx={{ py: 0.5, pl: 2 }}>
                                <Stack direction="row" spacing={1} alignItems="center" useFlexGap flexWrap="wrap">
                                  <Chip label={`${group.offers.length} vendors`} size="small" color="primary" variant="outlined" />
                                  <Typography variant="body2" fontWeight={700}>
                                    {group.offers[0].productName}
                                  </Typography>
                                  {group.upc && (
                                    <Typography variant="caption" color="text.secondary">
                                      UPC: {group.upc}
                                    </Typography>
                                  )}
                                  <Typography variant="caption" color="text.secondary">
                                    from {money(group.bestPrice)}
                                  </Typography>
                                </Stack>
                              </TableCell>
                            </TableRow>
                          )}
                          {group.offers.map((offer) => (
                            <TableRow
                              key={offer.id}
                              sx={isGroup ? { borderLeft: "3px solid", borderLeftColor: "primary.main" } : {}}
                            >
                              <TableCell sx={{ minWidth: 130, ...(isGroup ? { pl: 3 } : {}) }}>{offer.vendorName}</TableCell>
                              <TableCell sx={{ minWidth: 200 }}>
                                {offer.brand && (
                                  <Typography variant="caption" color="text.secondary" component="div">
                                    {offer.brand}
                                  </Typography>
                                )}
                                {offer.productName}
                                <Typography variant="caption" color="text.secondary" component="div">
                                  {offer.upc ? `UPC ${offer.upc}` : "No UPC"}
                                </Typography>
                              </TableCell>
                              <TableCell>
                                <Stack direction="row" spacing={1} alignItems="center">
                                  <span>{money(offer.price)}</span>
                                  {isBestPrice(group, offer) && <Chip label="Best price" size="small" color="success" />}
                                </Stack>
                                {(() => {
                                  const paid = lastPaidText(offer.price, offer.ours?.[0]);
                                  return paid ? (
                                    <Typography
                                      variant="caption"
                                      component="div"
                                      color={paid.direction === "down" ? "success.main" : paid.direction === "up" ? "error.main" : "text.secondary"}
                                    >
                                      {paid.text}
                                    </Typography>
                                  ) : null;
                                })()}
                              </TableCell>
                              <TableCell>
                                {offer.availableQty === null || offer.availableQty === undefined ? "-" : offer.availableQty}
                              </TableCell>
                              <TableCell sx={{ minWidth: 220 }}>
                                <OurProductCell offer={offer} canEdit={canEdit} onLink={setLinkOffer} />
                              </TableCell>
                              <TableCell sx={{ width: 110 }}>
                                <TextField
                                  size="small"
                                  type="number"
                                  inputProps={{ min: 1, step: 1, "aria-label": `Quantity of ${offer.productName} from ${offer.vendorName}` }}
                                  value={rowQuantities[offer.id] ?? ""}
                                  onChange={(event) => setRowQuantities((prev) => ({ ...prev, [offer.id]: event.target.value }))}
                                  onKeyDown={(event) => {
                                    if (event.key === "Enter" && canEdit) handleAddToCart(offer);
                                  }}
                                />
                              </TableCell>
                              <TableCell align="right">
                                <Button
                                  variant="contained"
                                  size="small"
                                  startIcon={<AddIcon />}
                                  disabled={!canEdit}
                                  onClick={() => handleAddToCart(offer)}
                                >
                                  Add
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </Fragment>
                      );
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
            </>
            )}
          </CardContent>
        </Card>

        <LinkProductDialog
          offer={linkOffer}
          token={token}
          onClose={() => setLinkOffer(null)}
          onChanged={() => setSearchNonce((n) => n + 1)}
        />

        <Card>
          <CardContent>
            <Stack direction={{ xs: "column", md: "row" }} justifyContent="space-between" spacing={2} sx={{ mb: 2 }}>
              <Box>
                <Typography variant="h6" fontWeight={700}>
                  Shared Team Cart
                </Typography>
                <Typography color="text.secondary">
                  Items are grouped by vendor and stay shared until the team clears the cart. A vendor's new list updates its lines here.
                </Typography>
              </Box>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={1} sx={{ flexShrink: 0, "& .MuiButton-root": { whiteSpace: "nowrap" } }}>
                <Button
                  variant="outlined"
                  color="error"
                  onClick={handleClearCart}
                  disabled={!canEdit || clearingCart || cartItems.length < 1}
                >
                  {clearingCart ? "Clearing..." : "Clear Cart"}
                </Button>
                <Button
                  variant="contained"
                  startIcon={<DownloadIcon />}
                  onClick={handleSaveCart}
                  disabled={savingCart || cartItems.length < 1}
                >
                  {savingCart ? "Preparing..." : "Save Cart"}
                </Button>
              </Stack>
            </Stack>

            <Grid container spacing={2} sx={{ mb: 2 }}>
              {[
                ["Vendors", cartSummary.vendorCount],
                ["Lines", cartSummary.lineCount],
                ["Units", cartSummary.totalUnits],
                ["Cart Total", money(cartSummary.totalValue)],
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

            {cartSummary.vendorTotals.length > 0 && (
              <Paper variant="outlined" sx={{ p: 2, mb: 2, backgroundColor: "#fafafa" }}>
                <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1.5 }}>
                  Vendor Totals
                </Typography>
                <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
                  {cartSummary.vendorTotals.map((entry) => (
                    <Chip
                      key={entry.vendor}
                      variant="outlined"
                      label={`${entry.vendor}: ${entry.lines} line${entry.lines === 1 ? "" : "s"} | ${entry.units} unit${entry.units === 1 ? "" : "s"} | ${money(entry.total)}`}
                    />
                  ))}
                </Stack>
              </Paper>
            )}

            {cartNotice && (
              <Alert severity="warning" sx={{ mb: 2 }}>
                {cartNotice}
              </Alert>
            )}

            {cartItems.length < 1 ? (
              <Alert severity="info">The shared cart is empty right now.</Alert>
            ) : (
              <Stack spacing={2}>
                {Object.entries(cartGroups).map(([vendor, items]) => (
                  <Paper key={vendor} variant="outlined" sx={{ p: 2 }}>
                    <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1.5 }}>
                      <Typography variant="subtitle1" fontWeight={700}>
                        {vendor}
                      </Typography>
                      <Chip label={`${items.length} line${items.length === 1 ? "" : "s"}`} size="small" />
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
                                      <Typography
                                        variant="caption"
                                        sx={{ color: change.direction === "down" ? "success.main" : "error.main", whiteSpace: "nowrap" }}
                                      >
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
          </CardContent>
        </Card>
      </Stack>

      <Dialog open={mappingOpen} onClose={() => (uploading ? undefined : setMappingOpen(false))} maxWidth="md" fullWidth>
        <DialogTitle>Check the columns{mappingVendorName ? ` for ${mappingVendorName}` : ""}</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            {REASON_TEXT[mappingReason]}
          </Typography>
          {pendingUploadRef.current && mappingVendorName && mappingVendorName !== pendingUploadRef.current.vendorName && (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              This list will be saved under “{mappingVendorName}”, as in your vendor list.
            </Typography>
          )}
          {mappingPreview && mappingPreview.tabs.length > 1 && (
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              Tabs in this file: {mappingPreview.tabs.join(", ")}. Every tab that has the price column is read.
            </Typography>
          )}

          {mappingPreview && (
            <>
              <Box sx={{ display: "flex", gap: 2, flexWrap: "wrap", my: 2 }}>
                {FIELDS.map((field) => (
                  <Box key={field} sx={{ minWidth: 160, flex: "1 1 160px" }}>
                    <Typography variant="caption" sx={{ fontWeight: 600 }}>
                      {FIELD_LABELS[field]}
                      {field === "price" ? " *" : ""}
                    </Typography>
                    <Select
                      size="small"
                      fullWidth
                      value={columnMapping[field]}
                      onChange={(e) => setColumnMapping((prev) => ({ ...prev, [field]: e.target.value }))}
                      inputProps={{ "aria-label": FIELD_LABELS[field] }}
                    >
                      <MenuItem value={NONE}>— Not in this file —</MenuItem>
                      {mappingPreview.headers.map((h) => (
                        <MenuItem key={h} value={h}>
                          {h}
                        </MenuItem>
                      ))}
                    </Select>
                  </Box>
                ))}
              </Box>

              <Typography variant="caption" color="text.secondary" sx={{ mb: 1, display: "block" }}>
                First rows of {mappingPreview.tabs[0] ? `the “${mappingPreview.tabs[0]}” tab` : "your file"}:
              </Typography>
              <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 220, overflow: "auto" }}>
                <Table size="small" stickyHeader>
                  <TableHead>
                    <TableRow>
                      {mappingPreview.headers.map((h) => (
                        <TableCell key={h} sx={{ fontWeight: 700, whiteSpace: "nowrap" }}>
                          {h}
                        </TableCell>
                      ))}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {mappingPreview.sampleRows.map((row, i) => (
                      <TableRow key={i}>
                        {mappingPreview.headers.map((h) => (
                          <TableCell key={h} sx={{ whiteSpace: "nowrap" }}>
                            {row[h] ?? ""}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setMappingOpen(false)} disabled={uploading}>
            Cancel
          </Button>
          <Button variant="contained" disabled={columnMapping.price === NONE || uploading} onClick={handleMappingConfirm}>
            {uploading ? <CircularProgress size={18} /> : "Save columns and upload"}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export default PriceList;
