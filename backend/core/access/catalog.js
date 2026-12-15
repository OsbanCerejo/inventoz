"use strict";

// The permission list (checkpoint 2, docs/permissions/PERMISSIONS-DESIGN.md section 3). The only definition of what a
// permission is: its name, kind, dependencies and security flags. Roles and exceptions (in the database) refer to these
// keys; a key that isn't here grants nothing.
//
// key            module.feature.action
// category       page, data, operation, admin, approval, export
// label, help    plain words for the review screen
// sensitive      the sensitive kind of information it reveals, if any (section 7; enforced field by field in checkpoint 5)
// ownerControlled  only the owner may give it (section 4)
// requiresMfa    holding it makes two-step sign-in required once that is switched on (today it is optional for everyone)
// pinApprovable  a supervisor PIN may approve it for someone else (section 8, checkpoint 7)
// requires       permissions it needs; without them it is not in effect. By default every action of a feature needs that
//                feature's "view", when the feature has one.
//
// Nothing here is in force yet: until checkpoint 3 today's system decides every request.

const crypto = require("crypto");

const CATEGORIES = Object.freeze(["page", "data", "operation", "admin", "approval", "export"]);

const MODULES = Object.freeze({
  access: "People and access",
  products: "Products",
  inbound: "Deliveries",
  orders: "Orders",
  packing: "Packing",
  fulfillment: "TikTok and Whatnot shipments",
  shows: "Live shows",
  reports: "Reports",
  sales: "Sales Tracker",
  hba: "HBA website",
  listings: "Marketplace listings",
  customerService: "Customer service",
  checklist: "Daily checklist",
  returns: "Returns",
  invoiceTracker: "Invoice Tracker (old screen)",
  purchasing: "Purchasing",
  opex: "Operating Expenses",
  operationsCost: "Operations Cost (old screen)",
  data: "Sensitive information",
});

