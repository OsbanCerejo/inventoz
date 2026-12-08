"use strict";

// R1.2 atomic receiving (addendum §15). One transaction per receipt: stock, Inbound records, batch, row
// status, vendor price and average, activity log and the invoice's inbound status commit together or not
// at all. Before R1.2 the price, average and log were written after the commit and could be lost while the
// employee was told the receipt worked (the invoice-288 defect).
//
// Everything a receipt writes is the same, column for column, as the legacy code wrote it
// (routes/InvoiceTracker.js inbound-submit, routes/Inbound.js POST, Services/PricingService.js); the
// parity tests in test/purchasing/receiving compare the two. Only the order of locks and the transaction
// boundary change.
//
// Lock order (README conventions): invoice → its rows (id ascending) → products (SKU ascending).
//
// Release 5 (receiving in Purchasing): the other receiving steps moved here from the Invoice Tracker's routes, so both
// screens save through one set of rules: start (stock or record only, the receiving lines), count a line, verify all,
// reopen, add items found later. Until the receiving opening (scripts/purchasing/open-receiving.js) moves
// `receiving.stock_inbound` to the service, every step does exactly what the Invoice Tracker did
// (test/invoiceTracker/receiving-before-r5.test.js pins it) and Purchasing's receiving writes are refused. After it:
// - R5-4: "Verify all" fills only the lines not counted yet; a line already verified keeps its count and reason;
// - R5-5: items added later are received without stock (their stock is added afterwards, once), but adding them no
//   longer makes the whole invoice record-only, so the invoice's own lines keep the choice made at the start. Each
//   line received from then on records whether its receipt added stock (stockOnReceipt, migration 100);
// - every step is in Purchasing's audit trail, with the screen it came from.

const { QueryTypes } = require("sequelize");
const { withTransaction, runCommand, recordEvent, httpError } = require("../shared/db");
const { createCostService, toSqlDateTime } = require("../../../core/cost");
const R = require("../invoices/rules");

const INVOICE_SUBMIT_COMMAND = "receiving.invoice_inbound_submit";
const LATER_STOCK_COMMAND = "receiving.later_items_add_stock";
const ITEMS_LATER_COMMAND = "receiving.items_added_later";
const OPEN_WRITE_TYPE = "receiving.stock_inbound";
const SOURCES = ["invoice_tracker", "purchasing"];

// The reasons a counted quantity may differ from the invoice (the Invoice Tracker's list).
const MISMATCH_REASONS = Object.freeze(["short_shipped", "damaged", "backordered", "not_in_carton", "counting_error", "overage"]);

const notOpen = () =>
  httpError(
    409,
    "Invoices are still received in the Invoice Tracker. Purchasing takes over once receiving is opened.",
    "receiving_not_open"
  );

const json = (value) => (value === null || value === undefined ? null : JSON.stringify(value));

// PricingService.createPriceFromInbound: no price given, no price row.
const hasPrice = (price) => !(price === undefined || price === null || price === "");

const isDuplicateKey = (error) => (error?.parent?.code || error?.original?.code) === "ER_DUP_ENTRY";

// Idempotency (purchasingRequests) and the audit event (purchasingEvents) need the Purchasing migrations.
// Receiving is a legacy feature and must keep working before they are applied (core/schema/schemaGuard.js):
// until both tables exist, receipts are still atomic but run without idempotency and without the event.
const PURCHASING_TABLES = ["purchasingevents", "purchasingrequests"];
const RECHECK_MS = 60 * 1000;

const createPurchasingTablesProbe = (sequelize, log = console) => {
  let present = false;
  let checkedAt = 0;
  let warned = false;
  return async () => {
    if (present) return true;
    if (Date.now() - checkedAt < RECHECK_MS) return false;
    const rows = await sequelize.query(
      "SELECT LOWER(TABLE_NAME) AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN (:names)",
      { replacements: { names: PURCHASING_TABLES }, type: QueryTypes.SELECT }
    );
    present = rows.length === PURCHASING_TABLES.length;
    checkedAt = Date.now();
    if (!present && !warned) {
      warned = true;
      log.warn("[receiving] Purchasing migrations not applied: receipts run atomically but without idempotency or audit events.");
    }
    return present;
  };
};

