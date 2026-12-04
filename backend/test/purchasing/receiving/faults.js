"use strict";

// Failure injection for the receiving tests: a BEFORE trigger that makes one kind of write fail inside the
// database, whatever code issues it. A receipt that hits it must roll back completely.
// Triggers outlive TRUNCATE, so every test removes its trigger in `finally`, and clearFaults() runs first
// in each file in case an earlier run was interrupted.

const PREFIX = "zz_fault_";

// step → [timing, table, condition on NEW/OLD]
const STEPS = {
  batch: ["BEFORE INSERT", "invoiceTrackerInboundBatches", "TRUE"],
  inbound: ["BEFORE INSERT", "Inbounds", "TRUE"],
  quantity: ["BEFORE UPDATE", "Products", "NOT (NEW.quantity <=> OLD.quantity)"],
  rowStatus: ["BEFORE UPDATE", "invoiceTrackerInboundRows", "NEW.resolutionStatus = 'inbounded'"],
  price: ["BEFORE INSERT", "ProductVendorPrices", "TRUE"],
  average: ["BEFORE UPDATE", "Products", "NOT (NEW.averagePrice <=> OLD.averagePrice)"],
  log: ["BEFORE INSERT", "Logs", "TRUE"],
  invoiceStatus: ["BEFORE UPDATE", "invoiceTrackerInvoices", "NOT (NEW.inboundStatus <=> OLD.inboundStatus)"],
  event: ["BEFORE INSERT", "purchasingEvents", "TRUE"],
  request: ["BEFORE UPDATE", "purchasingRequests", "NEW.status = 'succeeded'"],
};

const esc = (value) => String(value).replace(/'/g, "''");

/**
 * Makes `step` fail. `onlySku` limits it to rows of one SKU (tables with a sku column), so the failure lands
 * in the middle of a multi-row receipt, after earlier rows were written. `when` adds any other SQL condition.
 */
const injectFault = async (sequelize, step, { onlySku, when } = {}) => {
  const spec = STEPS[step];
  if (!spec) throw new Error(`unknown step ${step}`);
  const [timing, table, condition] = spec;
  const skuCondition = (onlySku ? ` AND NEW.sku = '${esc(onlySku)}'` : "") + (when ? ` AND (${when})` : "");
  const name = `${PREFIX}${step}`;
  await sequelize.query(`DROP TRIGGER IF EXISTS ${name}`);
  await sequelize.query(
    `CREATE TRIGGER ${name} ${timing} ON ${table} FOR EACH ROW
     BEGIN
       IF ${condition}${skuCondition} THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected fault: ${step}';
       END IF;
     END`
  );
  return () => sequelize.query(`DROP TRIGGER IF EXISTS ${name}`);
};

const clearFaults = async (sequelize) => {
  const [rows] = await sequelize.query("SHOW TRIGGERS");
  for (const row of rows) {
    if (String(row.Trigger).startsWith(PREFIX)) {
      // eslint-disable-next-line no-await-in-loop
      await sequelize.query(`DROP TRIGGER IF EXISTS ${row.Trigger}`);
    }
  }
};

/** Everything a receipt can touch, for "nothing changed" comparisons. */
const SNAPSHOT_TABLES = [
  ["Products", "sku"],
  ["Inbounds", "compositeSku"],
  ["ProductVendorPrices", "id"],
  ["Logs", "id"],
  ["invoiceTrackerInboundBatches", "id"],
  ["invoiceTrackerInboundRows", "id"],
  ["invoiceTrackerInvoices", "id"],
  ["purchasingEvents", "id"],
  ["purchasingRequests", "requestId"],
];

const snapshot = async (sequelize) => {
  const out = {};
  for (const [table, key] of SNAPSHOT_TABLES) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await sequelize.query(`SELECT * FROM ${table} ORDER BY ${key}`);
    out[table] = JSON.parse(JSON.stringify(rows));
  }
  return out;
};

module.exports = { injectFault, clearFaults, snapshot, STEPS };
