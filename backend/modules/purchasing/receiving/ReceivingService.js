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

const { QueryTypes } = require("sequelize");
const { withTransaction, runCommand, recordEvent, httpError } = require("../shared/db");
const { createCostService, toSqlDateTime } = require("../../../core/cost");

const INVOICE_SUBMIT_COMMAND = "receiving.invoice_inbound_submit";
const LATER_STOCK_COMMAND = "receiving.later_items_add_stock";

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

  const receiveInvoiceRows = async (transaction, { invoiceId, rowIds, actor, requestId }) => {
    const userId = actor?.id || null;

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
      `SELECT id, sku, unitPrice, actualQty, resolutionStatus FROM invoiceTrackerInboundRows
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
      const result = { rowId: row.id, sku: row.sku, inboundedQty: actualQty, compositeSku: null, priceId: null, averagePrice: null };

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

        // 6. Stock, unless the invoice is record-only.
        if (!invoice.skipQuantityOnInbound) {
          // eslint-disable-next-line no-await-in-loop
          await update(transaction, "UPDATE Products SET quantity = :quantity WHERE sku = :sku", {
            quantity: Number(product.quantity || 0) + actualQty,
            sku: product.sku,
          });
        }
      }

      // 7. Row status.
      // eslint-disable-next-line no-await-in-loop
      await update(
        transaction,
        `UPDATE invoiceTrackerInboundRows
            SET batchId = :batchId, resolutionStatus = 'inbounded', inboundedQty = :inboundedQty,
                inboundCompositeSku = :inboundCompositeSku, inboundedBy = :inboundedBy, inboundedAt = :at, updatedAt = :at
          WHERE id = :rowId`,
        { batchId, inboundedQty: actualQty, inboundCompositeSku: result.compositeSku, inboundedBy: userId, at: ts(), rowId: row.id }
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
  const submitInboundRows = async ({ invoiceId, rowIds, actor, requestId } = {}) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id", "invalid_invoice_id");
    const ids = Array.isArray(rowIds) ? rowIds.map(Number).filter((value) => Number.isInteger(value) && value > 0) : [];
    if (!ids.length) throw httpError(400, "Select at least one resolved row to inbound", "no_rows");

    const work = (transaction) => receiveInvoiceRows(transaction, { invoiceId: id, rowIds: ids, actor, requestId });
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

  const laterState = (row) => {
    if (row.resolutionStatus !== "inbounded") return "waiting";
    if (!(Number(row.inboundedQty) > 0)) return "nothing_received";
    if (row.stockAddedAt) return "stock_added";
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
              r.createdAt, r.stockAddedQty, r.stockAddedAt, COALESCE(u.name, u.username) AS stockAddedByName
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
          state: laterState(r),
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
      `SELECT id, sku, addedRetroactively, resolutionStatus, inboundedQty, inboundCompositeSku, stockAddedAt
         FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId AND id IN (:rowIds) ORDER BY id FOR UPDATE`,
      { invoiceId, rowIds }
    );
    if (rows.length !== rowIds.length) throw httpError(404, "One or more selected rows could not be found", "rows_not_found");
    rows.forEach((row) => {
      if (!row.addedRetroactively) {
        throw httpError(409, `${row.sku} wasn't added later: its stock is handled when it is received.`, "not_added_later");
      }
      if (row.resolutionStatus !== "inbounded") {
        throw httpError(409, `${row.sku} hasn't been received yet. Receive it in the Invoice Tracker first.`, "not_received");
      }
      if (!(Number(row.inboundedQty) > 0)) throw httpError(409, `Nothing of ${row.sku} was received.`, "nothing_received");
      if (row.stockAddedAt) throw httpError(409, `The stock for ${row.sku} was already added.`, "stock_already_added");
    });
    // Items added later are always received record-only (the retroactive button sets it). If this invoice ever
    // received with stock, its rows' stock is already in: refuse rather than count it twice.
    if (!invoice.skipQuantityOnInbound) {
      throw httpError(409, "This invoice adds stock when items are received, so their stock is already in.", "stock_added_on_receipt");
    }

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

  return { submitInboundRows, receiveManualInbound, laterItems, addStockForLaterItems };
};

module.exports = { createReceivingService, createPurchasingTablesProbe, INVOICE_SUBMIT_COMMAND, LATER_STOCK_COMMAND };
