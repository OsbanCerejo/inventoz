"use strict";

// Change a SKU everywhere: the one list of places where a SKU is stored. A change goes through this list, and looks for
// the old SKU in it again before saving. test/skuChange/places.test.js fails when a table has a SKU field that is in
// neither list below, so a new module can't be forgotten.
//
// Each place:
//   table, key     the table and the columns that name one row
//   label          how the preview counts it; `derived` places (worked out from others) aren't shown
//   fields         column → what it holds (the kinds of replace.js: sku, scan, text, typed, json, textJson), as a string or:
//       own          rows found by it belong to the product: the new SKU may not have any before a rename
//       sticker      a code on a paper sticker: stays on a package still being packed (service.js, keptStickers)
//       with         only read on rows found by this other column (raw TikTok files: 175 MB)
//   still          columns that the database would move by itself: written back as they are
//   packages       the columns that name a TikTok or Whatnot package, for its stickers
//   recent         when a row was made (or last written); the nightly follow-up only reads new rows of such a table
//   cascade        the database changes these rows itself, together with the product (foreign key)
//   permit         a locked table that only opens for a running SKU change (migration 20261218_skuchange_010)
// Products itself isn't here: its key is changed first, by the service.

const own = (kind = "sku") => ({ kind, own: true });
const sticker = { kind: "sku", sticker: true };
const TIKTOK_PACKAGE = ["tiktokShowId", "importId", "shipmentId"];
const WHATNOT_PACKAGE = ["whatnotShowId", "importId", "shipmentId"];

const PLACES = [
  // The product's own rows
  { table: "Products", key: ["sku"], label: "Product", fields: { alternativeSku: "sku", itemName: "typed" } },
  { table: "ProductDetails", key: ["sku"], label: "Details and listings", fields: { sku: own(), description: "typed", scentNotes: "typed", dupeOf: "typed", seo: "json" } },
  { table: "Listings", key: ["sku"], label: "Details and listings", fields: { sku: own() } },
  { table: "product_fragrance_notes", key: ["productSku", "noteId", "tier"], label: "Fragrance notes", cascade: true, fields: { productSku: own() } },

  // Buying and receiving
  { table: "Inbounds", key: ["compositeSku"], label: "Inbounds", recent: "date", fields: { sku: own(), compositeSku: own(), vendorInvoiceNumber: "typed" } },
  { table: "ProductVendorPrices", key: ["id"], label: "Vendor prices", still: ["updatedAt"], recent: "createdAt", fields: { sku: own(), inboundCompositeSku: "sku", vendorInvoiceNumber: "typed", notes: "typed" } },
  { table: "invoiceTrackerInvoiceItems", key: ["id"], label: "Invoice lines", recent: "createdAt", fields: { sku: own(), itemName: "typed" } },
  { table: "invoiceTrackerInboundRows", key: ["id"], label: "Receiving lines", recent: "createdAt", fields: { sku: own(), inboundCompositeSku: "sku", itemName: "typed" } },
  { table: "invoiceTrackerInvoices", key: ["id"], label: "Invoice notes", fields: { notes: "typed", trackingInfo: "typed" } },
  { table: "invoiceShipments", key: ["id"], label: "Invoice notes", fields: { notes: "typed" } },
  { table: "invoiceShipmentItems", key: ["id"], label: "Invoice lines", fields: { sku: own(), itemName: "typed" } },
  { table: "invoiceTrackerVendors", key: ["id"], label: "Typed notes", fields: { notes: "typed" } },
  // The notes of old Invoice Tracker payments (invoiceTrackerPartialPayments) are locked since the payments moved to
  // Purchasing. None names a SKU (backup of Dec 17, 2026); the full search after a change reads them.

  // Selling
  { table: "Sales", key: ["compositeSalesSku"], label: "Old sales", recent: "date", fields: { sku: own(), compositeSalesSku: own() } },
  { table: "salesOrderItems", key: ["id"], label: "Sales orders", recent: "createdAt", fields: { sku: own(), itemName: "typed" } },
  { table: "marketplaceSales", key: ["id"], label: "Marketplace sales", recent: "createdAt", fields: { sku: own() } },
  { table: "EbayOrders", key: ["orderId", "lineItemId", "sku"], label: "eBay orders", recent: "createdAt", fields: { sku: own(), title: "typed", logs: "text" } },
  { table: "StockUpdateHistories", key: ["id"], label: "Stock updates", recent: "createdAt", fields: { sku: own(), response: "textJson" } },
  { table: "skuSalesSummary", key: ["id"], label: "Monthly sales", derived: true, fields: { sku: "sku" } },

  // TikTok and Whatnot
  {
    table: "tiktokShipmentScans",
    key: ["id"],
    label: "TikTok scans",
    packages: TIKTOK_PACKAGE,
    recent: "createdAt",
    fields: { productSku: own(), scannedValue: "scan", auctionStickerNumber: sticker, message: "text" },
  },
  {
    table: "tiktokShipmentItems",
    key: ["id"],
    label: "TikTok orders",
    packages: TIKTOK_PACKAGE,
    fields: {
      stickerNumber: sticker,
      virtualBundleSellerSku: "sku",
      productName: "typed",
      variation: "typed",
      combinedListing: "typed",
      mismatchReason: "text",
      buyerMessage: "typed",
      sellerNote: "typed",
      rawOrderData: { kind: "json", with: "stickerNumber" },
    },
  },
  { table: "tiktokFailedOrders", key: ["id"], label: "TikTok orders", fields: { stickerNumber: "sku" } },
  { table: "tiktokAnalyticsUnits", key: ["scanId"], label: "TikTok sales", derived: true, packages: TIKTOK_PACKAGE, recent: "scannedAt", fields: { productSku: "sku", auctionStickerNumber: sticker } },
  {
    table: "whatnotShipmentScans",
    key: ["id"],
    label: "Whatnot scans",
    packages: WHATNOT_PACKAGE,
    recent: "createdAt",
    fields: { productSku: own(), scannedValue: "scan", auctionStickerNumber: sticker, message: "text" },
  },
  { table: "whatnotShipmentItems", key: ["id"], label: "Whatnot orders", packages: WHATNOT_PACKAGE, fields: { stickerNumber: sticker, productName: "typed", mismatchReason: "text" } },
  { table: "whatnotFailedOrders", key: ["id"], label: "Whatnot orders", fields: { stickerNumber: "sku" } },
  { table: "whatnotLogs", key: ["id"], label: "Whatnot scans", recent: "createdAt", fields: { sku: own(), barcode: "scan", errors: "textJson" } },

  // HBA website
  { table: "hbaOrderItems", key: ["id"], label: "HBA orders", recent: "createdAt", fields: { sku: own(), itemName: "typed" } },
  { table: "hbaOrders", key: ["id"], label: "HBA orders", fields: { notes: "typed", internalNotes: "typed" } },
  { table: "hbaTrackingEvents", key: ["id"], label: "HBA visits", recent: "createdAt", fields: { sku: "sku", searchTerm: "scan", metadata: "json" } },
  { table: "hbaCartSnapshots", key: ["id"], label: "HBA visits", recent: "updatedAt", fields: { items: "json" } },

  // Everything else
  { table: "priceListProductLinks", key: ["id"], label: "Price List links", fields: { sku: own() } },
  {
    table: "Logs",
    key: ["id"],
    label: "History entries",
    recent: "createdAt",
    fields: { entityId: "sku", changes: "json", previousState: "json", newState: "json", metaData: "json" },
  },
  { table: "salesOrders", key: ["id"], label: "Typed notes", fields: { notes: "typed", voidReason: "typed" } },
  { table: "customerServiceTickets", key: ["id"], label: "Typed notes", fields: { archiveReason: "typed" } },
  { table: "customerServiceTicketNotes", key: ["id"], label: "Typed notes", fields: { note: "typed" } },
  { table: "customerServiceTicketActivities", key: ["id"], label: "Typed notes", fields: { fromValue: "typed", toValue: "typed", details: "typed" } },
  { table: "customerServiceNotifications", key: ["id"], label: "Typed notes", recent: "createdAt", fields: { message: "typed" } },
];