// [key, category, label, extras]. In the everyday areas a permission is a job: everything one piece of work needs,
// named after what the person does. `includes` lists the permissions of the first list (Dec 13) it replaced on Dec 14
// (docs/permissions/SCREENS-AND-PERMISSIONS.md); those old names are kept below (RETIRED) for the history pages and
// the database change.
const ENTRIES = [
  // People and access
  ["access.users.view", "admin", "See people and their access", { requiresMfa: true }],
  ["access.users.manage", "admin", "Add people, edit them, turn them off", { requiresMfa: true }],
  ["access.admins.manage", "admin", "Make someone an administrator", { ownerControlled: true, requiresMfa: true, requires: ["access.users.manage"] }],
  ["access.sessions.view", "admin", "See who is signed in", { requiresMfa: true }],
  ["access.sessions.end", "admin", "Sign people out", { requiresMfa: true }],
  ["access.mfa.reset", "admin", "Reset someone's two-step sign-in", { ownerControlled: true, requiresMfa: true, requires: ["access.users.view"] }],

  // Products
  ["products.catalog.view", "page", "See products and brands", {
    help: "Product lists, product pages, search, labels, low stock, brands",
    includes: ["products.catalog.view", "products.brands.view"],
  }],
  ["products.catalog.edit", "operation", "Add and edit products and brands", {
    help: "Add Product, Edit Product, data entry, adding brands and their SKU counters",
    includes: ["products.catalog.create", "products.catalog.edit", "products.brands.create", "products.brands.edit"],
  }],
  ["products.stock.adjust", "operation", "Change stock quantities", { requires: ["products.catalog.view"] }],
  ["products.history.view", "admin", "See a product's change history", { requires: ["products.catalog.view"] }],
  ["products.vendorPrices.view", "page", "See vendor prices", { sensitive: "vendorPricing", help: "What each vendor charges for a product, on its page" }],
  ["products.vendorPrices.edit", "operation", "Add and edit vendor prices", {
    sensitive: "vendorPricing",
    includes: ["products.vendorPrices.create", "products.vendorPrices.edit"],
  }],
  ["products.priceList.view", "page", "See the price list"],
  ["products.priceList.edit", "operation", "Work the price list", {
    help: "Product links, the reorder cart and its download, uploading vendor price lists",
    includes: ["products.priceList.edit", "products.priceList.upload", "products.priceList.export"],
  }],
  ["products.priceScanner.use", "page", "Use the price scanner"],
  ["products.catalog.delete", "admin", "Delete and merge", {
    help: "Delete products, merge two SKUs, delete vendor prices and uploaded price lists",
    includes: ["products.catalog.delete", "products.skus.merge", "products.vendorPrices.delete", "products.priceList.deleteUpload"],
  }],

  // Deliveries
  ["inbound.shipments.receive", "operation", "Receive deliveries", {
    help: "See, record and edit inbound shipments",
    includes: ["inbound.shipments.view", "inbound.shipments.create", "inbound.shipments.edit"],
  }],

  // Orders
  ["orders.marketplace.view", "page", "See marketplace orders", { sensitive: "customers" }],
  ["orders.marketplace.approve", "approval", "Approve marketplace orders"],

  // Packing
  ["packing.scans.record", "operation", "Pack orders", {
    help: "Packing mode and Barcode Scan",
    requires: [],
    includes: ["packing.scans.view", "packing.scans.record"],
  }],

  // TikTok and Whatnot shipments
  ["fulfillment.shipments.scan", "operation", "Scan shipments", {
    help: "Open TikTok and Whatnot Fulfillment and scan shipments",
    includes: ["tiktok.shipments.view", "tiktok.shipments.scan", "whatnot.shipments.view", "whatnot.shipments.scan"],
  }],
  ["fulfillment.shipments.close", "operation", "Close shipments", {
    help: "TikTok and Whatnot",
    requires: ["fulfillment.shipments.scan"],
    includes: ["tiktok.shipments.close", "whatnot.shipments.close"],
  }],
  ["fulfillment.shipments.fix", "operation", "Fix shipments", {
    help: "Import shipments, reset unlinked auction scans, remove a linked product (TikTok and Whatnot)",
    pinApprovable: true,
    requires: ["fulfillment.shipments.scan"],
    includes: ["tiktok.shipments.import", "tiktok.shipments.removeLink", "tiktok.shipments.reset", "whatnot.shipments.import", "whatnot.shipments.removeLink", "whatnot.shipments.reset"],
  }],

  // Live shows
  ["shows.live.run", "operation", "Run live shows", {
    help: "See and create TikTok and Whatnot shows",
    includes: ["tiktok.shows.view", "tiktok.shows.create", "whatnot.shows.view", "whatnot.shows.create"],
  }],

  // Reports
  ["reports.packing.view", "page", "Packing reports", { includes: ["packing.analytics.view"] }],
  ["reports.sorting.view", "page", "Sorting reports", {
    help: "TikTok and Whatnot sorting analytics, with the leaderboard",
    includes: ["tiktok.sortingAnalytics.view", "whatnot.sortingAnalytics.view"],
  }],
  ["reports.sales.view", "page", "Sales analytics with money", {
    sensitive: "analytics",
    help: "TikTok and Whatnot fulfillment analytics: sales, profit, brands",
    includes: ["tiktok.analytics.view", "whatnot.analytics.view"],
  }],
  ["reports.hba.view", "page", "HBA website analytics", { includes: ["hba.analytics.view"] }],

  // Sales Tracker
  ["sales.records.view", "page", "See sales records", { sensitive: "revenue" }],
  ["sales.records.edit", "operation", "Change sales records", {
    help: "Create, edit, finalize, void and delete sales records",
    includes: ["sales.records.create", "sales.records.edit", "sales.records.delete"],
  }],

  // HBA website
  ["hba.listings.view", "page", "See HBA website listings"],
  ["hba.listings.edit", "operation", "Edit HBA website listing settings", { requires: ["hba.listings.view", "products.catalog.edit"] }],
  ["hba.orders.view", "page", "See HBA website orders", { sensitive: "customers" }],
  ["hba.orders.edit", "operation", "Update HBA website orders and resend their emails"],

  // Marketplace listings
  ["listings.ebay.manage", "admin", "eBay listings", {
    help: "Look up eBay listings, change their quantities and prices",
    includes: ["ebay.listings.view", "ebay.listings.quantity", "ebay.listings.price"],
  }],
  ["listings.bulk.run", "admin", "Bulk listing tools", {
    help: "Migrate eBay listings, sync eBay orders, update marketplace quantities in bulk",
    includes: ["ebay.listings.migrate", "ebay.orders.sync", "products.listings.syncQuantities"],
  }],

  // Customer service
  ["customerService.tickets.work", "operation", "Work tickets", {
    help: "See, create and edit tickets, add notes, resolve and reopen them",
    includes: ["customerService.tickets.view", "customerService.tickets.create", "customerService.tickets.edit", "customerService.tickets.resolve"],
  }],
  ["customerService.tickets.supervise", "operation", "Supervise tickets", {
    help: "Assign tickets to people and archive them",
    requires: ["customerService.tickets.work"],
    includes: ["customerService.tickets.assign", "customerService.tickets.archive"],
  }],
  ["customerService.notifications.manage", "admin", "Set people's ticket notification settings", { requires: [] }],

  // Daily checklist
  ["checklist.daily.use", "operation", "Fill in the daily checklist"],

  // Returns (Dec 15; docs/returns/RETURNS-PLAN.md). Each job opens the Returns screens it works on by itself.
  ["returns.packages.view", "page", "See returns", { help: "Search returns, a return's page, the waiting list and the hold shelf (read only)" }],
  ["returns.packages.receive", "operation", "Receive returns", {
    requires: [],
    help: "Scan return packages, add what was in the box and its condition; sealed items go straight back into stock",
  }],
  ["returns.items.decide", "operation", "Decide returned items", {
    requires: [],
    help: "Hold shelf: back into stock (same or another SKU), throw away, send to market; undo; reopen a finished return",
  }],

  // Invoice Tracker (old screen)
  ["invoiceTracker.invoices.view", "page", "See Invoice Tracker invoices", { sensitive: "costs" }],
  ["invoiceTracker.invoices.create", "operation", "Add Invoice Tracker invoices and vendors"],
  ["invoiceTracker.invoices.edit", "operation", "Edit Invoice Tracker invoices, files and inbound rows"],
  ["invoiceTracker.invoices.delete", "operation", "Archive Invoice Tracker invoices"],

  // Purchasing
  ["purchasing.invoices.view", "page", "Open Purchasing invoice entry"],
  ["purchasing.invoices.create", "operation", "Enter Purchasing invoices"],
  ["purchasing.invoices.edit", "operation", "Edit Purchasing invoices"],
  ["purchasing.invoices.archive", "operation", "Archive and restore Purchasing invoices"],
  ["purchasing.receiving.receive", "operation", "Receive invoices into stock", { requires: [] }],
  ["purchasing.payments.view", "page", "See invoices, payments, balances and Purchasing reports", { sensitive: "vendorBalances", requiresMfa: true }],
  ["purchasing.payments.record", "operation", "Record payments and payment terms", { sensitive: "payments", requiresMfa: true }],
  ["purchasing.payments.reverse", "operation", "Reverse payments", { sensitive: "payments", requiresMfa: true }],
  ["purchasing.payments.backdate", "admin", "Date a payment or a correction in the past", { requiresMfa: true, requires: ["purchasing.payments.record"] }],
  ["purchasing.credits.record", "operation", "Record credits and refunds", { requiresMfa: true, requires: ["purchasing.payments.view"] }],
  ["purchasing.holds.manage", "operation", "Put payments on hold and release them", { requiresMfa: true, requires: ["purchasing.payments.view"] }],
  ["purchasing.exports.download", "export", "Download Purchasing exports", { requiresMfa: true, requires: ["purchasing.payments.view"] }],
  ["purchasing.vendors.view", "page", "See vendors"],
  ["purchasing.vendors.create", "operation", "Add vendors"],
  ["purchasing.vendors.edit", "operation", "Edit vendors"],
  ["purchasing.vendors.merge", "operation", "Merge, turn off and turn on vendors"],
  ["purchasing.vendors.export", "export", "Download the vendor list"],
  ["purchasing.vendorTax.view", "data", "See vendor tax IDs", { sensitive: "taxDocuments", requiresMfa: true, requires: ["purchasing.vendors.view"] }],
  ["purchasing.banking.view", "data", "See vendor bank details", { sensitive: "bankDetails", requiresMfa: true, requires: ["purchasing.vendors.view"] }],
  ["purchasing.banking.edit", "operation", "Add and turn off vendor bank accounts", { sensitive: "bankDetails", requiresMfa: true }],
  ["purchasing.banking.approve", "approval", "Approve and verify vendor bank accounts", { sensitive: "bankDetails", requiresMfa: true, requires: ["purchasing.banking.view"] }],
  ["purchasing.documents.view", "page", "Open Purchasing documents (ordinary)"],
  ["purchasing.documents.viewFinancial", "data", "Open financial and tax documents", { sensitive: "financialFiles", requires: ["purchasing.documents.view"] }],
  ["purchasing.documents.upload", "operation", "Upload and delete Purchasing documents"],
  ["purchasing.settings.manage", "admin", "Purchasing settings (areas, rules)", { requiresMfa: true, requires: [] }],
  ["purchasing.corrections.make", "admin", "SKU corrections", { requiresMfa: true, requires: [] }],

  // Operating Expenses (owner-controlled, section 10)
  ["opex.expenses.view", "page", "See Operating Expenses", { ownerControlled: true, sensitive: "costs", requiresMfa: true }],
  ["opex.expenses.edit", "operation", "Change Operating Expenses, budgets and alerts", { ownerControlled: true, requiresMfa: true }],
  ["opex.access.manage", "admin", "Operating Expenses access and records start", { ownerControlled: true, requiresMfa: true, requires: ["opex.expenses.view"] }],

  // Operations Cost (the old screen, admins only today)
  ["operationsCost.records.view", "page", "See the old Operations Cost screen", { ownerControlled: true, sensitive: "costs", requiresMfa: true }],
  ["operationsCost.records.edit", "operation", "Change the old Operations Cost screen", { ownerControlled: true, requiresMfa: true }],

  // Sensitive information (section 7; field-by-field enforcement is checkpoint 5)
  ["data.costs.view", "data", "What we paid: costs, invoice line prices, inventory value", { sensitive: "costs", requiresMfa: true }],
  ["data.vendorPricing.view", "data", "Vendor price lists and price history", { sensitive: "vendorPricing", requiresMfa: true }],
  ["data.revenue.view", "data", "Sale prices received, order totals, payouts", { sensitive: "revenue", requiresMfa: true }],
  ["data.profit.view", "data", "Margins, profit, fees per order", { sensitive: "profit", requiresMfa: true, requires: ["data.costs.view", "data.revenue.view"] }],
  ["data.vendorBalances.view", "data", "What we owe vendors, credit used, amounts due", { sensitive: "vendorBalances", requiresMfa: true }],
  ["data.payments.view", "data", "Payments made, methods and dates", { sensitive: "payments", requiresMfa: true }],
  ["data.bankDetails.view", "data", "Full vendor bank account numbers", { sensitive: "bankDetails", requiresMfa: true }],
  ["data.taxDocuments.view", "data", "Vendor tax IDs and tax forms", { sensitive: "taxDocuments", requiresMfa: true }],
  ["data.compensation.view", "data", "Employee pay", { sensitive: "compensation", ownerControlled: true, requiresMfa: true }],
  ["data.customers.view", "data", "Buyer names, addresses, phone numbers, emails", { sensitive: "customers" }],
  ["data.financialFiles.view", "data", "Invoice files, payment proofs, sales invoices, price lists", { sensitive: "financialFiles", requiresMfa: true }],
  ["data.analytics.view", "data", "Analytics screens that show money", { sensitive: "analytics", requiresMfa: true }],
];

