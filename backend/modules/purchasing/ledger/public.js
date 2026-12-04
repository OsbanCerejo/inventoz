"use strict";

// What other modules may use from the ledger package (exported through modules/purchasing/index.js).
// Owned by the ledger work package; keep it small and stable.
//
// - createLedger({ sequelize, authority?, today? }): the LedgerService commands plus `query` (the reads).
// - PurchasingQuery: the read facade on the application's own database (created on first use). It never
//   writes; its legacy status projection is for display only.
// - buildLegacyReport(sequelize): the read-only legacy settlements reconciliation.

const { createLedgerService } = require("./ledgerService");
const { createLedgerQueries, projectLegacy } = require("./queries");
const { buildLegacyReport } = require("./legacy");
const { validateTerms, describeTerms } = require("./terms");

const createLedger = ({ sequelize, authority = null, today, faults = null }) => {
  const service = createLedgerService({ sequelize, authority, faults, ...(today ? { today } : {}) });
  const query = createLedgerQueries({ sequelize, ...(today ? { today } : {}) });
  return { ...service, query };
};

let defaultQuery = null;
const queries = () => {
  if (!defaultQuery) {
    // eslint-disable-next-line global-require
    const { sequelize } = require("../../../models");
    defaultQuery = createLedgerQueries({ sequelize });
  }
  return defaultQuery;
};

const READS = [
  "invoiceSummary",
  "invoiceSummaries",
  "invoiceDetail",
  "vendorBalance",
  "dashboard",
  "aging",
  "statement",
  "controls",
  "listInvoices",
  "listTransactions",
  "transactionDetail",
];
const PurchasingQuery = Object.freeze(Object.fromEntries(READS.map((name) => [name, (...args) => queries()[name](...args)])));

module.exports = { createLedger, PurchasingQuery, projectLegacy, buildLegacyReport, validateTerms, describeTerms };
