"use strict";

// Public interface of the Purchasing module. Code outside backend/modules/purchasing may require only
// this file (enforced by test/architecture.test.js). Each work package exposes its stable surface through
// its own public.js; writes stay inside the module's services.

const db = require("../../models");
const constants = require("./constants");
const { createFeatureFlagService } = require("./flags/featureFlagService");
const { createAuthorityRegistry } = require("./flags/authorityRegistry");
const { createRouter } = require("./http/router");
const { createInvoiceTrackerAdapter } = require("./ledger/invoiceTrackerAdapter");
const { createInvoiceService } = require("./invoices/invoiceService");
const { createVendorService } = require("./vendors/vendorService");
const { createInvoiceFiles } = require("./invoices/invoiceFiles");
const { createShippingBills } = require("./invoices/shippingBills");
const shippingReads = require("./shared/shipping");
const { createLedger } = require("./ledger/public");
const { documentService } = require("./documents/public");

const featureFlags = createFeatureFlagService({ sequelize: db.sequelize });
const authority = createAuthorityRegistry({ sequelize: db.sequelize });
const invoiceTrackerPayments = createInvoiceTrackerAdapter({ sequelize: db.sequelize, authority });
// Release 4: invoice entry (add, edit, archive, restore) for both screens, on the legacy models.
const vendorService = createVendorService({ sequelize: db.sequelize });
const invoices = createInvoiceService({ sequelize: db.sequelize, models: db, adapter: invoiceTrackerPayments, vendorService });
// Dec 16: shipping done by someone other than the invoice's vendor ("Add shipping").
const shipping = createShippingBills({
  sequelize: db.sequelize,
  invoices,
  ledger: createLedger({ sequelize: db.sequelize, authority }),
  vendorService,
  adapter: invoiceTrackerPayments,
});
const router = createRouter({ featureFlags, authority, sequelize: db.sequelize, invoices, shipping });

module.exports = {
  router,
  featureFlags: {
    evaluate: featureFlags.evaluate,
    requireArea: featureFlags.requireArea,
    describeForUser: featureFlags.describeForUser,
  },
  authority: {
    ownerOf: authority.ownerOf,
    legacyWriteGuard: authority.legacyWriteGuard,
  },
  constants,
  vendors: require("./vendors/public"),
  ledger: require("./ledger/public"),
  // The Invoice Tracker's payment routes after the payment move (Release 2): they call these in their own transaction.
  invoiceTrackerPayments,
  // Release 4: the Invoice Tracker's add, edit, archive, restore and Add vendor call these; `invoices.rules` are the
  // invoice rules both screens share (items, totals, checks, the receiving rows). Plus the opening step and the old
  // files (invoices/public.js).
  invoices: { ...invoices, files: createInvoiceFiles({ sequelize: db.sequelize, documents: documentService() }), ...require("./invoices/public") },
  // Dec 17: the shippers' invoices, which the Invoice Tracker's list leaves out (Purchasing's Shipping tab has them).
  shipping: { allBillIds: () => shippingReads.allBillIds(db.sequelize) },
  receiving: require("./receiving/public"),
  documents: require("./documents/public"),
  // Dec 18: where this module stores a SKU, for "Change a SKU everywhere" (modules/skuChange).
  sku: require("./skuPlaces"),
};
