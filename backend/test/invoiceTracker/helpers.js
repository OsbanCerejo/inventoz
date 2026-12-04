"use strict";

// Shared setup for the Invoice Tracker characterization tests. They mount the real routes/InvoiceTracker.js
// router, unchanged, on a bare Express app with the test database.

const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");

const mountInvoiceTracker = () =>
  startApp((app) => {
    // eslint-disable-next-line global-require
    app.use("/invoice-tracker", require("../../routes/InvoiceTracker"));
  });

/** Today in UTC (YYYY-MM-DD), shifted by `days`. The reminder service counts days in UTC. */
const utcDate = (days = 0) => {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
  return d.toISOString().slice(0, 10);
};

const baseInvoice = (overrides = {}) => ({
  vendorName: "Northwind Fragrance Supply",
  invoiceNumber: `NFS-${Math.floor(Math.random() * 1e9)}`,
  orderDate: "2026-11-02",
  items: [],
  miscellaneousAmount: 0,
  shippingAmount: 0,
  ...overrides,
});

const setupWorld = async (db) => {
  const admin = await createUser(db, { role: "admin" });
  const p1 = await createProduct(db, { sku: "TST-ROSE-100", quantity: 5, itemName: "Rose Oud Eau de Parfum" });
  const p2 = await createProduct(db, { sku: "TST-CEDAR-50", quantity: 0, itemName: "Cedar Mist Eau de Toilette" });
  return { admin, p1, p2 };
};

module.exports = { mountInvoiceTracker, utcDate, baseInvoice, setupWorld };