// The permissions of the first list (Dec 13) that were merged into jobs on Dec 14: old key -> [its label then, the job
// that replaced it]. They grant nothing. Kept so the security history and old review decisions still read in plain
// words, and for the database change that moved roles and exceptions to the jobs
// (migrations/20261214_security_050_permission_jobs.js).
const RETIRED = Object.freeze({
  "products.catalog.create": ["Add products", "products.catalog.edit"],
  "products.listings.syncQuantities": ["Update marketplace listing quantities in bulk", "listings.bulk.run"],
  "products.skus.merge": ["Merge two SKUs", "products.catalog.delete"],
  "products.brands.view": ["See brands", "products.catalog.view"],
  "products.brands.create": ["Add brands", "products.catalog.edit"],
  "products.brands.edit": ["Edit brands and their SKU counters", "products.catalog.edit"],
  "products.vendorPrices.create": ["Add vendor prices", "products.vendorPrices.edit"],
  "products.vendorPrices.delete": ["Delete vendor prices", "products.catalog.delete"],
  "products.priceList.upload": ["Upload vendor price lists", "products.priceList.edit"],
  "products.priceList.deleteUpload": ["Delete uploaded price lists", "products.catalog.delete"],
  "products.priceList.export": ["Download the reorder cart", "products.priceList.edit"],
  "inbound.shipments.view": ["See inbound shipments", "inbound.shipments.receive"],
  "inbound.shipments.create": ["Record inbound shipments", "inbound.shipments.receive"],
  "inbound.shipments.edit": ["Edit inbound shipments", "inbound.shipments.receive"],
  "sales.records.create": ["Create sales records", "sales.records.edit"],
  "sales.records.delete": ["Delete sales records", "sales.records.edit"],
  "packing.scans.view": ["See packing scans", "packing.scans.record"],
  "packing.analytics.view": ["See packing analytics", "reports.packing.view"],
  "tiktok.shows.view": ["See TikTok shows", "shows.live.run"],
  "tiktok.shows.create": ["Create TikTok shows", "shows.live.run"],
  "tiktok.shipments.view": ["See TikTok shipments", "fulfillment.shipments.scan"],
  "tiktok.shipments.import": ["Import TikTok shipments", "fulfillment.shipments.fix"],
  "tiktok.shipments.scan": ["Scan TikTok shipments", "fulfillment.shipments.scan"],
  "tiktok.shipments.close": ["Close TikTok shipments", "fulfillment.shipments.close"],
  "tiktok.shipments.removeLink": ["Remove a linked product from a TikTok shipment", "fulfillment.shipments.fix"],
  "tiktok.shipments.reset": ["Reset unlinked auction scans (TikTok)", "fulfillment.shipments.fix"],
  "tiktok.analytics.view": ["See TikTok analytics", "reports.sales.view"],
  "tiktok.sortingAnalytics.view": ["See TikTok sorting analytics", "reports.sorting.view"],
  "whatnot.shows.view": ["See Whatnot shows", "shows.live.run"],
  "whatnot.shows.create": ["Create Whatnot shows", "shows.live.run"],
  "whatnot.shipments.view": ["See Whatnot shipments", "fulfillment.shipments.scan"],
  "whatnot.shipments.import": ["Import Whatnot shipments", "fulfillment.shipments.fix"],
  "whatnot.shipments.scan": ["Scan Whatnot shipments", "fulfillment.shipments.scan"],
  "whatnot.shipments.close": ["Close Whatnot shipments", "fulfillment.shipments.close"],
  "whatnot.shipments.removeLink": ["Remove a linked product from a Whatnot shipment", "fulfillment.shipments.fix"],
  "whatnot.shipments.reset": ["Reset unlinked auction scans (Whatnot)", "fulfillment.shipments.fix"],
  "whatnot.analytics.view": ["See Whatnot analytics", "reports.sales.view"],
  "whatnot.sortingAnalytics.view": ["See Whatnot sorting analytics", "reports.sorting.view"],
  "ebay.listings.view": ["Look up eBay listings", "listings.ebay.manage"],
  "ebay.listings.quantity": ["Change eBay quantities", "listings.ebay.manage"],
  "ebay.listings.price": ["Change eBay prices", "listings.ebay.manage"],
  "ebay.listings.migrate": ["Migrate eBay listings in bulk", "listings.bulk.run"],
  "ebay.orders.sync": ["Sync eBay orders", "listings.bulk.run"],
  "hba.analytics.view": ["See HBA website analytics", "reports.hba.view"],
  "customerService.tickets.view": ["See tickets", "customerService.tickets.work"],
  "customerService.tickets.create": ["Create tickets", "customerService.tickets.work"],
  "customerService.tickets.edit": ["Edit tickets and add notes", "customerService.tickets.work"],
  "customerService.tickets.assign": ["Assign tickets to people", "customerService.tickets.supervise"],
  "customerService.tickets.resolve": ["Resolve and reopen tickets", "customerService.tickets.work"],
  "customerService.tickets.archive": ["Archive tickets", "customerService.tickets.supervise"],
});

