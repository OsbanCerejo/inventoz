"use strict";

// Reads a vendor's price list file (Excel or CSV, every tab) for the Price List (routes/priceList.js).
//
// Items are read only with a column mapping: { price, name, upc, qty, brand }, each the column heading as the
// vendor's file spells it (price required; any other may be left out). The mapping is confirmed by a person on the
// vendor's first upload and then remembered (priceListVendorSettings). Guessing is used only to suggest a mapping:
// cost-like headings ("Cost", "Wholesale", "Net") are suggested before retail ones ("Price", "List", "MSRP").

const xlsx = require("xlsx");

const FIELDS = ["price", "name", "upc", "qty", "brand"];
const HEADER_SEARCH_ROWS = 50;
const SAMPLE_ROWS = 5;

const sanitizeString = (value) => {
  if (value === null || value === undefined) return "";
  return String(value).trim();
};

/** "Unit Price ($)" → "UNIT_PRICE", "UPC#" → "UPC", "Qty." → "QTY". Used to match headings, never shown. */
const normalizeHeader = (value) =>
  sanitizeString(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

/** Lower case, spaces collapsed: the vendor-name rule the Invoice Tracker and Purchasing use. */
const normalizeName = (value) => sanitizeString(value).toLowerCase().replace(/\s+/g, " ").trim();

/** The vendor name as shown: trimmed, spaces collapsed, case kept. */
const displayName = (value) => sanitizeString(value).replace(/\s+/g, " ");

const parsePriceValue = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const cleaned = String(value).replace(/[$,\s]/g, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return Number(parsed.toFixed(2));
};

const parseAvailableValue = (value) => {
  const raw = sanitizeString(value);
  if (!raw) return null;
  const digits = raw.replace(/[^0-9.-]/g, "");
  if (!digits) return null;
  const parsed = Number(digits);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor(parsed));
};