const createReceivingService = ({
  sequelize,
  models = null,
  cost = createCostService({ sequelize }),
  now = () => new Date(),
  purchasingTablesPresent = createPurchasingTablesProbe(sequelize),
}) => {
  if (!sequelize) throw new Error("createReceivingService needs sequelize");

  const select = (transaction, sql, replacements) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
  const insert = (transaction, sql, replacements) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.INSERT });
  const update = (transaction, sql, replacements) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.UPDATE });
  // Every Date written by a raw query is formatted here, in the connection zone (see core/cost/sqlTime.js).
  const ts = (date = now()) => toSqlDateTime(sequelize, date);
  const audit = async (transaction, event) => {
    if (await purchasingTablesPresent()) await recordEvent(sequelize, transaction, event);
  };

  // The legacy models (models/) and the invoice rules on them (the receiving lines, the item checks), loaded on first
  // use: the receipt itself is raw SQL and doesn't need them.
  let rulesCache = null;
  const legacyModels = () => models || require("../../../models"); // eslint-disable-line global-require
  const rules = () => {
    if (!rulesCache) rulesCache = R.createInvoiceRules({ models: legacyModels() });
    return rulesCache;
  };

  const sourceOf = (source) => {
    const s = source || "invoice_tracker";
    if (!SOURCES.includes(s)) throw httpError(500, `Unknown receiving source: ${s}`, "bad_source");
    return s;
  };

  /**
   * True once receiving is open in Purchasing (the opening moved `receiving.stock_inbound` to the service). Exact, no
   * cache, read in the caller's transaction. Before the Purchasing migrations: false.
   */
  const isOpen = async (transaction = null) => {
    if (!(await purchasingTablesPresent())) return false;
    try {
      const rows = await select(transaction, "SELECT owner FROM purchasingAuthority WHERE writeType = :w", { w: OPEN_WRITE_TYPE });
      return rows.length > 0 && rows[0].owner === "service";
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") return false;
      throw error;
    }
  };

  /** Whether this step may run from this screen; Purchasing writes only once receiving is open. */
  const openFor = async (source, transaction) => {
    const opened = await isOpen(transaction);
    if (source === "purchasing" && !opened) throw notOpen();
    return opened;
  };

  const insertLog = (transaction, log) => {
    const at = ts();
    return insert(
      transaction,
      `INSERT INTO Logs (timestamp, type, action, entityType, entityId, changes, previousState, newState, userId, metaData, createdAt, updatedAt)
       VALUES (:timestamp, :type, :action, :entityType, :entityId, :changes, :previousState, :newState, :userId, :metaData, :at, :at)`,
      {
        timestamp: log.timestamp ? ts(log.timestamp) : at,
        type: log.type,
        action: log.action,
        entityType: log.entityType,
        entityId: log.entityId,
        changes: json(log.changes),
        previousState: json(log.previousState),
        newState: json(log.newState),
        userId: log.userId ?? null,
        metaData: json(log.metaData),
        at,
      }
    );
  };

  /** Inserts the Inbound record. Returns false when one already exists under the key (the key is the primary key). */
  const insertInbound = async (transaction, record) => {
    try {
      await insert(
        transaction,
        `INSERT INTO Inbounds (sku, quantity, date, batch, vendorInvoiceNumber, vendorName, compositeSku)
         VALUES (:sku, :quantity, :date, :batch, :vendorInvoiceNumber, :vendorName, :compositeSku)`,
        {
          ...record,
          batch: record.batch ?? null,
          vendorInvoiceNumber: record.vendorInvoiceNumber ?? null,
          vendorName: record.vendorName ?? null,
        }
      );
      return true;
    } catch (error) {
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  };

  // ---------------------------------------------------------------------------------------------------------
  // Invoice Tracker: receive the selected, resolved rows of an invoice.
  // ---------------------------------------------------------------------------------------------------------

  // Same rules and messages as ensureInboundEligibility in routes/InvoiceTracker.js.
  const assertEligible = async (transaction, invoice) => {
    if (!invoice || invoice.isArchived) throw httpError(404, "Invoice not found", "invoice_not_found");
    if (invoice.shipmentStatus !== "received" || !invoice.receivedDate) {
      throw httpError(
        400,
        "Invoice is not eligible for inbound until shipment is marked Received and Received Date is set",
        "not_received"
      );
    }
    if (invoice.itemCheckStatus !== "verified") {
      throw httpError(400, "Invoice is not eligible for inbound until Items Check status is marked Verified", "not_verified");
    }
    const [{ n }] = await select(transaction, "SELECT COUNT(*) AS n FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id", {
      id: invoice.id,
    });
    if (Number(n) === 0) {
      throw httpError(400, "Invoice must have at least one valid item before starting inbound", "no_items");
    }
  };

  // Same rules as recomputeInvoiceInboundStatus in routes/InvoiceTracker.js.
  const recomputeInboundStatus = async (transaction, invoiceId, actorUserId) => {
    const rows = await select(transaction, "SELECT resolutionStatus FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId", {
      invoiceId,
    });
    let inboundStatus = "pending";
    let inboundCompletedAt = null;
    let inboundCompletedBy = null;
    if (rows.length > 0) {
      const inboundedCount = rows.filter((row) => row.resolutionStatus === "inbounded").length;
      if (inboundedCount === rows.length) {
        inboundStatus = "done";
        inboundCompletedAt = ts();
        inboundCompletedBy = actorUserId || null;
      } else if (inboundedCount > 0) {
        inboundStatus = "partial";
      }
    }
    await update(
      transaction,
      `UPDATE invoiceTrackerInvoices
         SET inboundStatus = :inboundStatus, inboundCompletedAt = :inboundCompletedAt, inboundCompletedBy = :inboundCompletedBy, updatedAt = :at
       WHERE id = :invoiceId`,
      { inboundStatus, inboundCompletedAt, inboundCompletedBy, at: ts(), invoiceId }
    );
    return inboundStatus;
  };

  const receiveInvoiceRows = async (transaction, { invoiceId, rowIds, actor, requestId, source = "invoice_tracker" }) => {
    const userId = actor?.id || null;
    const opened = await openFor(source, transaction);

    // 1. The invoice, locked.
    const [invoice] = await select(
      transaction,
      `SELECT id, vendorId, vendorName, invoiceNumber, receivedDate, shipmentStatus, itemCheckStatus, skipQuantityOnInbound, isArchived
         FROM invoiceTrackerInvoices WHERE id = :invoiceId AND isArchived = false FOR UPDATE`,
      { invoiceId }
    );
    if (!invoice) throw httpError(404, "Invoice not found", "invoice_not_found");
    await assertEligible(transaction, invoice);

    // 2. Its selected rows, locked. A repeated id counts as missing, as before.
    const rows = await select(
      transaction,
      `SELECT id, sku, unitPrice, actualQty, resolutionStatus${opened ? ", addedRetroactively" : ""} FROM invoiceTrackerInboundRows
        WHERE invoiceId = :invoiceId AND id IN (:rowIds) ORDER BY id FOR UPDATE`,
      { invoiceId, rowIds }
    );
    if (rows.length !== rowIds.length) {
      throw httpError(404, "One or more selected rows could not be found", "rows_not_found");
    }
    const notResolved = rows.find((row) => row.resolutionStatus !== "resolved");
    if (notResolved) {
      throw httpError(400, `Row ${notResolved.sku} must be resolved before inbounding`, "row_not_resolved");
    }

    // 3. The products of the rows that receive something, locked in SKU order (one statement, primary key order).
    const receivedSkus = [...new Set(rows.filter((row) => Number(row.actualQty || 0) > 0).map((row) => row.sku))];
    if (receivedSkus.length) {
      await select(transaction, "SELECT sku FROM Products WHERE sku IN (:skus) AND isActive = true ORDER BY sku FOR UPDATE", {
        skus: receivedSkus,
      });
    }

    // 4. The batch.
    const submittedAt = ts();
    const [batchId] = await insert(
      transaction,
      `INSERT INTO invoiceTrackerInboundBatches (invoiceId, rowCount, submittedBy, submittedAt, createdAt)
       VALUES (:invoiceId, :rowCount, :submittedBy, :submittedAt, :submittedAt)`,
      { invoiceId: invoice.id, rowCount: rows.length, submittedBy: userId, submittedAt }
    );

    // The Inbound date: the received date taken as UTC midnight, exactly as the Inbound model stored it.
    const inboundDate = ts(new Date(invoice.receivedDate));
    const results = [];

    for (const row of rows) {
      const actualQty = Number(row.actualQty || 0);
      // R5-5 (after the opening): an item added later is received without stock, whatever the invoice's choice.
      const addsStock = !invoice.skipQuantityOnInbound && !(opened && Number(row.addedRetroactively) === 1);
      const result = { rowId: row.id, sku: row.sku, inboundedQty: actualQty, compositeSku: null, priceId: null, averagePrice: null };
      if (opened) result.stockAdded = actualQty > 0 && addsStock;

      if (actualQty > 0) {
        const compositeSku = `INVTRACK-${invoice.id}-${row.id}`;
        result.compositeSku = compositeSku;

        // eslint-disable-next-line no-await-in-loop
        const [product] = await select(transaction, "SELECT sku, quantity FROM Products WHERE sku = :sku AND isActive = true FOR UPDATE", {
          sku: row.sku,
        });
        if (!product) throw httpError(400, `Product not found for SKU ${row.sku}`, "product_not_found");

        // 5. The Inbound record, on the existing INVTRACK-<invoice>-<row> key.
        // eslint-disable-next-line no-await-in-loop
        const created = await insertInbound(transaction, {
          sku: row.sku,
          quantity: String(actualQty),
          date: inboundDate,
          vendorInvoiceNumber: invoice.invoiceNumber,
          vendorName: invoice.vendorName,
          compositeSku,
        });
        if (!created) throw httpError(409, `This invoice row was already inbounded (${row.sku})`, "already_inbounded");

        // 6. Stock, unless the invoice is record-only (or, after the opening, the line was added later).
        if (addsStock) {
          // eslint-disable-next-line no-await-in-loop
          await update(transaction, "UPDATE Products SET quantity = :quantity WHERE sku = :sku", {
            quantity: Number(product.quantity || 0) + actualQty,
            sku: product.sku,
          });
        }
      }

      // 7. Row status; after the opening also whether this receipt added stock (migration 100).
      // eslint-disable-next-line no-await-in-loop
      await update(
        transaction,
        `UPDATE invoiceTrackerInboundRows
            SET batchId = :batchId, resolutionStatus = 'inbounded', inboundedQty = :inboundedQty,
                inboundCompositeSku = :inboundCompositeSku, inboundedBy = :inboundedBy, inboundedAt = :at, updatedAt = :at${
                  opened ? ", stockOnReceipt = :stockOnReceipt" : ""
                }
          WHERE id = :rowId`,
        {
          batchId,
          inboundedQty: actualQty,
          inboundCompositeSku: result.compositeSku,
          inboundedBy: userId,
          at: ts(),
          rowId: row.id,
          stockOnReceipt: actualQty > 0 && addsStock ? 1 : 0,
        }
      );

      if (result.compositeSku) {
        // 8. Vendor price row and average (PricingService.createPriceFromInbound, now inside the transaction).
        if (hasPrice(row.unitPrice)) {
          // eslint-disable-next-line no-await-in-loop
          const acquisition = await cost.recordAcquisition(transaction, {
            sku: row.sku,
            vendorInvoiceNumber: invoice.invoiceNumber,
            vendorName: invoice.vendorName,
            price: row.unitPrice,
            quantity: actualQty,
            inboundCompositeSku: result.compositeSku,
            notes: `Created from Invoice Tracker invoice ${invoice.invoiceNumber}`,
            userId,
            productLocked: true,
          });
          result.priceId = acquisition.priceId;
          result.averagePrice = acquisition.averagePrice;
        }

        // 9. Activity log, as before.
        // eslint-disable-next-line no-await-in-loop
        await insertLog(transaction, {
          type: "invoice_tracker_inbound",
          action: "create",
          entityType: "inbound",
          entityId: result.compositeSku,
          changes: null,
          previousState: null,
          newState: {
            sku: row.sku,
            quantity: actualQty,
            date: invoice.receivedDate,
            vendorName: invoice.vendorName,
            vendorInvoiceNumber: invoice.invoiceNumber,
          },
          userId: actor?.id ? String(actor.id) : null,
          metaData: { source: "invoice_tracker", invoiceId: invoice.id, invoiceInboundRowId: row.id },
        });
      }
      results.push(result);
    }

    // 10. The invoice's inbound status.
    const inboundStatus = await recomputeInboundStatus(transaction, invoice.id, userId);

    await audit(transaction, {
      userId,
      action: "receiving.invoice_rows_inbounded",
      entityType: "invoice_inbound_batch",
      entityId: batchId,
      vendorId: invoice.vendorId || null,
      invoiceId: invoice.id,
      after: {
        batchId,
        rowCount: rows.length,
        stockUpdated: !invoice.skipQuantityOnInbound,
        inboundStatus,
        rows: results,
        ...(opened ? { source } : {}),
      },
      requestId: requestId || null,
    });

    return { invoiceId: invoice.id, batchId, rowCount: rows.length, inboundStatus, rows: results };
  };

  /**
   * Receives the selected rows of an Invoice Tracker invoice in one transaction.
   * With a `requestId` (the Idempotency-Key header) a repeat returns the first result (`replayed: true`)
   * instead of running again; without one it is still atomic.
   * Errors carry `status` and the same messages as the legacy route.
   */
  const submitInboundRows = async ({ invoiceId, rowIds, actor, requestId, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id", "invalid_invoice_id");
    const ids = Array.isArray(rowIds) ? rowIds.map(Number).filter((value) => Number.isInteger(value) && value > 0) : [];
    if (!ids.length) throw httpError(400, "Select at least one resolved row to inbound", "no_rows");
    // Purchasing's screen always sends a request key, so a double click or a retry never receives twice.
    if (source === "purchasing" && !requestId) {
      throw httpError(400, "A request id (8–64 letters, digits, - or _) is required for this action.", "request_id_required");
    }

    const work = (transaction) => receiveInvoiceRows(transaction, { invoiceId: id, rowIds: ids, actor, requestId, source });
    if (requestId && (await purchasingTablesPresent())) {
      return runCommand(
        sequelize,
        {
          requestId,
          command: INVOICE_SUBMIT_COMMAND,
          payload: { invoiceId: id, rowIds: [...ids].sort((a, b) => a - b) },
          userId: actor?.id || null,
        },
        work
      );
    }
    return { ...(await withTransaction(sequelize, work)), replayed: false };
  };

  // ---------------------------------------------------------------------------------------------------------
  // Release 5: the other receiving steps, for both screens. Messages, checks and writes are the Invoice Tracker's
  // (routes/InvoiceTracker.js before Release 5); the receiving-before-r5 tests pin them. Each step is one
  // transaction and locks the invoice first, then its lines (id order).
  // ---------------------------------------------------------------------------------------------------------

  const invoiceIdOf = (invoiceId) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id", "invalid_invoice_id");
    return id;
  };

  const lockOpenInvoice = async (transaction, id) => {
    const [invoice] = await select(
      transaction,
      `SELECT id, vendorId, vendorName, invoiceNumber, receivedDate, shipmentStatus, itemCheckStatus, inboundStatus, skipQuantityOnInbound,
              reopenedAt, inboundCompletedBy, lastUpdatedBy, isArchived
         FROM invoiceTrackerInvoices WHERE id = :id AND isArchived = false FOR UPDATE`,
      { id }
    );
    if (!invoice) throw httpError(404, "Invoice not found", "invoice_not_found");
    return invoice;
  };

  const lineEvent = (row) => ({
    rowId: row.id,
    sku: row.sku,
    expectedQty: Number(row.expectedQty),
    countedQty: row.actualQty === null || row.actualQty === undefined ? null : Number(row.actualQty),
    status: row.resolutionStatus,
    reason: row.mismatchReason || null,
  });

  /**
   * Starts receiving (the Invoice Tracker's "Start Inbound" and every opening of its review): while nothing is received
   * the record-only choice is saved (`recordOnly === true`, anything else means "add to stock"); the receiving lines
   * are brought in line with the invoice's items; the inbound status is recomputed. Purchasing must send a true or
   * false, and can't change the choice once a line is received.
   */
  const startReceiving = async ({ invoiceId, recordOnly, actor, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = invoiceIdOf(invoiceId);
    if (source === "purchasing" && typeof recordOnly !== "boolean") {
      throw Object.assign(httpError(400, "Choose whether receiving adds the items to stock or records them only.", "record_only_required"), {
        field: "recordOnly",
      });
    }
    return withTransaction(sequelize, async (transaction) => {
      const opened = await openFor(source, transaction);
      const invoice = await lockOpenInvoice(transaction, id);
      await assertEligible(transaction, invoice);
      const wasPending = invoice.inboundStatus === "pending";
      const wanted = recordOnly === true;
      const userId = actor?.id || null;
      if (!wasPending && source === "purchasing" && Boolean(invoice.skipQuantityOnInbound) !== wanted) {
        throw httpError(409, "Receiving has started on this invoice, so whether it adds to stock can't change any more.", "record_only_locked");
      }
      let changed = false;
      // As the Invoice Tracker's model did: written only when something differs (then updatedAt moves too).
      if (wasPending && (Boolean(invoice.skipQuantityOnInbound) !== wanted || (invoice.lastUpdatedBy ?? null) !== userId)) {
        await update(transaction, "UPDATE invoiceTrackerInvoices SET skipQuantityOnInbound = :skip, lastUpdatedBy = :userId, updatedAt = :at WHERE id = :id", {
          skip: wanted ? 1 : 0,
          userId,
          at: ts(),
          id,
        });
        changed = true;
      }
      await rules().syncInvoiceInboundRows({ id }, transaction);
      const inboundStatus = await recomputeInboundStatus(transaction, id, invoice.inboundCompletedBy || null);
      if (opened && wasPending) {
        await audit(transaction, {
          userId,
          action: "receiving.started",
          entityType: "invoice",
          entityId: id,
          vendorId: invoice.vendorId || null,
          invoiceId: id,
          before: { recordOnly: Boolean(invoice.skipQuantityOnInbound) },
          after: { recordOnly: wanted, changed, source },
        });
      }
      return { invoiceId: id, inboundStatus, recordOnly: wasPending ? wanted : Boolean(invoice.skipQuantityOnInbound) };
    });
  };

  /**
   * Counts one line (the Invoice Tracker's "Verify"): the quantity that arrived, and a reason when it differs from the
   * invoice. A line can be counted again until it is received.
   */
  const countLine = async ({ invoiceId, rowId, actualQty, mismatchReason, actor, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = Number(invoiceId);
    const lineId = Number(rowId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(lineId) || lineId <= 0) {
      throw httpError(400, "Invalid invoice or row id", "invalid_id");
    }
    return withTransaction(sequelize, async (transaction) => {
      const opened = await openFor(source, transaction);
      const invoice = await lockOpenInvoice(transaction, id);
      await assertEligible(transaction, invoice);
      const [row] = await select(
        transaction,
        `SELECT id, sku, expectedQty, actualQty, resolutionStatus, mismatchReason FROM invoiceTrackerInboundRows
          WHERE id = :lineId AND invoiceId = :id FOR UPDATE`,
        { lineId, id }
      );
      if (!row) throw httpError(404, "Inbound row not found", "row_not_found");
      if (row.resolutionStatus === "inbounded") throw httpError(409, "This row has already been inbounded", "already_inbounded");

      const qty = R.toPositiveInteger(actualQty, { allowZero: true });
      if (qty === null) throw Object.assign(httpError(400, "Actual quantity must be 0 or greater", "bad_quantity"), { field: "actualQty" });
      const reason = R.sanitizeString(mismatchReason);
      const isMatch = Number(qty) === Number(row.expectedQty || 0);
      if (!isMatch && !MISMATCH_REASONS.includes(reason)) {
        throw Object.assign(httpError(400, "Mismatch reason is required when actual quantity differs from expected", "reason_required"), {
          field: "mismatchReason",
        });
      }
      const userId = actor?.id || null;
      const at = ts();
      await update(
        transaction,
        `UPDATE invoiceTrackerInboundRows
            SET actualQty = :qty, deltaQty = :delta, resolutionStatus = 'resolved', resolutionType = :type, mismatchReason = :reason,
                resolvedBy = :userId, resolvedAt = :at, updatedAt = :at
          WHERE id = :lineId`,
        { qty, delta: qty - Number(row.expectedQty || 0), type: isMatch ? "match" : "mismatch", reason: isMatch ? null : reason, userId, at, lineId }
      );
      const inboundStatus = await recomputeInboundStatus(transaction, id, userId);
      if (opened) {
        await audit(transaction, {
          userId,
          action: "receiving.line_counted",
          entityType: "invoice_inbound_row",
          entityId: lineId,
          vendorId: invoice.vendorId || null,
          invoiceId: id,
          before: lineEvent(row),
          after: { ...lineEvent({ ...row, actualQty: qty, resolutionStatus: "resolved", mismatchReason: isMatch ? null : reason }), source },
        });
      }
      return { invoiceId: id, rowId: lineId, inboundStatus };
    });
  };

  /**
   * "Verify all": lines not received yet are verified at the invoiced quantity. Before the opening every one of them
   * (a line already counted with a difference too, as the Invoice Tracker did); after it only the lines not counted
   * yet (R5-4).
   */
  const verifyAllLines = async ({ invoiceId, actor, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = invoiceIdOf(invoiceId);
    return withTransaction(sequelize, async (transaction) => {
      const opened = await openFor(source, transaction);
      const invoice = await lockOpenInvoice(transaction, id);
      await assertEligible(transaction, invoice);
      const rows = await select(
        transaction,
        `SELECT id, sku, expectedQty, actualQty, resolutionStatus, mismatchReason FROM invoiceTrackerInboundRows
          WHERE invoiceId = :id AND resolutionStatus ${opened ? "= 'pending'" : "<> 'inbounded'"} ORDER BY id FOR UPDATE`,
        { id }
      );
      const userId = actor?.id || null;
      const at = ts();
      for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        await update(
          transaction,
          `UPDATE invoiceTrackerInboundRows
              SET actualQty = :qty, deltaQty = 0, resolutionStatus = 'resolved', resolutionType = 'match', mismatchReason = NULL,
                  resolvedBy = :userId, resolvedAt = :at, updatedAt = :at
            WHERE id = :rowId`,
          { qty: Number(row.expectedQty || 0), userId, at, rowId: row.id }
        );
      }
      const inboundStatus = await recomputeInboundStatus(transaction, id, userId);
      if (opened) {
        const [{ kept }] = await select(
          transaction,
          "SELECT COUNT(*) AS kept FROM invoiceTrackerInboundRows WHERE invoiceId = :id AND resolutionStatus = 'resolved' AND id NOT IN (:ids)",
          { id, ids: rows.length ? rows.map((r) => r.id) : [0] }
        );
        await audit(transaction, {
          userId,
          action: "receiving.lines_verified_all",
          entityType: "invoice",
          entityId: id,
          vendorId: invoice.vendorId || null,
          invoiceId: id,
          after: { rows: rows.map((r) => ({ rowId: r.id, sku: r.sku, qty: Number(r.expectedQty || 0) })), keptCounted: Number(kept), source },
        });
      }
      return { invoiceId: id, verified: rows.length, inboundStatus };
    });
  };

  /** The Invoice Tracker's "Reopen": allowed once something is received, so items found later can be added. */
  const reopen = async ({ invoiceId, actor, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = invoiceIdOf(invoiceId);
    return withTransaction(sequelize, async (transaction) => {
      const opened = await openFor(source, transaction);
      const [invoice] = await select(
        transaction,
        "SELECT id, vendorId, inboundStatus, reopenedAt, isArchived FROM invoiceTrackerInvoices WHERE id = :id FOR UPDATE",
        { id }
      );
      if (!invoice) throw httpError(404, "Invoice not found", "invoice_not_found");
      if (invoice.isArchived) throw httpError(400, "Archived invoices cannot be reopened", "invoice_archived");
      if (invoice.inboundStatus === "pending") {
        throw httpError(400, "Invoice is still in pending inbound state — no need to reopen", "nothing_received");
      }
      const userId = actor?.id || null;
      const at = ts();
      await update(transaction, "UPDATE invoiceTrackerInvoices SET reopenedAt = :at, reopenedBy = :userId, lastUpdatedBy = :userId, updatedAt = :at WHERE id = :id", {
        at,
        userId,
        id,
      });
      if (opened) {
        await audit(transaction, {
          userId,
          action: "receiving.reopened",
          entityType: "invoice",
          entityId: id,
          vendorId: invoice.vendorId || null,
          invoiceId: id,
          before: { reopenedAt: invoice.reopenedAt ? new Date(invoice.reopenedAt).toISOString() : null },
          after: { source },
        });
      }
      return { invoiceId: id };
    });
  };

  const addLaterItems = async (transaction, { id, items, actor, source, requestId = null }) => {
    const opened = await openFor(source, transaction);
    const invoice = await lockOpenInvoice(transaction, id);
    const userId = actor?.id || null;
    if (source === "purchasing") {
      // One step in Purchasing: reopening is part of adding.
      if (invoice.inboundStatus === "pending") {
        throw httpError(409, "Nothing on this invoice is received yet: change its lines with Edit invoice instead.", "nothing_received");
      }
    } else {
      if (!invoice.reopenedAt) throw httpError(400, "Invoice must be reopened before adding retroactive items", "not_reopened");
      if (invoice.inboundStatus === "pending") {
        throw httpError(400, "Invoice is still pending — use the normal edit flow to add items", "nothing_received");
      }
    }

    const built = await rules().buildItems(items);
    if (!built.length) throw httpError(400, "At least one valid item is required", "no_items");

    const { InvoiceTrackerInvoiceItem, InvoiceTrackerInboundRow } = legacyModels();
    const addedAt = now();
    await InvoiceTrackerInvoiceItem.bulkCreate(
      built.map((item) => ({ ...item, invoiceId: id, addedRetroactively: true, retroactivelyAddedAt: addedAt, retroactivelyAddedBy: userId })),
      { transaction }
    );
    // One receiving line per new SKU and price, never merged with an existing line (which may be received already).
    const rowIds = [];
    for (const group of R.groupInvoiceItems(built)) {
      // eslint-disable-next-line no-await-in-loop
      const row = await InvoiceTrackerInboundRow.create(
        {
          invoiceId: id,
          sku: group.sku,
          itemName: group.itemName,
          unitPrice: group.unitPrice,
          expectedQty: group.expectedQty,
          actualQty: null,
          deltaQty: null,
          resolutionStatus: "pending",
          resolutionType: null,
          mismatchReason: null,
          inboundedQty: null,
          inboundCompositeSku: null,
          resolvedBy: null,
          resolvedAt: null,
          inboundedBy: null,
          inboundedAt: null,
        },
        { transaction }
      );
      rowIds.push(row.id);
    }
    // Marks them for "Items added later" (decision R2-5). The column comes with migration 070; a database without it
    // still takes the items, as before (the migration marks such rows itself).
    try {
      await update(transaction, "UPDATE invoiceTrackerInboundRows SET addedRetroactively = 1 WHERE id IN (:ids)", { ids: rowIds });
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) !== "ER_BAD_FIELD_ERROR") throw error;
    }
    if (source === "purchasing" && !invoice.reopenedAt) {
      await update(transaction, "UPDATE invoiceTrackerInvoices SET reopenedAt = :at, reopenedBy = :userId WHERE id = :id", { at: ts(addedAt), userId, id });
    }
    const inboundStatus = await recomputeInboundStatus(transaction, id, userId);

    if (!opened) {
      // Before the opening (and R5-5): the whole invoice becomes record-only, written as the Invoice Tracker's model
      // wrote it (only when something differs).
      if (!invoice.skipQuantityOnInbound || (invoice.lastUpdatedBy ?? null) !== userId) {
        await update(transaction, "UPDATE invoiceTrackerInvoices SET skipQuantityOnInbound = 1, lastUpdatedBy = :userId, updatedAt = :at WHERE id = :id", {
          userId,
          at: ts(),
          id,
        });
      }
    } else {
      // R5-5: only the new lines are received without stock (ReceivingService.receiveInvoiceRows); the invoice keeps its
      // choice. The invoice changed, so its save stamp moves.
      await update(transaction, "UPDATE invoiceTrackerInvoices SET lastUpdatedBy = :userId, updatedAt = :at WHERE id = :id", { userId, at: ts(), id });
      await audit(transaction, {
        userId,
        action: "receiving.items_added_later",
        entityType: "invoice",
        entityId: id,
        vendorId: invoice.vendorId || null,
        invoiceId: id,
        after: {
          items: built.map((i) => ({ sku: i.sku, quantity: i.quantity, unitPriceCents: Math.round(Number(i.unitPrice) * 100) })),
          rowIds,
          recordOnly: Boolean(invoice.skipQuantityOnInbound),
          source,
        },
        requestId,
      });
    }
    return { invoiceId: id, rowIds, inboundStatus };
  };

  /**
   * Items found later that weren't on the invoice (the Invoice Tracker's "Reopen — Add Missing SKUs"): they become
   * invoice lines marked added later, each with a receiving line of its own. The Invoice Tracker reopens first;
   * Purchasing does both in one step, with a request key (a repeat returns the first result).
   */
  const addItemsLater = async ({ invoiceId, items, actor, requestId, source: rawSource } = {}) => {
    const source = sourceOf(rawSource);
    const id = invoiceIdOf(invoiceId);
    const work = (transaction) => addLaterItems(transaction, { id, items, actor, source, requestId: requestId || null });
    if (source !== "purchasing") return withTransaction(sequelize, work);
    return runCommand(
      sequelize,
      { requestId, command: ITEMS_LATER_COMMAND, payload: { invoiceId: id, items: Array.isArray(items) ? items : null }, userId: actor?.id || null },
      work
    );
  };

  // ---------------------------------------------------------------------------------------------------------
  // Inbound page: one SKU, typed in by hand (routes/Inbound.js POST).
  // ---------------------------------------------------------------------------------------------------------

  /**
   * Stock, Inbound record, vendor price and average, and the log in one transaction.
   * `created: false` when the compositeSku already exists (nothing changes; a log row records the attempt).
   * Price input the old code refused (no invoice number, not a number) is skipped exactly as before, and the
   * receipt goes ahead; a failure while writing anything rolls everything back.
   */
  const receiveManualInbound = ({ item = {}, sku, compositeSku, quantity, date, batch, vendorInvoiceNumber = null, vendorName = null, price, priceNotes, actor }) =>
    withTransaction(sequelize, async (transaction) => {
      const userId = actor?.id || null;
      const [product] = await select(transaction, "SELECT sku, quantity FROM Products WHERE sku = :sku AND isActive = true FOR UPDATE", { sku });
      if (!product) throw Object.assign(httpError(404, "Product not found", "product_not_found"), { statusCode: 404 });

      const created = await insertInbound(transaction, {
        sku,
        quantity: String(quantity),
        date: ts(date),
        batch: batch === undefined ? null : batch,
        compositeSku,
        vendorInvoiceNumber,
        vendorName,
      });

      if (!created) {
        const [found] = await select(
          transaction,
          "SELECT sku, quantity, date, batch, vendorInvoiceNumber, vendorName, compositeSku FROM Inbounds WHERE compositeSku = :compositeSku",
          { compositeSku }
        );
        await insertLog(transaction, {
          type: "inbound",
          action: "create",
          entityType: "inbound",
          entityId: compositeSku,
          changes: null,
          previousState: found,
          newState: item,
          userId: actor ? String(actor.id) : null,
          metaData: { source: "inbound_post", note: "Duplicate compositeSku, inbound record already existed" },
        });
        return { created: false };
      }

      const newQuantity = (Number.parseInt(product.quantity, 10) || 0) + quantity;
      await update(transaction, "UPDATE Products SET quantity = :quantity WHERE sku = :sku", { quantity: newQuantity, sku: product.sku });

      let acquisition = null;
      if (hasPrice(price)) {
        const data = {
          sku,
          vendorInvoiceNumber,
          vendorName,
          price,
          quantity,
          inboundCompositeSku: compositeSku,
          notes: priceNotes,
          userId,
          productLocked: true,
        };
        const refused = cost.validateAcquisition(data);
        if (refused) {
          // As before: the price is not recorded, the inbound is (owner decision pending, see the R1.2 report).
          console.error("Error creating vendor price from inbound:", refused);
        } else {
          acquisition = await cost.recordAcquisition(transaction, data);
        }
      }

      await insertLog(transaction, {
        type: "inbound",
        action: "create",
        entityType: "inbound",
        entityId: compositeSku,
        changes: null,
        previousState: null,
        newState: { ...item, quantity, vendorInvoiceNumber, vendorName },
        userId: actor ? String(actor.id) : null,
        metaData: { source: "inbound_post", createdWithPricing: true, stockUpdated: true },
      });

      await audit(transaction, {
        userId,
        action: "receiving.manual_inbound",
        entityType: "inbound",
        entityId: compositeSku,
        after: {
          sku,
          quantity,
          newQuantity,
          priceId: acquisition ? acquisition.priceId : null,
          averagePrice: acquisition ? acquisition.averagePrice : null,
        },
      });

      return { created: true, newQuantity, priceId: acquisition ? acquisition.priceId : null };
    });

  // ---------------------------------------------------------------------------------------------------------
  // Items added later (decision R2-5): the inbound rows the Invoice Tracker's retroactive items button makes
  // (invoiceTrackerInboundRows.addedRetroactively, migration 070). They are received without stock, because the
  // invoice is record-only from then on (routes/InvoiceTracker.js). Once received, their stock can be added here,
  // once per row, by someone who confirmed the items were never counted. The Inbound record and the price history
  // were written at receipt and don't change; only Products.quantity, the row's stockAdded* columns, a log row and
  // the audit event are written, in one transaction.
  // ---------------------------------------------------------------------------------------------------------

  // Whether a received line's stock went in when it was received. Lines received after the receiving opening record it
  // (stockOnReceipt, migration 100). Before it, an item added later went in with stock only if its invoice wasn't
  // record-only: the retroactive button has forced record-only since Aug 13 2026, so only rows added between Jul 16
  // and Aug 13 2026 were received with stock.
  const stockInOnReceipt = (row, invoice) =>
    row.stockOnReceipt === null || row.stockOnReceipt === undefined ? !invoice.skipQuantityOnInbound : Number(row.stockOnReceipt) === 1;

  const laterState = (row, invoice) => {
    if (row.resolutionStatus !== "inbounded") return "waiting";
    if (!(Number(row.inboundedQty) > 0)) return "nothing_received";
    if (row.stockAddedAt) return "stock_added";
    if (stockInOnReceipt(row, invoice)) return "stock_added_on_receipt";
    return "not_in_stock";
  };

  /** The invoice's items added later and what happened to their stock. Unit prices only with includeUnitPrices. */
  const laterItems = async (invoiceId, { includeUnitPrices = false } = {}) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id", "invalid_invoice_id");
    const [invoice] = await select(null, "SELECT id, skipQuantityOnInbound FROM invoiceTrackerInvoices WHERE id = :id", { id });
    if (!invoice) throw httpError(404, "Invoice not found", "invoice_not_found");
    const rows = await select(
      null,
      `SELECT r.id, r.sku, r.itemName, r.unitPrice, r.expectedQty, r.actualQty, r.resolutionStatus, r.inboundedQty, r.inboundedAt,
              r.createdAt, r.stockAddedQty, r.stockAddedAt, r.stockOnReceipt, COALESCE(u.name, u.username) AS stockAddedByName
         FROM invoiceTrackerInboundRows r LEFT JOIN Users u ON u.id = r.stockAddedBy
        WHERE r.invoiceId = :id AND r.addedRetroactively = 1 ORDER BY r.id`,
      { id }
    );
    const skus = [...new Set(rows.map((r) => r.sku))];
    // Products are looked up by value: the SKU columns of the two tables don't share one collation.
    const products = skus.length ? await select(null, "SELECT sku, quantity, isActive FROM Products WHERE sku IN (:skus)", { skus }) : [];
    const bySku = new Map(products.map((p) => [String(p.sku).toLowerCase(), p]));
    return {
      invoiceId: id,
      recordOnly: Boolean(invoice.skipQuantityOnInbound),
      rows: rows.map((r) => {
        const p = bySku.get(String(r.sku).toLowerCase());
        return {
          rowId: r.id,
          sku: r.sku,
          itemName: r.itemName,
          expectedQty: Number(r.expectedQty),
          ...(includeUnitPrices ? { unitPriceCents: Math.round(Number(r.unitPrice) * 100) } : {}),
          addedAt: r.createdAt,
          state: laterState(r, invoice),
          receivedQty: r.resolutionStatus === "inbounded" ? Number(r.inboundedQty || 0) : null,
          receivedAt: r.inboundedAt,
          stockAddedQty: r.stockAddedQty === null ? null : Number(r.stockAddedQty),
          stockAddedAt: r.stockAddedAt,
          stockAddedByName: r.stockAddedByName || null,
          stockNow: p && p.isActive ? Number(p.quantity || 0) : null,
        };
      }),
    };
  };

  const addLaterStock = async (transaction, { invoiceId, rowIds, actor, requestId }) => {
    const userId = actor?.id || null;

    // 1. The invoice, locked.
    const [invoice] = await select(
      transaction,
      "SELECT id, vendorId, vendorName, invoiceNumber, skipQuantityOnInbound, isArchived FROM invoiceTrackerInvoices WHERE id = :invoiceId FOR UPDATE",
      { invoiceId }
    );
    if (!invoice || invoice.isArchived) throw httpError(404, "Invoice not found", "invoice_not_found");

    // 2. Its selected rows, locked (id order). Every one must be an item added later, received, not yet in stock.
    const rows = await select(
      transaction,
      `SELECT id, sku, addedRetroactively, resolutionStatus, inboundedQty, inboundCompositeSku, stockAddedAt, stockOnReceipt
         FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId AND id IN (:rowIds) ORDER BY id FOR UPDATE`,
      { invoiceId, rowIds }
    );
    if (rows.length !== rowIds.length) throw httpError(404, "One or more selected rows could not be found", "rows_not_found");
    rows.forEach((row) => {
      if (!row.addedRetroactively) {
        throw httpError(409, `${row.sku} wasn't added later: its stock is handled when it is received.`, "not_added_later");
      }
      if (row.resolutionStatus !== "inbounded") {
        throw httpError(409, `${row.sku} hasn't been received yet. Receive it first.`, "not_received");
      }
      if (!(Number(row.inboundedQty) > 0)) throw httpError(409, `Nothing of ${row.sku} was received.`, "nothing_received");
      if (row.stockAddedAt) throw httpError(409, `The stock for ${row.sku} was already added.`, "stock_already_added");
      // A line whose receipt added stock (recorded since the receiving opening; before it, a line on an invoice that
      // wasn't record-only) is refused rather than counted twice.
      if (stockInOnReceipt(row, invoice)) {
        throw httpError(409, `The stock for ${row.sku} was added when it was received.`, "stock_added_on_receipt");
      }
    });

    // 3. The products, locked in SKU order.
    const skus = [...new Set(rows.map((row) => row.sku))].sort();
    const products = await select(transaction, "SELECT sku, quantity FROM Products WHERE sku IN (:skus) AND isActive = true ORDER BY sku FOR UPDATE", {
      skus,
    });
    const stock = new Map(products.map((p) => [String(p.sku).toLowerCase(), { sku: p.sku, quantity: Number.parseInt(p.quantity, 10) || 0 }]));

    // 4. Stock, row and log, row by row.
    const at = ts();
    const results = [];
    for (const row of rows) {
      const product = stock.get(String(row.sku).toLowerCase());
      if (!product) throw httpError(400, `Product not found for SKU ${row.sku}`, "product_not_found");
      const qty = Number(row.inboundedQty);
      const before = product.quantity;
      product.quantity = before + qty;
      // eslint-disable-next-line no-await-in-loop
      await update(transaction, "UPDATE Products SET quantity = :quantity WHERE sku = :sku", { quantity: product.quantity, sku: product.sku });
      // eslint-disable-next-line no-await-in-loop
      await update(
        transaction,
        "UPDATE invoiceTrackerInboundRows SET stockAddedQty = :qty, stockAddedAt = :at, stockAddedBy = :userId, updatedAt = :at WHERE id = :id",
        { qty, at, userId, id: row.id }
      );
      // eslint-disable-next-line no-await-in-loop
      await insertLog(transaction, {
        type: "invoice_tracker_inbound",
        action: "stock_added",
        entityType: "inbound",
        entityId: row.inboundCompositeSku,
        changes: { quantity: { from: before, to: product.quantity } },
        previousState: { sku: product.sku, quantity: before },
        newState: { sku: product.sku, quantity: product.quantity, added: qty },
        userId: actor?.id ? String(actor.id) : null,
        metaData: { source: "purchasing_items_added_later", invoiceId: invoice.id, invoiceInboundRowId: row.id },
      });
      results.push({ rowId: row.id, sku: product.sku, addedQty: qty, stockBefore: before, stockAfter: product.quantity });
    }

    await audit(transaction, {
      userId,
      action: "receiving.later_items_stock_added",
      entityType: "invoice",
      entityId: invoice.id,
      vendorId: invoice.vendorId || null,
      invoiceId: invoice.id,
      after: { rows: results },
      requestId: requestId || null,
    });
    return { invoiceId: invoice.id, rows: results };
  };

  /**
   * Adds the stock of received items added later (decision R2-5), in one transaction, once per row. Needs a
   * `requestId`: a repeat returns the first result (`replayed: true`) instead of adding the stock twice.
   */
  const addStockForLaterItems = async ({ invoiceId, rowIds, actor, requestId } = {}) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id", "invalid_invoice_id");
    const ids = Array.isArray(rowIds) ? [...new Set(rowIds.map(Number).filter((value) => Number.isInteger(value) && value > 0))] : [];
    if (!ids.length) throw httpError(400, "Choose at least one item to add to stock", "no_rows");
    if (ids.length > 500) throw httpError(400, "At most 500 items at a time", "too_many_rows");
    return runCommand(
      sequelize,
      { requestId, command: LATER_STOCK_COMMAND, payload: { invoiceId: id, rowIds: [...ids].sort((a, b) => a - b) }, userId: actor?.id || null },
      (transaction) => addLaterStock(transaction, { invoiceId: id, rowIds: ids, actor, requestId })
    );
  };

  return {
    isOpen,
    submitInboundRows,
    startReceiving,
    countLine,
    verifyAllLines,
    reopen,
    addItemsLater,
    receiveManualInbound,
    laterItems,
    addStockForLaterItems,
  };
};

module.exports = {
  createReceivingService,
  createPurchasingTablesProbe,
  INVOICE_SUBMIT_COMMAND,
  LATER_STOCK_COMMAND,
  ITEMS_LATER_COMMAND,
  OPEN_WRITE_TYPE,
  MISMATCH_REASONS,
};