const build = () => {
  const byKey = new Map();
  for (const [key, category, label, extra = {}] of ENTRIES) {
    const [module, feature, action] = key.split(".");
    byKey.set(key, {
      key,
      module,
      feature,
      action,
      category,
      label,
      help: extra.help || null,
      sensitive: extra.sensitive || null,
      ownerControlled: !!extra.ownerControlled,
      requiresMfa: !!extra.requiresMfa,
      pinApprovable: !!extra.pinApprovable,
      includes: Object.freeze([...(extra.includes || [key])]),
      explicitRequires: extra.requires,
    });
  }
  // Default dependency: every action of a feature needs the feature's "view", when there is one.
  for (const entry of byKey.values()) {
    let requires = entry.explicitRequires;
    if (requires === undefined) {
      const view = `${entry.module}.${entry.feature}.view`;
      requires = entry.action !== "view" && byKey.has(view) ? [view] : [];
    }
    entry.requires = Object.freeze([...requires]);
    delete entry.explicitRequires;
    Object.freeze(entry);
  }
  return byKey;
};

const BY_KEY = build();
const ALL = Object.freeze([...BY_KEY.values()]);

const has = (key) => BY_KEY.has(key);
const get = (key) => BY_KEY.get(key) || null;

/** A retired key's plain words and the job that replaced it, or null. */
const retired = (key) => (Object.prototype.hasOwnProperty.call(RETIRED, key) ? { key, label: RETIRED[key][0], job: RETIRED[key][1] } : null);