// Strip formatting; pad 11-digit numbers (Excel drops a UPC's leading zero). Accepts UPC-A, EAN-13, GTIN-14 and
// the vendor's own alphanumeric codes when someone maps such a column as the UPC.
const parseUpcValue = (value) => {
  if (value === null || value === undefined || value === "") return "";
  const cleaned = String(value).replace(/[\s\-.'"`]/g, "").trim();
  if (!cleaned) return "";
  if (/^\d{11}$/.test(cleaned)) return `0${cleaned}`;
  if (/^\d{12,14}$/.test(cleaned) || /^[A-Z0-9-]{6,20}$/i.test(cleaned)) return cleaned;
  return "";
};

// Suggestion order: the first heading found wins. Cost-like before retail-like for the price.
const SUGGEST = {
  price: [
    "COST", "UNIT_COST", "UNITCOST", "COST_PRICE", "COSTPRICE", "YOUR_COST", "YOUR_PRICE",
    "WHOLESALE", "WHOLESALE_PRICE", "WHOLESALEPRICE", "NET", "NET_PRICE", "NETPRICE",
    "DEALER_PRICE", "DEALERPRICE", "BUYING_PRICE", "BUYINGPRICE",
    "SPECIAL", "SPECIAL_PRICE", "SPECIALPRICE", "SALE", "SALE_PRICE", "SALEPRICE", "OFFER", "OFFER_PRICE",
    "UNIT_PRICE", "UNITPRICE", "PRICE", "EACH", "LIST", "LIST_PRICE", "LISTPRICE", "MSRP", "RETAIL",
  ],
  name: [
    "DESCRIPTION", "ITEM_DESCRIPTION", "PRODUCT_DESCRIPTION", "PRODUCT_NAME", "PRODUCTNAME", "ITEM_NAME", "ITEMNAME",
    "NAME", "PRODUCT", "TITLE", "ITEM",
  ],
  upc: [
    "UPC", "UPC_CODE", "UPCCODE", "UPC_EAN", "UPCEAN", "UPC_A", "UPCA", "BARCODE", "BAR_CODE", "BARCODE_NUMBER",
    "BARCODENUMBER", "EAN", "EAN13", "EAN_13", "EAN_CODE", "EANCODE", "GTIN", "GTIN13", "GTIN_13", "GTIN14", "GTIN_14",
  ],
  qty: [
    "AVAILABLE", "AVAIL", "QTY_AVAILABLE", "AVAILABLE_QTY", "QTY_AVAIL", "QTY", "QUANTITY", "STOCK", "ON_HAND", "ONHAND",
    "IN_STOCK", "INSTOCK", "INVENTORY",
  ],
  brand: ["BRAND", "BRAND_NAME", "DESIGNER", "HOUSE", "MANUFACTURER", "MFG", "MAKE"],
};

const HEADER_KEYWORDS = new Set([
  ...Object.values(SUGGEST).flat(),
  "SIZE", "WEIGHT", "SKU", "MODEL", "ITEM_CODE", "ITEMCODE", "ITEM_NO", "ITEMNO", "ITEM_NUMBER", "PRODUCT_CODE", "CODE",
]);

const scoreRowAsHeader = (cells) => cells.reduce((score, cell) => score + (HEADER_KEYWORDS.has(normalizeHeader(cell)) ? 1 : 0), 0);

/**
 * One tab: its heading row, headings (normalized and as written) and the rows below it that hold anything.
 * With a mapped price heading, the heading row is the first row that has it; otherwise the row that looks most
 * like headings (the first row if none does).
 */
const readSheet = (worksheet, { priceHeading = null } = {}) => {
  const rawRows = xlsx.utils.sheet_to_json(worksheet, { defval: "", header: 1 });
  const top = rawRows.slice(0, HEADER_SEARCH_ROWS);
  let headerIdx = -1;
  if (priceHeading) {
    const wanted = normalizeHeader(priceHeading);
    headerIdx = top.findIndex((row) => row.some((cell) => normalizeHeader(cell) === wanted));
  }
  if (headerIdx === -1) {
    let bestScore = 0;
    headerIdx = 0;
    top.forEach((row, idx) => {
      const score = scoreRowAsHeader(row);
      if (score > bestScore) {
        bestScore = score;
        headerIdx = idx;
      }
    });
  }
  const headerRow = rawRows[headerIdx] || [];
  const headers = headerRow.map((cell) => normalizeHeader(cell));
  const originalHeaders = headerRow.map((cell) => sanitizeString(cell));
  const dataRows = rawRows.slice(headerIdx + 1).filter((row) => row.some((cell) => sanitizeString(cell)));
  return { headers, originalHeaders, dataRows };
};

const readWorkbook = (filePath) => xlsx.readFile(filePath, { cellDates: false, raw: false });

/** Every tab that has headings and at least one row under them, in the file's order. */
const readSheets = (workbook, options) =>
  workbook.SheetNames.map((name) => ({ name, ...readSheet(workbook.Sheets[name], options) })).filter(
    (sheet) => sheet.dataRows.length > 0 && sheet.headers.some(Boolean)
  );

/** Keeps only known fields with a non-empty heading; null unless a price heading is given. */
const cleanMapping = (mapping) => {
  if (!mapping || typeof mapping !== "object") return null;
  const clean = {};
  FIELDS.forEach((field) => {
    const heading = sanitizeString(mapping[field]);
    if (heading) clean[field] = heading;
  });
  return clean.price ? clean : null;
};

const buildIdentityKey = ({ vendorName, upc, productName }) => {
  const vendor = normalizeName(vendorName);
  if (sanitizeString(upc)) return `${vendor}::upc::${sanitizeString(upc)}`;
  return `${vendor}::name::${normalizeName(productName)}`;
};

const buildSearchText = ({ upc, brand, productName, vendorName }) =>
  [upc, brand, productName, vendorName]
    .map((value) => normalizeName(value))
    .filter(Boolean)
    .join(" ");

/** The offers in one tab, read with the mapping. Rows without a name or UPC, or without a price above 0, are skipped. */
const offersFromSheet = ({ headers, dataRows }, { vendorName, mapping }) => {
  const column = {};
  FIELDS.forEach((field) => {
    column[field] = mapping[field] ? headers.indexOf(normalizeHeader(mapping[field])) : -1;
  });
  const cell = (row, field) => (column[field] === -1 ? "" : row[column[field]]);
  const offers = [];
  dataRows.forEach((row) => {
    const productName = sanitizeString(cell(row, "name"));
    const upc = parseUpcValue(cell(row, "upc"));
    const price = parsePriceValue(cell(row, "price"));
    if (!productName && !upc) return;
    if (price === null || price <= 0) return;
    const brand = sanitizeString(cell(row, "brand"));
    const name = productName || upc;
    offers.push({
      vendorName: displayName(vendorName),
      upc: upc || null,
      brand: brand || null,
      productName: name,
      price,
      availableQty: parseAvailableValue(cell(row, "qty")),
      identityKey: buildIdentityKey({ vendorName, upc, productName: name }),
      searchText: buildSearchText({ upc, brand, productName: name, vendorName }),
    });
  });
  return offers;
};

/**
 * All offers in the file, read with the mapping, and what each tab gave. A tab without the mapped price heading is
 * skipped (for example a "Notes" or "Terms" tab).
 * @returns {{ offers: object[], tabs: { name: string, items: number, skipped: boolean }[] }}
 */
const offersFromWorkbook = (workbook, { vendorName, mapping }) => {
  const clean = cleanMapping(mapping);
  if (!clean) throw new Error("A price column is required.");
  const offers = [];
  const tabs = [];
  readSheets(workbook, { priceHeading: clean.price }).forEach((sheet) => {
    if (!sheet.headers.includes(normalizeHeader(clean.price))) {
      tabs.push({ name: sheet.name, items: 0, skipped: true });
      return;
    }
    const found = offersFromSheet(sheet, { vendorName, mapping: clean });
    offers.push(...found);
    tabs.push({ name: sheet.name, items: found.length, skipped: false });
  });
  return { offers, tabs };
};

// A column where at least 40% of the first 50 rows look like 11-14 digit barcodes.
const detectUpcColumn = (headers, dataRows) => {
  const sample = dataRows.slice(0, 50);
  const threshold = Math.max(1, sample.length * 0.4);
  let best = { col: -1, hits: 0 };
  headers.forEach((header, col) => {
    if (!header) return;
    const hits = sample.filter((row) => /^\d{11,14}$/.test(parseUpcValue(row[col]))).length;
    if (hits >= threshold && hits > best.hits) best = { col, hits };
  });
  return best.col;
};

// The column with the most positive numbers in the first 50 rows (at least half of them), not a barcode column.
const detectNumericColumn = (headers, dataRows, exclude) => {
  const sample = dataRows.slice(0, 50);
  const threshold = Math.max(1, sample.length * 0.5);
  let best = { col: -1, count: 0 };
  headers.forEach((header, col) => {
    if (!header || exclude.has(col)) return;
    const count = sample.filter((row) => {
      if (/^\d{11,14}$/.test(parseUpcValue(row[col]))) return false;
      const v = parsePriceValue(row[col]);
      return v !== null && v > 0;
    }).length;
    if (count >= threshold && count > best.count) best = { col, count };
  });
  return best.col;
};

/** Suggested headings (as written in the file) for one tab, or null per field. */
const suggestMapping = ({ headers, originalHeaders, dataRows }) => {
  const byAlias = (field) => {
    for (const alias of SUGGEST[field]) {
      const col = headers.indexOf(alias);
      if (col !== -1) return col;
    }
    return -1;
  };
  const cols = {};
  FIELDS.forEach((field) => {
    cols[field] = byAlias(field);
  });
  if (cols.upc === -1) cols.upc = detectUpcColumn(headers, dataRows);
  if (cols.price === -1) {
    const exclude = new Set([cols.upc, cols.qty].filter((c) => c !== -1));
    cols.price = detectNumericColumn(headers, dataRows, exclude);
  }
  const suggestion = {};
  FIELDS.forEach((field) => {
    suggestion[field] = cols[field] === -1 ? null : originalHeaders[cols[field]] || null;
  });
  return suggestion;
};

/**
 * What the column check shows: the first tab's headings and a few rows, the suggested mapping and the tab names.
 * With a saved mapping, each saved heading found in this file is suggested as the file spells it, and savedFits
 * says whether every saved heading is still there (then the file can be read without asking).
 */
const previewWorkbook = (workbook, { savedMapping = null } = {}) => {
  const saved = cleanMapping(savedMapping);
  const sheets = readSheets(workbook, { priceHeading: saved ? saved.price : null });
  const empty = { price: null, name: null, upc: null, qty: null, brand: null };
  if (sheets.length === 0) {
    return { headers: [], sampleRows: [], suggestions: empty, tabs: [], savedFits: false };
  }
  const first = sheets[0];
  const headers = [...new Set(first.originalHeaders.filter(Boolean))];
  const sampleRows = first.dataRows.slice(0, SAMPLE_ROWS).map((row) => {
    const sample = {};
    first.originalHeaders.forEach((heading, col) => {
      if (heading && !(heading in sample)) sample[heading] = sanitizeString(row[col]);
    });
    return sample;
  });
  const auto = suggestMapping(first);
  let suggestions = auto;
  let savedFits = false;
  if (saved) {
    const inFile = (heading) => {
      const col = first.headers.indexOf(normalizeHeader(heading));
      return col === -1 ? null : first.originalHeaders[col];
    };
    savedFits = Object.values(saved).every((heading) => inFile(heading) !== null);
    suggestions = {};
    // A field the saved mapping leaves out stays out: someone chose "Not mapped" for it.
    FIELDS.forEach((field) => {
      suggestions[field] = saved[field] ? inFile(saved[field]) || auto[field] : null;
    });
  }
  return { headers, sampleRows, suggestions, tabs: sheets.map((s) => s.name), savedFits };
};

module.exports = {
  FIELDS,
  sanitizeString,
  normalizeHeader,
  normalizeName,
  displayName,
  parsePriceValue,
  parseUpcValue,
  cleanMapping,
  buildIdentityKey,
  readWorkbook,
  offersFromWorkbook,
  previewWorkbook,
  suggestMapping,
};
