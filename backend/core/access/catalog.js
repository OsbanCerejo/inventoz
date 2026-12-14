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
  inbound: "Inbound",
  orders: "Orders",
  sales: "Sales",
  packing: "Packing",
  checklist: "Daily checklist",
  tiktok: "TikTok",
  whatnot: "Whatnot",
  ebay: "eBay",
  hba: "HBA website",
  customerService: "Customer service",
  invoiceTracker: "Invoice Tracker",
  purchasing: "Purchasing",
  opex: "Operating Expenses",
  operationsCost: "Operations Cost (old screen)",
  data: "Sensitive information",
});

// [key, category, label, extras]
const ENTRIES = [
  // People and access
  ["access.users.view", "admin", "See people and their access", { requiresMfa: true }],
  ["access.users.manage", "admin", "Add people, edit them, turn them off", { requiresMfa: true }],
  ["access.admins.manage", "admin", "Make someone an administrator", { ownerControlled: true, requiresMfa: true, requires: ["access.users.manage"] }],
  ["access.sessions.view", "admin", "See who is signed in", { requiresMfa: true }],
  ["access.sessions.end", "admin", "Sign people out", { requiresMfa: true }],
  ["access.mfa.reset", "admin", "Reset someone's two-step sign-in", { ownerControlled: true, requiresMfa: true, requires: ["access.users.view"] }],

  // Products
  ["products.catalog.view", "page", "See products", { help: "Product lists, product pages, search, listings, product details" }],
  ["products.catalog.create", "operation", "Add products"],
  ["products.catalog.edit", "operation", "Edit products"],
  ["products.catalog.delete", "operation", "Delete products"],
  ["products.stock.adjust", "operation", "Change stock quantities", { requires: ["products.catalog.view"] }],
  ["products.listings.syncQuantities", "admin", "Update marketplace listing quantities in bulk", { requires: ["products.catalog.view"] }],
  ["products.history.view", "admin", "See a product's change history", { requires: ["products.catalog.view"] }],
  ["products.skus.merge", "admin", "Merge two SKUs", { requires: ["products.catalog.edit"] }],
  ["products.brands.view", "page", "See brands"],
  ["products.brands.create", "operation", "Add brands"],
  ["products.brands.edit", "operation", "Edit brands and their SKU counters"],
  ["products.vendorPrices.view", "page", "See vendor prices of a product", { sensitive: "vendorPricing" }],
  ["products.vendorPrices.create", "operation", "Add vendor prices", { sensitive: "vendorPricing" }],
  ["products.vendorPrices.edit", "operation", "Edit vendor prices", { sensitive: "vendorPricing" }],
  ["products.vendorPrices.delete", "operation", "Delete vendor prices", { sensitive: "vendorPricing" }],
  ["products.priceScanner.use", "page", "Use the price scanner"],
  ["products.priceList.view", "page", "See the price list"],
  ["products.priceList.edit", "operation", "Price list links and the reorder cart"],
  ["products.priceList.upload", "operation", "Upload vendor price lists"],
  ["products.priceList.deleteUpload", "operation", "Delete uploaded price lists"],
  ["products.priceList.export", "export", "Download the reorder cart", { requires: ["products.priceList.view"] }],

  // Inbound
  ["inbound.shipments.view", "page", "See inbound shipments"],
  ["inbound.shipments.create", "operation", "Record inbound shipments"],
  ["inbound.shipments.edit", "operation", "Edit inbound shipments"],

  // Orders
  ["orders.marketplace.view", "page", "See marketplace orders", { sensitive: "customers" }],
  ["orders.marketplace.approve", "approval", "Approve marketplace orders"],

  // Sales
  ["sales.records.view", "page", "See sales records", { sensitive: "revenue" }],
  ["sales.records.create", "operation", "Create sales records"],
  ["sales.records.edit", "operation", "Edit, finalize and void sales records"],
  ["sales.records.delete", "operation", "Delete sales records"],

  // Packing
  ["packing.scans.view", "page", "See packing scans"],
  ["packing.scans.record", "operation", "Scan packages (packing mode)", { requires: [] }],
  ["packing.analytics.view", "page", "See packing analytics"],

  // Daily checklist
  ["checklist.daily.use", "operation", "Fill in the daily checklist"],

  // TikTok
  ["tiktok.shows.view", "page", "See TikTok shows"],
  ["tiktok.shows.create", "operation", "Create TikTok shows"],
  ["tiktok.shipments.view", "page", "See TikTok shipments"],
  ["tiktok.shipments.import", "operation", "Import TikTok shipments"],
  ["tiktok.shipments.scan", "operation", "Scan TikTok shipments", { pinApprovable: false }],
  ["tiktok.shipments.close", "operation", "Close TikTok shipments"],
  ["tiktok.shipments.removeLink", "operation", "Remove a linked product from a TikTok shipment", { pinApprovable: true }],
  ["tiktok.shipments.reset", "operation", "Reset unlinked auction scans (TikTok)"],
  ["tiktok.analytics.view", "page", "See TikTok analytics", { sensitive: "analytics" }],
  ["tiktok.sortingAnalytics.view", "page", "See TikTok sorting analytics"],

  // Whatnot
  ["whatnot.shows.view", "page", "See Whatnot shows"],
  ["whatnot.shows.create", "operation", "Create Whatnot shows"],
  ["whatnot.shipments.view", "page", "See Whatnot shipments"],
  ["whatnot.shipments.import", "operation", "Import Whatnot shipments"],
  ["whatnot.shipments.scan", "operation", "Scan Whatnot shipments"],
  ["whatnot.shipments.close", "operation", "Close Whatnot shipments"],
  ["whatnot.shipments.removeLink", "operation", "Remove a linked product from a Whatnot shipment", { pinApprovable: true }],
  ["whatnot.shipments.reset", "operation", "Reset unlinked auction scans (Whatnot)"],
  ["whatnot.analytics.view", "page", "See Whatnot analytics", { sensitive: "analytics" }],
  ["whatnot.sortingAnalytics.view", "page", "See Whatnot sorting analytics"],

  // eBay
  ["ebay.listings.view", "admin", "Look up eBay listings"],
  ["ebay.listings.quantity", "admin", "Change eBay quantities"],
  ["ebay.listings.price", "admin", "Change eBay prices"],
  ["ebay.listings.migrate", "admin", "Migrate eBay listings in bulk"],
  ["ebay.orders.sync", "admin", "Sync eBay orders", { requires: [] }],

  // HBA website
  ["hba.listings.view", "page", "See HBA website listings"],
  ["hba.listings.edit", "operation", "Edit HBA website listing settings", { requires: ["hba.listings.view", "products.catalog.edit"] }],
  ["hba.orders.view", "page", "See HBA website orders", { sensitive: "customers" }],
  ["hba.orders.edit", "operation", "Update HBA website orders and resend their emails"],
  ["hba.analytics.view", "page", "See HBA website analytics"],

  // Customer service
  ["customerService.tickets.view", "page", "See tickets"],
  ["customerService.tickets.create", "operation", "Create tickets"],
  ["customerService.tickets.edit", "operation", "Edit tickets and add notes"],
  ["customerService.tickets.assign", "operation", "Assign tickets to people"],
  ["customerService.tickets.resolve", "operation", "Resolve and reopen tickets"],
  ["customerService.tickets.archive", "operation", "Archive tickets"],
  ["customerService.notifications.manage", "admin", "Set people's ticket notification settings", { requires: [] }],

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

/** The data.* permissions: compared with today's access only from checkpoint 5 (field-by-field enforcement). */
const isDataPermission = (key) => String(key).startsWith("data.");

/** Short fingerprint of the whole list: changes whenever a key, label, flag or dependency changes. */
const VERSION = crypto.createHash("sha256").update(JSON.stringify(ALL)).digest("hex").slice(0, 12);

/** Fingerprint of one permission's definition (used to mark review decisions as outdated). */
const entryFingerprint = (key) => {
  const entry = get(key);
  return entry ? crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex").slice(0, 16) : "unknown";
};

module.exports = { CATEGORIES, MODULES, ALL, BY_KEY, has, get, isDataPermission, VERSION, entryFingerprint };
