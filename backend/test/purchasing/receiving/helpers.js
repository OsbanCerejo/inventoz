"use strict";

// Helpers for the R1.2 receiving tests: the real Invoice Tracker and Inbound routers on a bare app, requests
// with extra headers (Idempotency-Key), a receivable invoice built through the real API, and a normalized
// dump of everything a receipt writes, for parity and "nothing changed" checks.

const assert = require("node:assert/strict");
const { startApp } = require("../../support/http");
const { connect } = require("../../support/db");
const { baseInvoice } = require("../../invoiceTracker/helpers");

const mountReceivingApps = () =>
  startApp((app) => {
    // eslint-disable-next-line global-require
    app.use("/invoice-tracker", require("../../../routes/InvoiceTracker"));
    // eslint-disable-next-line global-require
    app.use("/inbound", require("../../../routes/Inbound"));
  });

/** Like app.request, plus custom headers. */
const send = async (app, method, path, { token, body, headers = {} } = {}) => {
  const res = await fetch(app.base + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (error) {
    json = text;
  }
  return { status: res.status, body: json };
};

/**
 * Creates an invoice through the API, marks it received and verified, opens the review and resolves every
 * row (actualQty = expected unless `actualFor(row)` says otherwise; a different quantity gets a reason).
 * Returns { invoice, rows } with the resolved rows.
 */
const receivableInvoice = async (app, token, { items, invoiceNumber, skipQuantityOnInbound = false, actualFor, extra = {} }) => {
  const call = (method, path, body) => send(app, method, `/invoice-tracker${path}`, { token, body });
  const number = invoiceNumber || baseInvoice().invoiceNumber;
  const created = await call("POST", "/", baseInvoice({ invoiceNumber: number, items, ...extra }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const marked = await call("PUT", `/${created.body.id}`, {
    ...baseInvoice({ invoiceNumber: number, items, ...extra }),
    shipmentStatus: "received",
    receivedDate: "2026-11-28",
    itemCheckStatus: "verified",
    paymentStatus: "unpaid",
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const review = await call("POST", `/${created.body.id}/inbound-review`, { skipQuantityOnInbound });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  for (const row of review.body.rows) {
    const actualQty = actualFor ? actualFor(row) : row.expectedQty;
    const body = { rowId: row.id, actualQty };
    if (Number(actualQty) !== Number(row.expectedQty)) body.mismatchReason = Number(actualQty) > Number(row.expectedQty) ? "overage" : "short_shipped";
    // eslint-disable-next-line no-await-in-loop
    const res = await call("POST", `/${created.body.id}/inbound-rows/resolve`, body);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  const rows = (await call("POST", `/${created.body.id}/inbound-review`, {})).body.rows;
  return { invoice: created.body, rows };
};

const TIME_COLUMNS = new Set([
  "createdAt",
  "updatedAt",
  "timestamp",
  "inboundedAt",
  "submittedAt",
  "inboundCompletedAt",
  "lastPriceUpdate",
  "resolvedAt",
  "occurredAt",
  "completedAt",
]);

// What a receipt writes, compared column by column (timestamps only as "set" or null).
const PARITY_TABLES = [
  ["Products", "sku"],
  ["Inbounds", "compositeSku"],
  ["ProductVendorPrices", "id"],
  ["Logs", "id"],
  ["invoiceTrackerInboundBatches", "id"],
  ["invoiceTrackerInboundRows", "id"],
  ["invoiceTrackerInvoices", "id"],
];

/** Every row of `tables`, dates as the database stores them (dateStrings), timestamps reduced to "set". */
const dumpTables = async (tables = PARITY_TABLES) => {
  const conn = await connect(require("../../support/env").database);
  try {
    const out = {};
    for (const [table, key] of tables) {
      // eslint-disable-next-line no-await-in-loop
      const [rows] = await conn.query(`SELECT * FROM \`${table}\` ORDER BY \`${key}\``);
      out[table] = rows.map((row) => {
        const copy = {};
        Object.keys(row).forEach((column) => {
          const value = row[column];
          copy[column] = TIME_COLUMNS.has(column) ? (value === null ? null : "set") : value;
        });
        return copy;
      });
    }
    return out;
  } finally {
    await conn.end();
  }
};

module.exports = { mountReceivingApps, send, receivableInvoice, dumpTables, PARITY_TABLES };
