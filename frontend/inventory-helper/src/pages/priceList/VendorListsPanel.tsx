import { useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { Delete as DeleteIcon, Upload as UploadIcon } from "@mui/icons-material";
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
  FormControlLabel,
  Grid,
  IconButton,
  MenuItem,
  Paper,
  Select,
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
import { styled } from "@mui/material/styles";
import { getApiUrl } from "../../config/api";
import { apiError } from "./apiError";
import {
  STALE_LIST_DAYS,
  exactVendor,
  isStaleList,
  listAgeDays,
  listAgeText,
  similarVendors,
  type DashboardResponse,
  type UploadSummary,
  type VendorOption,
} from "./priceListLogic";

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
    vendor.priceList ? `Price list: ${itemCount(vendor.priceList.productCount)}, ${shortDate(vendor.priceList.createdAt)}` : "No price list yet",
    vendor.inPurchasing ? "in your vendor list" : "Price List only",
  ];
  if (vendor.columnsSaved) parts.push("columns saved");
  return parts.join(" · ");
};

type Props = {
  token: string | null;
  canCreate: boolean;
  canDelete: boolean;
  loading: boolean;
  uploads: UploadSummary[];
  vendors: VendorOption[];
  /** Takes the lists and cart the server sends back after an upload or a removal. */
  onSummary: (data: Partial<DashboardResponse>) => void;
  /** A list was uploaded or removed: vendors, brands and search results are read again. */
  onListsChanged: () => void;
};

/** The Vendor lists tab: upload a vendor's latest list (columns checked once per vendor) and see every active list. */
const VendorListsPanel = ({ token, canCreate, canDelete, loading, uploads, vendors, onSummary, onListsChanged }: Props) => {
  const authHeaders = { Authorization: `Bearer ${token}` };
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
  const uploadCardRef = useRef<HTMLDivElement | null>(null);

  const typedVendor = vendorInput.trim();
  const chosenVendor = useMemo(() => exactVendor(typedVendor, vendors), [typedVendor, vendors]);
  const similar = useMemo(() => similarVendors(typedVendor, vendors), [typedVendor, vendors]);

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
    onSummary(data);
    setVendorInput("");
    setDismissedSimilar(false);
    setSelectedFile(null);
    setReviewMapping(false);
    onListsChanged();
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

  const handleDeleteUpload = async (upload: UploadSummary) => {
    try {
      const response = await axios.delete<DashboardResponse & { message?: string }>(getApiUrl(`api/price-list/uploads/${upload.id}`), {
        headers: authHeaders,
      });
      onSummary(response.data);
      onListsChanged();
      toast.success(response.data.message || "Vendor price list removed.");
    } catch (error) {
      toast.error(apiError(error, "Failed to delete vendor price list."));
    }
  };

  /** A row's "Upload new list": the form gets that vendor, ready for the file. */
  const startNewList = (upload: UploadSummary) => {
    setVendorInput(upload.vendorName);
    setDismissedSimilar(false);
    uploadCardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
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
    <>
      <Grid container spacing={3}>
        <Grid item xs={12}>
          <Card variant="outlined" ref={uploadCardRef}>
            <CardContent>
              <Typography variant="h6" fontWeight={700} sx={{ mb: 2 }}>
                Upload Price List
              </Typography>
              <Stack spacing={1.5}>
                <Stack direction={{ xs: "column", md: "row" }} spacing={2} alignItems={{ md: "flex-start" }}>
                  <Autocomplete
                    sx={{ flex: 2, minWidth: 0 }}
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
                  <Button
                    component="label"
                    variant="outlined"
                    startIcon={<UploadIcon />}
                    disabled={!canCreate || uploading}
                    sx={{ flex: 1, minHeight: 56, minWidth: 0, overflowWrap: "anywhere" }}
                  >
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
                    sx={{ flex: 1, minHeight: 56, whiteSpace: "nowrap" }}
                  >
                    {uploading ? "Uploading..." : "Upload Latest Price List"}
                  </Button>
                </Stack>
                {renderVendorNote()}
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
                  sx={{ ml: 0.5, alignSelf: "flex-start" }}
                />
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12}>
          <Card variant="outlined">
            <CardContent>
              <Typography variant="h6" fontWeight={700}>
                Active Vendor Price Lists
              </Typography>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
                A list over {STALE_LIST_DAYS} days old is marked, so you know to ask the vendor for a fresh one.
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
                        <TableCell>Vendor and file</TableCell>
                        <TableCell>Items</TableCell>
                        <TableCell>Uploaded</TableCell>
                        <TableCell>Columns</TableCell>
                        <TableCell align="right">Action</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {uploads.map((upload) => {
                        const stale = isStaleList(upload.createdAt);
                        return (
                          <TableRow key={upload.id}>
                            <TableCell>
                              <Typography variant="body2" fontWeight={600}>
                                {upload.vendorName}
                              </Typography>
                              <Typography variant="caption" color="text.secondary" sx={{ wordBreak: "break-all" }}>
                                {upload.originalName}
                              </Typography>
                            </TableCell>
                            <TableCell>{upload.productCount}</TableCell>
                            <TableCell>
                              <div>{shortDate(upload.createdAt)}</div>
                              {stale ? (
                                <Chip
                                  size="small"
                                  color="warning"
                                  label={`${listAgeText(listAgeDays(upload.createdAt))} · ask for a fresh list`}
                                  sx={{ mt: 0.5 }}
                                />
                              ) : (
                                <Typography variant="caption" color="text.secondary">
                                  {listAgeText(listAgeDays(upload.createdAt))}
                                </Typography>
                              )}
                            </TableCell>
                            <TableCell>
                              {upload.columnsSaved ? (
                                <Chip label="Saved" size="small" color="success" variant="outlined" />
                              ) : (
                                <Typography variant="caption" color="text.secondary">
                                  Asked on next upload
                                </Typography>
                              )}
                            </TableCell>
                            <TableCell align="right" sx={{ whiteSpace: "nowrap" }}>
                              {canCreate && (
                                <Button
                                  size="small"
                                  variant="outlined"
                                  startIcon={<UploadIcon fontSize="small" />}
                                  onClick={() => startNewList(upload)}
                                  aria-label={`Upload a new list for ${upload.vendorName}`}
                                >
                                  New list
                                </Button>
                              )}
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
                        );
                      })}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
            </CardContent>
          </Card>
        </Grid>
      </Grid>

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
    </>
  );
};

export default VendorListsPanel;