/**
 * SKU-like fields and JSON that are not in the list, and why. Table and column in lower case, "*" for a whole table.
 * The full search after a change still reads the ones marked `searched`.
 */
const notSkus = () => ({
  "products.sku": "the product's key: changed first, by the service",
  "skuchanges.*": "the private record itself (SK-1)",
  "securityaudit.*": "the security history: every row is sealed with the one before it; it holds no SKUs",
  "barcodescans.barcode": "packing scans of tracking numbers; searched",
  "tiktokshipmentitems.skuid": "TikTok's own number for a variation",
  "ebayorders.shippingaddress": "an address; searched",
  "users.data_entry_brands": "brand names",
  "users.data_entry_categories": "category names",
  "settings.*": "settings and a login; no SKUs",
  "price_list_files.headermapping": "column names of a vendor's file",
  "pricelistvendorsettings.columnmapping": "column names of a vendor's file",
  "opexexpenses.*": "expenses; searched",
  "opexhistory.*": "expenses, a locked history; searched",
  "opexrequests.resultjson": "expenses; searched",
  "opexsettings.*": "settings",
  ...require("../purchasing").sku.notSkus,
});

/** Tables the full search leaves out: the private record, passwords and sign-ins, and the database's own lists. */
const NOT_SEARCHED = new Set([
  "skuchanges",
  "securityaudit",
  "securityaudithead",
  "usersecurity",
  "usersessions",
  "users",
  "settings",
  "mfacredentials",
  "mfachallenges",
  "mfabackupcodes",
  "sequelizemeta",
  "permissions",
]);

const fieldOf = (f) => (typeof f === "string" ? { kind: f } : f);
/** One list with every field in its long form. */
const normalise = (places) =>
  places.map((p) => ({ still: [], packages: [], recent: null, derived: false, cascade: false, permit: false, ...p, fields: Object.fromEntries(Object.entries(p.fields).map(([c, f]) => [c, fieldOf(f)])) }));

/** The whole list: this file's places, plus what Returns and Purchasing say about their own tables. */
const allPlaces = () => normalise([...PLACES, ...require("../returns").skuPlaces, ...require("../purchasing").sku.places]);

module.exports = { allPlaces, notSkus, NOT_SEARCHED };