/** The job a key belongs to now: itself when it is in the list, its job when retired, else null. */
const jobOf = (key) => (BY_KEY.has(key) ? key : retired(key) ? RETIRED[key][1] : null);

/** Plain words for any key, retired ones included ("See TikTok shows (now part of Run live shows)"). */
const labelOf = (key) => {
  const e = BY_KEY.get(key);
  if (e) return e.label;
  const r = retired(key);
  return r ? `${r.label} (now part of "${BY_KEY.get(r.job).label}")` : key;
};

/** The data.* permissions: compared with today's access only from checkpoint 5 (field-by-field enforcement). */
const isDataPermission = (key) => String(key).startsWith("data.");

/** Short fingerprint of the whole list: changes whenever a key, label, flag or dependency changes. */
const VERSION = crypto.createHash("sha256").update(JSON.stringify(ALL)).digest("hex").slice(0, 12);

/** Fingerprint of one permission's definition (used to mark review decisions as outdated). */
const entryFingerprint = (key) => {
  const entry = get(key);
  return entry ? crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex").slice(0, 16) : "unknown";
};

module.exports = { CATEGORIES, MODULES, ALL, BY_KEY, RETIRED, has, get, retired, jobOf, labelOf, isDataPermission, VERSION, entryFingerprint };
