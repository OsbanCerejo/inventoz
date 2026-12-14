"use strict";

// Today's ticks and menu items, answered from the new access (checkpoint 3, docs/security/CHECKPOINT3-PLAN.md
// section 4). For a person switched over to the new rules, today's screens and the few checks inside actions that ask
// "does this person have the tick products.edit?" get their answer from this map instead of the ticks: a tick or menu
// item counts as held when the person holds ANY of the permissions listed for it.
//
// It never lets anyone past a route: each route is decided by its own rule (routePolicies.js) before any of this is
// asked. It only keeps today's screens and in-action checks consistent with that rule. Built from the route rules'
// "today" texts (which permission replaced which tick), checked by test/security/accessEnforcement.test.js: every tick
// and menu item in the Permissions table is here, and every permission named here exists.

const catalog = require("./catalog");

const shipments = (platform, ...actions) => actions.map((a) => `${platform}.shipments.${a}`);

const TICKS = Object.freeze({
  "addProduct.view": ["products.catalog.create"],
  "addProduct.create": ["products.catalog.create"],
  "addProduct.edit": ["products.catalog.create"],
  "addProduct.delete": ["products.catalog.delete"],
  "barcodeScan.view": ["packing.scans.view"],
  "barcodeScan.create": ["packing.scans.record"],
  "barcodeScan.edit": ["packing.scans.record"],
  "barcodeScan.delete": ["packing.scans.record"],
  "brands.view": ["products.brands.view"],
  "brands.create": ["products.brands.create"],
  "brands.edit": ["products.brands.edit"],
  "costs.view": ["data.costs.view"],
  "credits.record": ["purchasing.credits.record"],
  "customerService.view": ["customerService.tickets.view"],
  "customerService.create": ["customerService.tickets.create"],
  "customerService.edit": ["customerService.tickets.edit"],
  "customerService.assign": ["customerService.tickets.assign"],
  "customerService.resolve": ["customerService.tickets.resolve"],
  "customerService.archive": ["customerService.tickets.archive"],
  "ebay.view": ["ebay.listings.view"],
  "hbaAnalytics.view": ["hba.analytics.view"],
  "hbaListing.view": ["hba.listings.view"],
  "hbaListing.edit": ["hba.listings.edit"],
  "hbaOrders.view": ["hba.orders.view"],
  "hbaOrders.edit": ["hba.orders.edit"],
  "holds.manage": ["purchasing.holds.manage"],
  "inbound.view": ["inbound.shipments.view"],
  "inbound.create": ["inbound.shipments.create"],
  "inbound.edit": ["inbound.shipments.edit"],
  "inbound.delete": ["inbound.shipments.edit"],
  "invoices.create": ["purchasing.invoices.create"],
  "invoices.edit": ["purchasing.invoices.edit"],
  "invoices.archive": ["purchasing.invoices.archive"],
  "invoiceTracker.view": ["invoiceTracker.invoices.view"],
  "invoiceTracker.create": ["invoiceTracker.invoices.create"],
  "invoiceTracker.edit": ["invoiceTracker.invoices.edit"],
  "invoiceTracker.delete": ["invoiceTracker.invoices.delete"],
  "labelGenerator.view": ["products.catalog.view"],
  "lowStock.view": ["products.catalog.view"],
  "operationsCost.view": ["operationsCost.records.view"],
  "operationsCost.edit": ["operationsCost.records.edit"],
  "orders.view": ["orders.marketplace.view"],
  "orders.approve": ["orders.marketplace.approve"],
  "orders.create": ["orders.marketplace.approve"],
  "orders.edit": ["orders.marketplace.approve"],
  "orders.delete": ["orders.marketplace.approve"],
  "packing.view": ["packing.scans.view"],
  "packingAnalytics.view": ["packing.analytics.view"],
  "payments.view": ["purchasing.payments.view"],
  "payments.record": ["purchasing.payments.record"],
  "payments.reverse": ["purchasing.payments.reverse"],
  "pricelist.view": ["products.priceList.view"],
  "pricelist.create": ["products.priceList.upload"],
  "pricelist.edit": ["products.priceList.edit"],
  "pricelist.delete": ["products.priceList.deleteUpload"],
  "priceScanner.view": ["products.priceScanner.use"],
  "pricing.view": ["products.vendorPrices.view"],
  "pricing.create": ["products.vendorPrices.create"],
  "pricing.edit": ["products.vendorPrices.edit"],
  "pricing.delete": ["products.vendorPrices.delete"],
  "products.view": ["products.catalog.view"],
  "products.create": ["products.catalog.create"],
  "products.edit": ["products.catalog.edit"],
  "products.delete": ["products.catalog.delete"],
  "products.dataEntry": ["products.catalog.edit"],
  "purchasingDocuments.view": ["purchasing.documents.view"],
  "purchasingDocuments.upload": ["purchasing.documents.upload"],
  "purchasingDocuments.financial": ["purchasing.documents.viewFinancial"],
  "purchasingSettings.manage": ["purchasing.settings.manage"],
  "receiving.receive": ["purchasing.receiving.receive"],
  "sales.view": ["sales.records.view"],
  "sales.create": ["sales.records.create"],
  "sales.edit": ["sales.records.edit"],
  "sales.delete": ["sales.records.delete"],
  "sortingAnalytics.view": ["whatnot.sortingAnalytics.view"],
  "tiktokAnalytics.view": ["tiktok.analytics.view"],
  "tiktokFulfillment.view": ["tiktok.shipments.view"],
  "tiktokFulfillment.create": ["tiktok.shipments.import"],
  "tiktokFulfillment.edit": shipments("tiktok", "scan", "close", "removeLink", "reset"),
  "tiktokFulfillment.delete": ["tiktok.shipments.reset"],
  "tiktokSortingAnalytics.view": ["tiktok.sortingAnalytics.view"],
  "trackQuantity.view": ["products.catalog.view"],
  "trackQuantity.edit": ["products.stock.adjust"],
  "users.view": ["access.users.view"],
  "users.create": ["access.users.manage"],
  "users.edit": ["access.users.manage"],
  "users.delete": ["access.users.manage"],
  "vendorBanking.view": ["purchasing.banking.view"],
  "vendorBanking.edit": ["purchasing.banking.edit"],
  "vendorBanking.approve": ["purchasing.banking.approve"],
  "vendors.view": ["purchasing.vendors.view"],
  "vendors.create": ["purchasing.vendors.create"],
  "vendors.edit": ["purchasing.vendors.edit"],
  "vendors.merge": ["purchasing.vendors.merge"],
  "vendorTax.view": ["purchasing.vendorTax.view"],
  // TikTok shows use the Whatnot shows ticks today.
  "whatnot.view": ["whatnot.shows.view", "tiktok.shows.view"],
  "whatnot.create": ["whatnot.shows.create", "tiktok.shows.create"],
  "whatnot.edit": ["whatnot.shows.create", "tiktok.shows.create"],
  "whatnot.delete": ["whatnot.shows.create", "tiktok.shows.create"],
  "whatnotAnalytics.view": ["whatnot.analytics.view"],
  "whatnotFulfillment.view": ["whatnot.shipments.view"],
  "whatnotFulfillment.create": ["whatnot.shipments.import"],
  "whatnotFulfillment.edit": shipments("whatnot", "scan", "close", "removeLink", "reset"),
  "whatnotFulfillment.delete": ["whatnot.shipments.reset"],
});

