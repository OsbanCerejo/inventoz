"use strict";

// Release 5.3, Corrections (decisions SC-1 to SC-6, docs/purchasing/build/RELEASE-5.3.md): fix an invoice line entered
// under the wrong SKU once the invoice's lines are locked (R4-4: as soon as any line is received). Admins only (SC-2).
//
// One correction moves one receiving line to the right SKU, in one transaction, or changes nothing:
// - the invoice's lines behind it (invoiceTrackerInvoiceItems), matched the way receiving groups them: same SKU, same
//   price, and the same "added later" flag;
// - the receiving line itself (invoiceTrackerInboundRows); its count, receipt and who received it stay;
// - once received: the stock-in record (Inbounds) and the vendor price history row (ProductVendorPrices), both on the
//   line's INVTRACK-<invoice>-<line> key, then both products' average cost;
// - the stock the line put in (at receipt, and "add stock" for items added later): off the wrong product, onto the
//   right one. The wrong product may go below zero only when the admin confirms it (SC-4);
// - an activity log row and a Purchasing event: who, when, before, after and why. Older rows stay as they were.
// Not changed: the invoice's total, bill total, payments, credits, receipts and invoice number. A wrong correction is
// undone by correcting the same line again (SC-6). Invoices entered before the old-data cut-off are included, even
// while old data is hidden (SC-5). Lines of an invoice with nothing received are changed with Edit invoice instead.
//
// Lock order, as receiving: invoice → its lines → products (SKU ascending).

const { QueryTypes } = require("sequelize");
const { withTransaction, runCommand, recordEvent, httpError } = require("../shared/db");
const { createCostService, toSqlDateTime } = require("../../../core/cost");
const { buildInvoiceItemDisplayName, MAX_ITEM_NAME_LENGTH } = require("../invoices/rules");

const COMMAND = "correction.sku_corrected";
const EVENT = "correction.sku_corrected";
const OPEN_WRITE_TYPE = "receiving.stock_inbound";
const REASON_MIN = 5;
const REASON_MAX = 500;
const SKU_MAX = 100;
const SEARCH_LIMIT = 25;
const RECENT_LIMIT = 50;

