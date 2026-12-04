"use strict";

// Ledger test data, written with SQL the way the Invoice Tracker and Package V would write it.
// Every vendor, invoice and amount is invented.

const { createLedger } = require("../../../../modules/purchasing/ledger/public");
const { toDecimal } = require("../../../../modules/purchasing/shared/money");
const { validateTerms: vendorTermsShape } = require("../../../../modules/purchasing/vendors/public");

let counter = 0;
/** A fresh request id (8–64 letters, digits, - or _). */
const rid = (prefix = "req") => {
  counter += 1;
  return `${prefix}-${process.pid}-${Date.now().toString(36)}-${counter}`;
};

const ADMIN = Object.freeze({ id: 1, role: "admin" });
const CLERK = Object.freeze({ id: 2, role: "listing" });

/** A ledger whose business "today" can be moved by the test. */
const makeLedger = (sequelize, { today = "2026-12-04", authority = null, faults = null } = {}) => {
  const clock = { today };
  const ledger = createLedger({ sequelize, authority, faults, today: () => clock.today });
  ledger.clock = clock;
  return ledger;
};

const insertId = async (sequelize, sql, replacements) => {
  const { QueryTypes } = require("sequelize");
  const [id] = await sequelize.query(sql, { replacements, type: QueryTypes.INSERT });
  return id;
};

const createVendor = (sequelize, { name } = {}) => {
  counter += 1;
  const n = name || `Test Vendor ${counter}`;
  return insertId(
    sequelize,
    "INSERT INTO invoiceTrackerVendors (name, normalizedName, createdAt, updatedAt) VALUES (:name, :norm, NOW(), NOW())",
    { name: n, norm: n.trim().replace(/\s+/g, " ").toLowerCase() }
  );
};

/** A terms agreement row shaped exactly as Package V stores it (its validateTerms); raw: true skips that, to test bad rows. */
const addTermsAgreement = (sequelize, vendorId, termsJson, { effectiveFrom = "2020-01-01", effectiveTo = null, status = "active", raw = false } = {}) =>
  insertId(
    sequelize,
    `INSERT INTO vendorAgreements (vendorId, kind, effectiveFrom, effectiveTo, termsJson, status)
     VALUES (:vendorId, 'terms', :effectiveFrom, :effectiveTo, :termsJson, :status)`,
    { vendorId, effectiveFrom, effectiveTo, termsJson: JSON.stringify(raw ? termsJson : vendorTermsShape(termsJson)), status }
  );

const addFacility = (sequelize, vendorId, { limitCents, basis = "net", effectiveFrom = "2020-01-01", action = "warn" }) =>
  insertId(
    sequelize,
    `INSERT INTO vendorAgreements (vendorId, kind, effectiveFrom, creditLimit, exposureBasis, creditLimitAction, status)
     VALUES (:vendorId, 'credit_facility', :effectiveFrom, :limit, :basis, :action, 'active')`,
    { vendorId, effectiveFrom, limit: limitCents === null ? null : toDecimal(limitCents), basis, action }
  );

const addCreditConfirmation = (sequelize, vendorId, { amountCents, on, source = "vendor email" }) =>
  insertId(
    sequelize,
    "INSERT INTO vendorCreditConfirmations (vendorId, availableCredit, confirmedOn, source) VALUES (:vendorId, :amount, :on, :source)",
    { vendorId, amount: toDecimal(amountCents), on, source }
  );

/**
 * An Invoice Tracker invoice written as its route would: header plus item rows. With `totalCents` only, one
 * item carries the whole amount. Returns the invoice id.
 */
