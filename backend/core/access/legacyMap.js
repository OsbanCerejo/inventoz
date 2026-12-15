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


const TICKS = Object.freeze({
  "addProduct.view": ["products.catalog.edit"],
  "addProduct.create": ["products.catalog.edit"],
  "addProduct.edit": ["products.catalog.edit"],
  "addProduct.delete": ["products.catalog.delete"],
  "barcodeScan.view": ["packing.scans.record"],
  "barcodeScan.create": ["packing.scans.record"],
  "barcodeScan.edit": ["packing.scans.record"],
  "barcodeScan.delete": ["packing.scans.record"],
  "brands.view": ["products.catalog.view"],
  "brands.create": ["products.catalog.edit"],
  "brands.edit": ["products.catalog.edit"],
  "costs.view": ["data.costs.view"],
  "credits.record": ["purchasing.credits.record"],
  "customerService.view": ["customerService.tickets.work"],
  "customerService.create": ["customerService.tickets.work"],
  "customerService.edit": ["customerService.tickets.work"],
  "customerService.assign": ["customerService.tickets.supervise"],
  "customerService.resolve": ["customerService.tickets.work"],
  "customerService.archive": ["customerService.tickets.supervise"],
  "ebay.view": ["listings.ebay.manage"],
  "hbaAnalytics.view": ["reports.hba.view"],
  "hbaListing.view": ["hba.listings.view"],
  "hbaListing.edit": ["hba.listings.edit"],
  "hbaOrders.view": ["hba.orders.view"],
  "hbaOrders.edit": ["hba.orders.edit"],
  "holds.manage": ["purchasing.holds.manage"],
  "inbound.view": ["inbound.shipments.receive"],
  "inbound.create": ["inbound.shipments.receive"],
  "inbound.edit": ["inbound.shipments.receive"],
  "inbound.delete": ["inbound.shipments.receive"],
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
  "packing.view": ["packing.scans.record"],
  "packingAnalytics.view": ["reports.packing.view"],
  "payments.view": ["purchasing.payments.view"],
  "payments.record": ["purchasing.payments.record"],
  "payments.reverse": ["purchasing.payments.reverse"],
  "pricelist.view": ["products.priceList.view"],
  "pricelist.create": ["products.priceList.edit"],
  "pricelist.edit": ["products.priceList.edit"],
  "pricelist.delete": ["products.catalog.delete"],
  "priceScanner.view": ["products.priceScanner.use"],
  "pricing.view": ["products.vendorPrices.view"],
  "pricing.create": ["products.vendorPrices.edit"],
  "pricing.edit": ["products.vendorPrices.edit"],
  "pricing.delete": ["products.catalog.delete"],
  "products.view": ["products.catalog.view"],
  "products.create": ["products.catalog.edit"],
  "products.edit": ["products.catalog.edit"],
  "products.delete": ["products.catalog.delete"],
  "products.dataEntry": ["products.catalog.edit"],
  "purchasingDocuments.view": ["purchasing.documents.view"],
  "purchasingDocuments.upload": ["purchasing.documents.upload"],
  "purchasingDocuments.financial": ["purchasing.documents.viewFinancial"],
  "purchasingSettings.manage": ["purchasing.settings.manage"],
  "receiving.receive": ["purchasing.receiving.receive"],
  "returns.view": ["returns.packages.view", "returns.packages.receive", "returns.items.decide"],
  "returns.create": ["returns.packages.receive"],
  "returns.edit": ["returns.items.decide"],
  "sales.view": ["sales.records.view"],
  "sales.create": ["sales.records.edit"],
  "sales.edit": ["sales.records.edit"],
  "sales.delete": ["sales.records.edit"],
  "sortingAnalytics.view": ["reports.sorting.view"],
  "tiktokAnalytics.view": ["reports.sales.view"],
  "tiktokFulfillment.view": ["fulfillment.shipments.scan"],
  "tiktokFulfillment.create": ["fulfillment.shipments.fix"],
  "tiktokFulfillment.edit": ["fulfillment.shipments.scan", "fulfillment.shipments.close", "fulfillment.shipments.fix"],
  "tiktokFulfillment.delete": ["fulfillment.shipments.fix"],
  "tiktokSortingAnalytics.view": ["reports.sorting.view"],
  "trackQuantity.view": ["products.catalog.view"],
  "trackQuantity.edit": ["products.stock.adjust"],
  // No tick today: asked by the Users page for switched people (who is signed in, signing them out).
  "sessions.view": ["access.sessions.view"],
  "sessions.end": ["access.sessions.end"],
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
  "whatnot.view": ["shows.live.run"],
  "whatnot.create": ["shows.live.run"],
  "whatnot.edit": ["shows.live.run"],
  "whatnot.delete": ["shows.live.run"],
  "whatnotAnalytics.view": ["reports.sales.view"],
  "whatnotFulfillment.view": ["fulfillment.shipments.scan"],
  "whatnotFulfillment.create": ["fulfillment.shipments.fix"],
  "whatnotFulfillment.edit": ["fulfillment.shipments.scan", "fulfillment.shipments.close", "fulfillment.shipments.fix"],
  "whatnotFulfillment.delete": ["fulfillment.shipments.fix"],
});

// Menu items (Permissions rows "menu.<item>"): shown when the page's main permission is held.
const MENU = Object.freeze({
  addProduct: ["products.catalog.edit"],
  barcodeScan: ["packing.scans.record"],
  brands: ["products.catalog.view"],
  customerService: ["customerService.tickets.work"],
  dailyChecklist: ["checklist.daily.use"],
  dataEntry: ["products.catalog.edit"],
  hbaAnalytics: ["reports.hba.view"],
  hbaOrders: ["hba.orders.view"],
  inbound: ["inbound.shipments.receive"],
  invoiceTracker: ["invoiceTracker.invoices.view"],
  labelGenerator: ["products.catalog.view"],
  lowStock: ["products.catalog.view"],
  operationsCost: ["operationsCost.records.view"],
  orders: ["orders.marketplace.view", "listings.ebay.manage"],
  packing: ["packing.scans.record"],
  packingAnalytics: ["reports.packing.view"],
  pricelist: ["products.priceList.view"],
  priceScanner: ["products.priceScanner.use"],
  products: ["products.catalog.view"],
  purchasing: ["purchasing.invoices.view", "purchasing.vendors.view", "purchasing.payments.view", "purchasing.receiving.receive"],
  returns: ["returns.packages.view", "returns.packages.receive", "returns.items.decide"],
  sales: ["sales.records.view"],
  settings: ["purchasing.settings.manage"],
  skuMerge: ["products.catalog.delete"],
  sortingAnalytics: ["reports.sorting.view"],
  tiktokAnalytics: ["reports.sales.view"],
  tiktokFulfillment: ["fulfillment.shipments.scan"],
  tiktokSortingAnalytics: ["reports.sorting.view"],
  users: ["access.users.view"],
  vendors: ["purchasing.vendors.view"],
  whatnot: ["shows.live.run"],
  whatnotAnalytics: ["reports.sales.view"],
  whatnotFulfillment: ["fulfillment.shipments.scan"],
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
