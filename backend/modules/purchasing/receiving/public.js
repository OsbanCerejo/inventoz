"use strict";

// What other modules may use from the receiving package (exported through modules/purchasing/index.js).
// Owned by the receiving work package; keep it small and stable.
//
// submitInboundRows({ invoiceId, rowIds, actor, requestId })
//   The Invoice Tracker receipt (R1.2): one transaction for stock, Inbound, batch, rows, price, average,
//   log and inbound status. `requestId` (the Idempotency-Key header) makes a retry replay the first result.
//   Resolves to { invoiceId, batchId, rowCount, inboundStatus, rows, replayed }.
//   Rejects with an error carrying `status` (and `code`) and the legacy route's messages.
//
// receiveManualInbound({ item, sku, compositeSku, quantity, date, batch, vendorInvoiceNumber, vendorName,
//                        price, priceNotes, actor })
//   The Inbound page receipt, same treatment. Resolves to { created, newQuantity, priceId }.

const db = require("../../../models");
const { createReceivingService } = require("./ReceivingService");

let service = null;
const get = () => {
  if (!service) service = createReceivingService({ sequelize: db.sequelize });
  return service;
};

module.exports = {
  submitInboundRows: (args) => get().submitInboundRows(args),
  receiveManualInbound: (args) => get().receiveManualInbound(args),
};
