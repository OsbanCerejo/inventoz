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
// Release 5: the Invoice Tracker's other receiving steps, with its messages (same rules until the receiving opening):
//   startReceiving({ invoiceId, recordOnly, actor })          "Start Inbound" / opening the review
//   countLine({ invoiceId, rowId, actualQty, mismatchReason, actor })   "Verify" one line
//   verifyAllLines({ invoiceId, actor })                       "Verify All"
//   reopen({ invoiceId, actor })                               "Reopen — Add Missing SKUs"
//   addItemsLater({ invoiceId, items, actor })                 the items found later
//
// receiveManualInbound({ item, sku, compositeSku, quantity, date, batch, vendorInvoiceNumber, vendorName,
//                        price, priceNotes, actor })
//   The Inbound page receipt, same treatment. Resolves to { created, newQuantity, priceId }.
//
// createReceivingOpening({ sequelize }): the opening step (plan, apply, verify), scripts/purchasing/open-receiving.js.

const db = require("../../../models");
const { createReceivingService } = require("./ReceivingService");
const { createReceivingOpening } = require("./opening");

let service = null;
const get = () => {
  if (!service) service = createReceivingService({ sequelize: db.sequelize, models: db });
  return service;
};

module.exports = {
  submitInboundRows: (args) => get().submitInboundRows(args),
  startReceiving: (args) => get().startReceiving(args),
  countLine: (args) => get().countLine(args),
  verifyAllLines: (args) => get().verifyAllLines(args),
  reopen: (args) => get().reopen(args),
  addItemsLater: (args) => get().addItemsLater(args),
  receiveManualInbound: (args) => get().receiveManualInbound(args),
  createReceivingOpening,
};