const createInvoice = async (
  sequelize,
  {
    vendorId,
    number,
    orderDate = "2026-11-01",
    receivedDate = null,
    totalCents = null,
    items = null,
    shippingCents = 0,
    miscCents = 0,
    paymentStatus = "unpaid",
    paymentDueBy = null,
    paymentDate = null,
    partialPaymentCents = null,
    isArchived = false,
  }
) => {
  counter += 1;
  const [[vendor]] = await sequelize.query("SELECT name FROM invoiceTrackerVendors WHERE id = :vendorId", { replacements: { vendorId } });
  const id = await insertId(
    sequelize,
    `INSERT INTO invoiceTrackerInvoices (vendorName, vendorId, invoiceNumber, orderDate, receivedDate, shipmentStatus, shippingAmount,
                                         miscellaneousAmount, paymentStatus, paymentDueBy, paymentDate, partialPaymentAmount, isArchived,
                                         createdAt, updatedAt)
     VALUES (:vendorName, :vendorId, :number, :orderDate, :receivedDate, :shipment, :shipping, :misc, :paymentStatus, :paymentDueBy,
             :paymentDate, :partial, :archived, NOW(), NOW())`,
    {
      vendorName: vendor ? vendor.name : "Unknown",
      vendorId,
      number: number || `INV-${counter}`,
      orderDate,
      receivedDate,
      shipment: receivedDate ? "received" : "order_placed",
      shipping: toDecimal(shippingCents),
      misc: toDecimal(miscCents),
      paymentStatus,
      paymentDueBy,
      paymentDate,
      partial: partialPaymentCents === null ? null : toDecimal(partialPaymentCents),
      archived: isArchived ? 1 : 0,
    }
  );
  const lines = items || (totalCents !== null ? [{ sku: "TST-LINE", unitPriceCents: totalCents - shippingCents - miscCents, quantity: 1 }] : []);
  for (const line of lines) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `INSERT INTO invoiceTrackerInvoiceItems (invoiceId, sku, itemName, unitPrice, quantity, createdAt, updatedAt)
       VALUES (:id, :sku, :name, :price, :qty, NOW(), NOW())`,
      { replacements: { id, sku: line.sku, name: `Item ${line.sku}`, price: toDecimal(line.unitPriceCents), qty: line.quantity } }
    );
  }
  return id;
};

/** Replaces an invoice's items in SQL, exactly as the Invoice Tracker's PUT /:id does (delete and re-create). */
const replaceItems = async (sequelize, invoiceId, items) => {
  await sequelize.query("DELETE FROM invoiceTrackerInvoiceItems WHERE invoiceId = :invoiceId", { replacements: { invoiceId } });
  for (const line of items) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `INSERT INTO invoiceTrackerInvoiceItems (invoiceId, sku, itemName, unitPrice, quantity, createdAt, updatedAt)
       VALUES (:invoiceId, :sku, :name, :price, :qty, NOW(), NOW())`,
      { replacements: { invoiceId, sku: line.sku, name: `Item ${line.sku}`, price: toDecimal(line.unitPriceCents), qty: line.quantity } }
    );
  }
  await sequelize.query("UPDATE invoiceTrackerInvoices SET updatedAt = NOW() WHERE id = :invoiceId", { replacements: { invoiceId } });
};

const rowsOf = async (sequelize, sql, replacements = {}) => (await sequelize.query(sql, { replacements }))[0];
const one = async (sequelize, sql, replacements = {}) => (await rowsOf(sequelize, sql, replacements))[0];
const count = async (sequelize, table, where = "1 = 1", replacements = {}) =>
  Number((await one(sequelize, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, replacements)).n);

/** Snapshot of every ledger table (for "nothing changed" assertions). */
const ledgerSnapshot = async (sequelize) => {
  const tables = ["invoiceTerms", "invoiceObligations", "vendorTransactions", "vendorApplications", "vendorTransactionLinks", "paymentHolds", "purchasingRequests", "purchasingEvents"];
  const out = {};
  for (const t of tables) {
    // eslint-disable-next-line no-await-in-loop
    out[t] = await rowsOf(sequelize, `SELECT * FROM ${t} ORDER BY 1`);
  }
  out.legacy = await rowsOf(
    sequelize,
    "SELECT id, paymentStatus, partialPaymentAmount, paymentDate, paymentDueBy, updatedAt FROM invoiceTrackerInvoices ORDER BY id"
  );
  return JSON.stringify(out);
};

module.exports = {
  rid,
  ADMIN,
  CLERK,
  makeLedger,
  createVendor,
  addTermsAgreement,
  addFacility,
  addCreditConfirmation,
  createInvoice,
  replaceItems,
  rowsOf,
  one,
  count,
  ledgerSnapshot,
};