const json = (value) => (value === null || value === undefined ? null : JSON.stringify(value));
const keyOf = (sku) => String(sku ?? "").trim().toLowerCase();
const priceKey = (price) => Number(price || 0).toFixed(2);
const flagOf = (value) => Number(value || 0) === 1 || value === true;
const cents = (price) => (price === null || price === undefined || price === "" ? null : Math.round(Number(price) * 100));
const iso = (value) => (value ? new Date(value).toISOString() : null);
const parseJson = (value) => (typeof value === "string" ? JSON.parse(value) : value ?? null);
const productNameOf = (p) => (p ? [p.brand, p.itemName].map((v) => String(v ?? "").trim()).filter(Boolean).join(" ") || null : null);
const likeOf = (text) => `%${String(text).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Thrown inside a preview's transaction so that everything it did is rolled back; carries the preview. */
class PreviewDone extends Error {
  constructor(result) {
    super("preview");
    this.result = result;
  }
}

const statusOf = (row) => {
  if (row.resolutionStatus === "inbounded") return "received";
  if (row.resolutionStatus === "resolved") return "counted";
  return "not_counted";
};

/**
 * What a line put into stock. Lines received since the receiving opening record whether their receipt added stock
 * (stockOnReceipt); before it, the invoice's record-only choice decided (ReceivingService.stockInOnReceipt). One case
 * can't be told: an original line received before the opening on an invoice that is record-only now and was reopened,
 * because reopening made the whole invoice record-only after its lines went in with stock (since Aug 13 2026).
 * Stock added afterwards for an item added later (stockAddedQty) is counted too.
 */
const stockOf = (row, invoice) => {
  if (row.resolutionStatus !== "inbounded" || !(Number(row.inboundedQty) > 0)) return { known: true, qty: 0 };
  const received = Number(row.inboundedQty);
  const added = Number(row.stockAddedQty || 0);
  if (row.stockOnReceipt !== null && row.stockOnReceipt !== undefined) {
    return { known: true, qty: (flagOf(row.stockOnReceipt) ? received : 0) + added };
  }
  const recordOnly = flagOf(invoice.skipQuantityOnInbound);
  if (recordOnly && invoice.reopenedAt && !flagOf(row.addedRetroactively)) return { known: false, qty: null };
  return { known: true, qty: (recordOnly ? 0 : received) + added };
};

/**
 * Whether one line of a locked invoice can be corrected, and the invoice lines behind it. `rows` and `items` are all of
 * the invoice's receiving lines and invoice lines.
 */
const analyse = (invoice, row, rows, items) => {
  const sameKind = (a, b) =>
    keyOf(a.sku) === keyOf(b.sku) && priceKey(a.unitPrice) === priceKey(b.unitPrice) && flagOf(a.addedRetroactively) === flagOf(b.addedRetroactively);
  const stock = stockOf(row, invoice);
  const base = { stock, itemIds: [] };
  if (invoice.inboundStatus === "pending") {
    return { ...base, ok: false, code: "use_edit_invoice", why: "Nothing on this invoice is received yet, so its lines can still be changed with Edit invoice." };
  }
  if (rows.some((r) => Number(r.id) !== Number(row.id) && sameKind(r, row))) {
    return {
      ...base,
      ok: false,
      code: "line_ambiguous",
      why: "Another line of this invoice has the same SKU, price and kind, so this one can't be told apart from it. It needs a fix in the database.",
    };
  }
  const mine = items.filter((i) => sameKind(i, row));
  const quantity = mine.reduce((sum, i) => sum + Number(i.quantity || 0), 0);
  if (!mine.length || quantity !== Number(row.expectedQty || 0)) {
    return {
      ...base,
      ok: false,
      code: "lines_disagree",
      why: "The invoice's lines and its receiving line don't agree for this SKU, so it can't be corrected here. It needs a fix in the database.",
    };
  }
  if (!stock.known) {
    return {
      ...base,
      ok: false,
      code: "stock_unknown",
      why: "This line was received in the Invoice Tracker before Purchasing recorded whether its stock went in, and its invoice was reopened later, so the stock to move can't be told. It needs a fix in the database.",
    };
  }
  return { stock, itemIds: mine.map((i) => i.id), ok: true, code: null, why: null };
};

const createCorrectionService = ({ sequelize, cost = createCostService({ sequelize }), now = () => new Date() }) => {
  if (!sequelize) throw new Error("createCorrectionService needs sequelize");
  const select = (transaction, sql, replacements) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
  const update = (transaction, sql, replacements) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.UPDATE });
  const ts = (date = now()) => toSqlDateTime(sequelize, date);

  /** Corrections move receipts, so they wait for receiving to be open in Purchasing. */
  const assertOpen = async (transaction) => {
    let rows;
    try {
      rows = await select(transaction, "SELECT owner FROM purchasingAuthority WHERE writeType = :w", { w: OPEN_WRITE_TYPE });
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") rows = [];
      else throw error;
    }
    if (!rows.length || rows[0].owner !== "service") {
      throw httpError(409, "Invoices are still received in the Invoice Tracker. Corrections work once receiving is opened in Purchasing.", "receiving_not_open");
    }
  };

  const loadInvoice = async (transaction, invoiceId, { lock = false } = {}) => {
    const [invoice] = await select(
      transaction,
      `SELECT id, vendorId, vendorName, invoiceNumber, DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate,
              DATE_FORMAT(receivedDate, '%Y-%m-%d') AS receivedDate, inboundStatus, skipQuantityOnInbound, reopenedAt, isArchived
         FROM invoiceTrackerInvoices WHERE id = :invoiceId${lock ? " FOR UPDATE" : ""}`,
      { invoiceId }
    );
    if (!invoice) throw httpError(404, "Invoice not found.", "invoice_not_found");
    if (flagOf(invoice.isArchived)) throw httpError(409, "This invoice is archived. Restore it first.", "invoice_archived");
    return invoice;
  };

  const loadRows = (transaction, invoiceId, { lock = false } = {}) =>
    select(
      transaction,
      `SELECT id, sku, itemName, unitPrice, expectedQty, actualQty, resolutionStatus, mismatchReason, inboundedQty, inboundCompositeSku,
              addedRetroactively, stockOnReceipt, stockAddedQty, stockAddedAt
         FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId ORDER BY id${lock ? " FOR UPDATE" : ""}`,
      { invoiceId }
    );

  const loadItems = (transaction, invoiceId, { lock = false } = {}) =>
    select(
      transaction,
      `SELECT id, sku, unitPrice, quantity, addedRetroactively FROM invoiceTrackerInvoiceItems WHERE invoiceId = :invoiceId ORDER BY id${
        lock ? " FOR UPDATE" : ""
      }`,
      { invoiceId }
    );

  const productsOf = async (transaction, skus) => {
    const list = [...new Set(skus.filter(Boolean))];
    if (!list.length) return new Map();
    const rows = await select(transaction, "SELECT sku, brand, itemName, quantity, isActive FROM Products WHERE sku IN (:skus)", { skus: list });
    return new Map(rows.map((p) => [keyOf(p.sku), p]));
  };

  // ------------------------------------------------------------------------------------------------ reads

  /** Invoices whose number contains `q` (and of one vendor, if given). Archived invoices are left out; old ones are not. */
  const findInvoices = async ({ q, vendorId } = {}) => {
    const text = String(q ?? "").trim();
    const vendor = vendorId === undefined || vendorId === null || vendorId === "" ? null : Number(vendorId);
    if (vendor !== null && (!Number.isInteger(vendor) || vendor <= 0)) throw httpError(400, "Invalid vendor.", "bad_vendor");
    if (!text && vendor === null) return { invoices: [], limited: false };
    if (text.length > 100) throw httpError(400, "Search for at most 100 characters.", "bad_query");
    const where = ["i.isArchived = false"];
    const replacements = { limit: SEARCH_LIMIT };
    if (text) {
      where.push("i.invoiceNumber LIKE :q");
      replacements.q = likeOf(text);
    }
    if (vendor !== null) {
      where.push("i.vendorId = :vendorId");
      replacements.vendorId = vendor;
    }
    const rows = await select(
      null,
      `SELECT i.id, i.invoiceNumber, i.vendorId, i.vendorName, DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate,
              DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate, i.inboundStatus,
              (SELECT COUNT(*) FROM invoiceTrackerInboundRows r WHERE r.invoiceId = i.id) AS lineCount,
              (SELECT COUNT(*) FROM invoiceTrackerInboundRows r WHERE r.invoiceId = i.id AND r.resolutionStatus = 'inbounded') AS receivedCount
         FROM invoiceTrackerInvoices i
        WHERE ${where.join(" AND ")}
        ORDER BY i.id DESC
        LIMIT :limit`,
      replacements
    );
    return {
      invoices: rows.map((r) => ({
        invoiceId: Number(r.id),
        invoiceNumber: r.invoiceNumber,
        vendorId: r.vendorId === null ? null : Number(r.vendorId),
        vendorName: r.vendorName,
        orderDate: r.orderDate,
        receivedDate: r.receivedDate,
        inboundStatus: r.inboundStatus,
        lineCount: Number(r.lineCount),
        receivedCount: Number(r.receivedCount),
      })),
      limited: rows.length === SEARCH_LIMIT,
    };
  };

  /** One invoice's receiving lines, each with what it put into stock and whether it can be corrected here. */
  const invoiceLines = async (invoiceId) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice.", "bad_invoice");
    const invoice = await loadInvoice(null, id);
    const [rows, items] = await Promise.all([loadRows(null, invoice.id), loadItems(null, invoice.id)]);
    const products = await productsOf(null, rows.map((r) => r.sku));
    const lines = rows.map((row) => {
      const a = analyse(invoice, row, rows, items);
      const product = products.get(keyOf(row.sku));
      return {
        rowId: Number(row.id),
        sku: row.sku,
        itemName: row.itemName || null,
        productName: productNameOf(product),
        unitPriceCents: cents(row.unitPrice),
        expectedQty: Number(row.expectedQty || 0),
        countedQty: row.actualQty === null || row.actualQty === undefined ? null : Number(row.actualQty),
        receivedQty: row.resolutionStatus === "inbounded" ? Number(row.inboundedQty || 0) : null,
        status: statusOf(row),
        addedLater: flagOf(row.addedRetroactively),
        stockQty: a.stock.known ? a.stock.qty : null,
        correctable: a.ok,
        whyNot: a.ok ? null : a.why,
        whyNotCode: a.ok ? null : a.code,
      };
    });
    return {
      invoice: {
        invoiceId: Number(invoice.id),
        invoiceNumber: invoice.invoiceNumber,
        vendorId: invoice.vendorId === null ? null : Number(invoice.vendorId),
        vendorName: invoice.vendorName,
        orderDate: invoice.orderDate,
        receivedDate: invoice.receivedDate,
        inboundStatus: invoice.inboundStatus,
        recordOnly: flagOf(invoice.skipQuantityOnInbound),
        locked: invoice.inboundStatus !== "pending",
      },
      note: invoice.inboundStatus === "pending" ? "Nothing on this invoice is received yet, so its lines can still be changed with Edit invoice on the invoice's page." : null,
      lines,
    };
  };

  /** The latest corrections, newest first, from Purchasing's audit trail. */
  const recent = async ({ invoiceId = null, limit = RECENT_LIMIT } = {}) => {
    const n = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || RECENT_LIMIT));
    const invoice = invoiceId === null || invoiceId === undefined || invoiceId === "" ? null : Number(invoiceId);
    if (invoice !== null && (!Number.isInteger(invoice) || invoice <= 0)) throw httpError(400, "Invalid invoice.", "bad_invoice");
    const rows = await select(
      null,
      `SELECT e.id, e.occurredAt, e.userId, COALESCE(u.name, u.username) AS userName, e.invoiceId, i.invoiceNumber, i.vendorName,
              e.beforeJson, e.afterJson, e.reason
         FROM purchasingEvents e
         LEFT JOIN Users u ON u.id = e.userId
         LEFT JOIN invoiceTrackerInvoices i ON i.id = e.invoiceId
        WHERE e.action = :action${invoice !== null ? " AND e.invoiceId = :invoiceId" : ""}
        ORDER BY e.id DESC
        LIMIT :n`,
      { action: EVENT, invoiceId: invoice, n }
    );
    return {
      corrections: rows.map((r) => {
        const before = parseJson(r.beforeJson) || {};
        const after = parseJson(r.afterJson) || {};
        return {
          id: Number(r.id),
          at: iso(r.occurredAt),
          userName: r.userName || null,
          invoiceId: r.invoiceId === null ? null : Number(r.invoiceId),
          invoiceNumber: r.invoiceNumber || null,
          vendorName: r.vendorName || null,
          rowId: after.rowId ?? null,
          fromSku: before.sku ?? null,
          toSku: after.sku ?? null,
          receivedQty: after.receivedQty ?? null,
          stockMoved: after.stockMoved ?? 0,
          reason: r.reason || null,
        };
      }),
    };
  };

  // ------------------------------------------------------------------------------------------------ the correction

  const checkInput = ({ invoiceId, rowId, sku, fromSku } = {}) => {
    const id = Number(invoiceId);
    const row = Number(rowId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice.", "bad_invoice");
    if (!Number.isInteger(row) || row <= 0) throw httpError(400, "Invalid line.", "bad_line");
    const to = String(sku ?? "").trim();
    if (!to) throw Object.assign(httpError(400, "Type the right SKU.", "sku_required"), { field: "sku" });
    if (to.length > SKU_MAX) throw Object.assign(httpError(400, "That SKU is too long.", "bad_sku"), { field: "sku" });
    const from = fromSku === undefined || fromSku === null || String(fromSku).trim() === "" ? null : String(fromSku).trim();
    return { id, row, to, from };
  };

  /**
   * The correction itself, in `transaction`. With `preview` it returns what would change without writing the log or
   * the event (the caller rolls everything back), and a negative stock is only reported; without it the wrong product
   * may go below zero only with `allowNegative`.
   */
  const apply = async (transaction, { id, row: rowId, to, from }, { preview, allowNegative = false, reason = null, actor = null, requestId = null }) => {
    await assertOpen(transaction);
    const invoice = await loadInvoice(transaction, id, { lock: true });
    const rows = await loadRows(transaction, invoice.id, { lock: true });
    const row = rows.find((r) => Number(r.id) === rowId);
    if (!row) throw httpError(404, "That line isn't on this invoice any more. Reload the page.", "line_not_found");
    if (from !== null && keyOf(from) !== keyOf(row.sku)) {
      throw httpError(409, `This line was changed since you opened it: it is now ${row.sku}. Reload the page.`, "line_changed");
    }
    const items = await loadItems(transaction, invoice.id, { lock: true });
    const a = analyse(invoice, row, rows, items);
    if (!a.ok) throw httpError(409, a.why, a.code);
    if (keyOf(to) === keyOf(row.sku)) throw Object.assign(httpError(400, `This line is already ${row.sku}.`, "same_sku"), { field: "sku" });

    // The right product: an existing, active product (its SKU spelled as the product spells it).
    const [right] = await select(transaction, "SELECT sku, brand, itemName, sizeOz, isActive FROM Products WHERE sku = :sku", { sku: to });
    if (!right) throw Object.assign(httpError(404, `No product has the SKU ${to}. Create the product first.`, "product_not_found"), { field: "sku" });
    if (!flagOf(right.isActive)) throw Object.assign(httpError(409, `${right.sku} is a deactivated product.`, "product_inactive"), { field: "sku" });

    // Both products, locked in SKU order.
    const locked = await select(transaction, "SELECT sku, quantity, averagePrice FROM Products WHERE sku IN (:skus) ORDER BY sku FOR UPDATE", {
      skus: [row.sku, right.sku],
    });
    const byKey = new Map(locked.map((p) => [keyOf(p.sku), p]));
    const wrong = byKey.get(keyOf(row.sku)) || null;
    const moved = a.stock.qty;
    if (moved > 0 && !wrong) {
      throw httpError(409, `The product ${row.sku} no longer exists, so its stock can't be moved. It needs a fix in the database.`, "product_missing");
    }

    const key = row.resolutionStatus === "inbounded" ? row.inboundCompositeSku || null : null;
    const prices = key ? await select(transaction, "SELECT id FROM ProductVendorPrices WHERE inboundCompositeSku = :key ORDER BY id FOR UPDATE", { key }) : [];
    const qtyOf = (p) => Number.parseInt(p?.quantity, 10) || 0;
    const wrongBefore = wrong ? qtyOf(wrong) : null;
    const rightBefore = qtyOf(byKey.get(keyOf(right.sku)));
    const wrongAfter = wrong ? wrongBefore - moved : null;
    const rightAfter = rightBefore + moved;
    const negative = moved > 0 && wrongAfter < 0 ? { sku: wrong.sku, before: wrongBefore, after: wrongAfter } : null;
    if (negative && !preview && !allowNegative) {
      throw httpError(
        409,
        `${wrong.sku} would show ${wrongAfter}: ${-wrongAfter} more were sold than you have. Confirm to go ahead, then count ${wrong.sku}.`,
        "negative_stock",
        { negative }
      );
    }
    // Average cost as the products store it (what their pages show), before and after.
    const storedAverage = (p) => (p && p.averagePrice !== null && p.averagePrice !== undefined ? Number(p.averagePrice) : null);
    const averagesBefore = { wrong: storedAverage(wrong), right: storedAverage(byKey.get(keyOf(right.sku))) };

    // The writes.
    const at = ts();
    // The line's name is always built from its product (as the Invoice Tracker builds it), so it follows the SKU.
    const toName = buildInvoiceItemDisplayName(right).slice(0, MAX_ITEM_NAME_LENGTH) || right.sku;
    await update(transaction, "UPDATE invoiceTrackerInvoiceItems SET sku = :to, itemName = :name, updatedAt = :at WHERE id IN (:ids)", { to: right.sku, name: toName, at, ids: a.itemIds });
    await update(transaction, "UPDATE invoiceTrackerInboundRows SET sku = :to, itemName = :name, updatedAt = :at WHERE id = :id", { to: right.sku, name: toName, at, id: row.id });
    let stockIn = 0;
    if (key) {
      const [, affected] = await sequelize.query("UPDATE Inbounds SET sku = :to WHERE compositeSku = :key", {
        replacements: { to: right.sku, key },
        transaction,
        type: QueryTypes.UPDATE,
      });
      stockIn = Number(affected || 0);
    }
    if (prices.length) {
      await update(transaction, "UPDATE ProductVendorPrices SET sku = :to, updatedAt = :at WHERE id IN (:ids)", { to: right.sku, at, ids: prices.map((p) => p.id) });
    }
    if (moved > 0) {
      await update(transaction, "UPDATE Products SET quantity = :q WHERE sku = :sku", { q: wrongAfter, sku: wrong.sku });
      await update(transaction, "UPDATE Products SET quantity = :q WHERE sku = :sku", { q: rightAfter, sku: right.sku });
    }
    let averagesAfter = averagesBefore;
    if (prices.length) {
      // Recomputed from the price history, as every price change does (an inactive product keeps its stored average).
      if (wrong) await cost.recomputeAverage(transaction, wrong.sku);
      await cost.recomputeAverage(transaction, right.sku);
      const stored = new Map(
        (await select(transaction, "SELECT sku, averagePrice FROM Products WHERE sku IN (:skus)", { skus: [row.sku, right.sku] })).map((p) => [keyOf(p.sku), p])
      );
      averagesAfter = { wrong: wrong ? storedAverage(stored.get(keyOf(wrong.sku))) : null, right: storedAverage(stored.get(keyOf(right.sku))) };
    }
    // The invoice changed: its save stamp moves, so a form still open on it is told to reload instead of saving old lines.
    await update(transaction, "UPDATE invoiceTrackerInvoices SET lastUpdatedBy = :userId, updatedAt = :at WHERE id = :id", {
      userId: actor?.id || null,
      at,
      id: invoice.id,
    });

    const result = {
      invoiceId: Number(invoice.id),
      invoiceNumber: invoice.invoiceNumber,
      rowId: Number(row.id),
      fromSku: row.sku,
      toSku: right.sku,
      toProductName: productNameOf(right),
      status: statusOf(row),
      receivedQty: row.resolutionStatus === "inbounded" ? Number(row.inboundedQty || 0) : null,
      stockMoved: moved,
      products: [
        { role: "wrong", sku: row.sku, stockBefore: wrongBefore, stockAfter: moved > 0 ? wrongAfter : wrongBefore, averageBefore: averagesBefore.wrong, averageAfter: averagesAfter.wrong },
        { role: "right", sku: right.sku, stockBefore: rightBefore, stockAfter: rightAfter, averageBefore: averagesBefore.right, averageAfter: averagesAfter.right },
      ],
      records: { invoiceLines: a.itemIds.length, receivingLines: 1, stockIn, priceHistory: prices.length },
      negative,
    };
    if (preview) return result;

    await sequelize.query(
      `INSERT INTO Logs (timestamp, type, action, entityType, entityId, changes, previousState, newState, userId, metaData, createdAt, updatedAt)
       VALUES (:at, 'purchasing_correction', 'sku_corrected', :entityType, :entityId, :changes, :previousState, :newState, :userId, :metaData, :at, :at)`,
      {
        replacements: {
          at,
          entityType: key ? "inbound" : "invoice_inbound_row",
          entityId: key || String(row.id),
          changes: json({ sku: { from: row.sku, to: right.sku }, itemName: { from: row.itemName || null, to: toName } }),
          previousState: json({ sku: row.sku, stock: moved > 0 ? { [wrong.sku]: wrongBefore, [right.sku]: rightBefore } : null }),
          newState: json({ sku: right.sku, stock: moved > 0 ? { [wrong.sku]: wrongAfter, [right.sku]: rightAfter } : null }),
          userId: actor?.id ? String(actor.id) : null,
          metaData: json({ source: "purchasing_corrections", invoiceId: Number(invoice.id), invoiceInboundRowId: Number(row.id), reason }),
        },
        transaction,
        type: QueryTypes.INSERT,
      }
    );
    await recordEvent(sequelize, transaction, {
      userId: actor?.id || null,
      action: EVENT,
      entityType: "invoice_inbound_row",
      entityId: row.id,
      vendorId: invoice.vendorId || null,
      invoiceId: invoice.id,
      before: { rowId: Number(row.id), sku: row.sku, stock: { wrong: wrongBefore, right: rightBefore }, averages: averagesBefore },
      after: {
        rowId: Number(row.id),
        sku: right.sku,
        status: result.status,
        receivedQty: result.receivedQty,
        stockMoved: moved,
        stock: { wrong: result.products[0].stockAfter, right: rightAfter },
        averages: averagesAfter,
        records: result.records,
        negativeConfirmed: Boolean(negative),
      },
      reason,
      requestId,
    });
    return result;
  };

  /** What correcting a line to `sku` would change. Nothing is kept. */
  const preview = async (body = {}) => {
    const input = checkInput(body);
    try {
      await withTransaction(sequelize, async (transaction) => {
        throw new PreviewDone(await apply(transaction, input, { preview: true }));
      });
    } catch (error) {
      if (error instanceof PreviewDone) return error.result;
      throw error;
    }
    throw new Error("A preview always rolls back.");
  };

  /** Corrects a line. Needs a reason and a request id; a repeat returns the first result instead of running again. */
  const correct = async (body = {}, actor = null, requestId = null) => {
    const input = checkInput(body);
    const reason = String(body.reason ?? "").trim();
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw Object.assign(httpError(400, `Say why this line is corrected (${REASON_MIN} to ${REASON_MAX} characters).`, "reason_required"), { field: "reason" });
    }
    const allowNegative = body.allowNegative === true;
    return runCommand(
      sequelize,
      {
        requestId,
        command: COMMAND,
        payload: { invoiceId: input.id, rowId: input.row, sku: input.to, fromSku: input.from, reason, allowNegative },
        userId: actor?.id || null,
      },
      (transaction) => apply(transaction, input, { preview: false, allowNegative, reason, actor, requestId })
    );
  };

  return { findInvoices, invoiceLines, recent, preview, correct };
};

module.exports = { createCorrectionService, stockOf, analyse, REASON_MIN, REASON_MAX };