// Menu items (Permissions rows "menu.<item>"): shown when the page's main permission is held.
const MENU = Object.freeze({
  addProduct: ["products.catalog.create"],
  barcodeScan: ["packing.scans.view", "packing.scans.record"],
  brands: ["products.brands.view"],
  customerService: ["customerService.tickets.view"],
  dailyChecklist: ["checklist.daily.use"],
  dataEntry: ["products.catalog.edit"],
  hbaAnalytics: ["hba.analytics.view"],
  hbaOrders: ["hba.orders.view"],
  inbound: ["inbound.shipments.view", "inbound.shipments.create"],
  invoiceTracker: ["invoiceTracker.invoices.view"],
  labelGenerator: ["products.catalog.view"],
  lowStock: ["products.catalog.view"],
  operationsCost: ["operationsCost.records.view"],
  orders: ["orders.marketplace.view", "ebay.listings.view"],
  packing: ["packing.scans.view"],
  packingAnalytics: ["packing.analytics.view"],
  pricelist: ["products.priceList.view"],
  priceScanner: ["products.priceScanner.use"],
  products: ["products.catalog.view"],
  purchasing: ["purchasing.invoices.view", "purchasing.vendors.view", "purchasing.payments.view", "purchasing.receiving.receive"],
  sales: ["sales.records.view"],
  settings: ["purchasing.settings.manage"],
  skuMerge: ["products.skus.merge"],
  sortingAnalytics: ["whatnot.sortingAnalytics.view"],
  tiktokAnalytics: ["tiktok.analytics.view"],
  tiktokFulfillment: ["tiktok.shipments.view"],
  tiktokSortingAnalytics: ["tiktok.sortingAnalytics.view"],
  users: ["access.users.view"],
  vendors: ["purchasing.vendors.view"],
  whatnot: ["whatnot.shows.view", "tiktok.shows.view"],
  whatnotAnalytics: ["whatnot.analytics.view"],
  whatnotFulfillment: ["whatnot.shipments.view"],
});

/** Every permission named above that isn't in the catalog (should be none; the tests check). */
const unknownKeys = () =>
  [...new Set([...Object.values(TICKS), ...Object.values(MENU)].flat())].filter((k) => !catalog.has(k)).sort();

/**
 * enforced = { isOwner, access: { allowed: Set } } (what the switch decided for this request).
 * tick: "products.edit"; a "menu.x" key asks the menu map.
 */
const holds = (enforced, tick) => {
  if (!enforced) return false;
  if (enforced.isOwner) return true;
  const text = String(tick || "");
  const keys = text.startsWith("menu.") ? MENU[text.slice(5)] : TICKS[text];
  if (!keys) return false;
  const allowed = enforced.access && enforced.access.allowed;
  return !!allowed && keys.some((k) => allowed.has(k));
};

module.exports = { TICKS, MENU, holds, unknownKeys };
