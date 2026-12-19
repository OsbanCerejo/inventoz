"use strict";

// What other modules may use from the ledger package (exported through modules/purchasing/index.js).
// Owned by the ledger work package; keep it small and stable.
//
// - createLedger({ sequelize, authority?, today? }): the LedgerService commands plus `query` (the reads).
// - PurchasingQuery: the read facade on the application's own database (created on first use). It never
//   writes; its legacy status projection is for display only.
// - buildLegacyReport(sequelize): the read-only legacy settlements reconciliation.
// - createPaymentMove({ sequelize }): the payment move (Release 2): plan (read-only), apply, verify.
// - createControlRuns({ sequelize }): the nightly integrity check (Release 2): runNightly, list.
// - createNightlyAlert(): the email sent when a night does not pass (PURCHASING_ALERT_EMAILS).
// - createCreditsOpening({ sequelize }): opening credits, refunds and holds (Release 3): plan, apply, verify.
// - createCreditLimitSwitch({ sequelize }): the switch "Credit limit decides what is due" (Release 5.5 Part B):
//   describe, set, runAll (the nightly run), afterFacilityChange.
// - createAgreementEdit({ sequelize }): editing a vendor agreement in place, or deleting it (Dec 14 and 15): preview, save,
//   previewDelete, remove.
// - changedOpenLines(before, after): the invoices whose open lines differ between two query.vendorOpenLines() snapshots.

const { createLedgerService } = require("./ledgerService");
const { createLedgerQueries, projectLegacy } = require("./queries");
const { buildLegacyReport } = require("./legacy");
const { validateTerms, describeTerms } = require("./terms");
const paymentMove = require("./paymentMove");
const creditsOpening = require("./creditsOpening");
const { createControlRuns } = require("./controlRuns");
const { createNightlyAlert } = require("./controlAlerts");
const { createAuthorityRegistry } = require("../flags/authorityRegistry");
const { todayNY } = require("./dates");
const creditLimitSwitch = require("./creditLimitSwitch");
const agreementEdit = require("./agreementEdit");
const { changedOpenLines } = require("./openLines");

const createLedger = ({ sequelize, authority = null, today, faults = null, clock = null }) => {
  const service = createLedgerService({ sequelize, authority, faults, ...(today ? { today } : {}), ...(clock ? { clock } : {}) });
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

/** Opening credits, refunds and holds (Release 3): plan (read-only), apply, verify. */
const createCreditsOpening = ({ sequelize, today = () => todayNY() } = {}) => {
  const authority = createAuthorityRegistry({ sequelize });
  const query = createLedgerQueries({ sequelize, today });
  return {
    plan: () => creditsOpening.plan(sequelize, { query, today: today() }),
    apply: ({ approvalRef, reason, actor }) => creditsOpening.apply(sequelize, { authority, query, approvalRef, reason, today: today(), ...(actor ? { actor } : {}) }),
    verify: () => creditsOpening.verify(sequelize, { query, today: today() }),
  };
};

/** The payment move on the given database. `today` (() => 'YYYY-MM-DD') and `clock` are injectable for tests. */
const createPaymentMove = ({ sequelize, today = () => todayNY(), clock = null } = {}) => {
  const authority = createAuthorityRegistry({ sequelize });
  const ledger = createLedger({ sequelize, authority, today, clock });
  return {
    plan: () => paymentMove.plan(sequelize, { today: today() }),
    apply: ({ approvalRef, reason, actor }) =>
      paymentMove.apply(sequelize, { ledger, authority, query: ledger.query, approvalRef, reason, today: today(), ...(actor ? { actor } : {}), ...(clock ? { clock } : {}) }),
    verify: () => paymentMove.verify(sequelize, { query: ledger.query, today: today() }),
  };
};

/** The credit-limit switch on the given database, with its own ledger (the nightly job and Settings use it). */
const createCreditLimitSwitch = ({ sequelize, today = () => todayNY(), log = console, ledger = null } = {}) =>
  creditLimitSwitch.createCreditLimitSwitch({ sequelize, ledger: ledger || createLedger({ sequelize, authority: createAuthorityRegistry({ sequelize }), today }), today, log });

/**
 * Editing a vendor agreement in place (Dec 14): the agreement, the invoices that follow its terms and the credit-limit
 * rule in one transaction; preview does the same and rolls it back.
 */
const createAgreementEdit = ({ sequelize, today = null, ledger = null } = {}) => {
  // eslint-disable-next-line global-require
  const { createAgreementWriter } = require("../vendors/public");
  return agreementEdit.createAgreementEdit({
    sequelize,
    ledger: ledger || createLedger({ sequelize, authority: createAuthorityRegistry({ sequelize }), ...(today ? { today } : {}) }),
    agreements: createAgreementWriter({ sequelize }),
  });
};

module.exports = {
  createLedger,
  PurchasingQuery,
  projectLegacy,
  buildLegacyReport,
  validateTerms,
  describeTerms,
  createPaymentMove,
  createCreditsOpening,
  createControlRuns,
  createNightlyAlert,
  createCreditLimitSwitch,
  createAgreementEdit,
  changedOpenLines,
};
