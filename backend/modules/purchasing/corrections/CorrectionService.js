"use strict";

// Corrections (Release 5.3, decisions SC-1 to SC-6, docs/purchasing/build/RELEASE-5.3.md; quantity and price since
// Dec 19, docs/purchasing/build/CORRECTIONS-QTY-PRICE.md): fix an invoice line entered with the wrong SKU, quantity or
// price once the invoice's lines are locked (R4-4: as soon as any line is received). Admins only (SC-2).
//
// One correction changes one receiving line (any of: SKU, quantity on the invoice, quantity received, unit price) and
// everything recorded from it, in one transaction, or changes nothing:
// - the invoice's lines behind it (invoiceTrackerInvoiceItems), matched the way receiving groups them: same SKU, same
//   price, and the same "added later" flag;
// - the receiving line itself (invoiceTrackerInboundRows); who received it and when stay. A line counted but not
//   received yet is counted again when its invoiced quantity changes, as after Edit invoice;
// - once received: the stock-in record (Inbounds) and the vendor price history row (ProductVendorPrices), both on the
//   line's INVTRACK-<invoice>-<line> key, then the average cost. Received 0: the stock-in record shows 0 and the price
//   history row is switched off, so correcting it again brings both back;
// - stock, only by the difference: off the wrong product and onto the right one, or up or down on the same product. The
//   admin may leave the stock alone (it was already fixed by hand: the preview lists hand changes since the receipt).
//   A product may go below zero only when the admin confirms it (SC-4);
// - the invoice's money (invoiceMoney.js): payments and credits never move. What is owed follows the new total, unless
//   the invoice has a typed bill total or is already paid in full;
// - an activity log row and a Purchasing event: who, when, before, after and why. Older rows stay as they were.
// Refused: a correction that would leave two lines of one invoice with the same SKU, price and kind (they couldn't be
// told apart any more). A whole line can't be removed here. A wrong correction is undone by correcting the same line
// again (SC-6). Invoices entered before the old-data cut-off are included, even while old data is hidden (SC-5). Lines
// of an invoice with nothing received are changed with Edit invoice instead.
//
// Lock order: the vendor (the ledger's, ADR 003) → invoice → its lines → products (SKU ascending).

const { QueryTypes } = require("sequelize");
const { withTransaction, runCommand, recordEvent, httpError } = require("../shared/db");
const { createCostService, toSqlDateTime } = require("../../../core/cost");
const { buildInvoiceItemDisplayName, toPositiveInteger, MAX_ITEM_NAME_LENGTH, MAX_QUANTITY, MAX_MONEY_AMOUNT } = require("../invoices/rules");
const { MISMATCH_REASONS } = require("../receiving/ReceivingService");
const { toDecimal } = require("../shared/money");
const { createInvoiceMoney } = require("./invoiceMoney");

const COMMAND = "correction.line_corrected";
// A correction of the SKU alone keeps Release 5.3's name in the history; anything else is a corrected line.
const EVENT_SKU = "correction.sku_corrected";
const EVENT_LINE = "correction.line_corrected";
const FIELDS = ["sku", "invoiceQty", "receivedQty", "unitPriceCents"];
const OPEN_WRITE_TYPE = "receiving.stock_inbound";
const REASON_MIN = 5;
const REASON_MAX = 500;
const SKU_MAX = 100;
const SEARCH_LIMIT = 25;
const RECENT_LIMIT = 50;
const HAND_CHANGES_SHOWN = 5;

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
 * Whether units received on this line count in stock: what stockOf says for a line that received something. A line that
 * received nothing follows its invoice, as its receipt would have.
 */
const countsInStock = (row, invoice) => {
  if (row.stockAddedAt) return true;
  const neverReceived = !row.inboundCompositeSku;
  if (!neverReceived && row.stockOnReceipt !== null && row.stockOnReceipt !== undefined) return flagOf(row.stockOnReceipt);
  if (neverReceived && flagOf(row.addedRetroactively)) return false;
  return !flagOf(invoice.skipQuantityOnInbound);
};

/** A line's four corrigible values. Quantity received is null until the line is received. */
const lineOf = (row) => ({
  sku: row.sku,
  invoiceQty: Number(row.expectedQty || 0),
  receivedQty: row.resolutionStatus === "inbounded" ? Number(row.inboundedQty || 0) : null,
  unitPriceCents: cents(row.unitPrice) ?? 0,
});

/**
 * The quantity of each invoice line behind a receiving line, so that they add up to `total`: what is added goes on the
 * last one, what is taken off comes from the last ones first. Null when that would leave a line without any.
 */
const spreadQuantity = (items, total) => {
  const list = items.map((i) => ({ id: i.id, quantity: Number(i.quantity || 0) }));
  let left = total - list.reduce((sum, i) => sum + i.quantity, 0);
  if (left > 0) list[list.length - 1].quantity += left;
  for (let n = list.length - 1; n >= 0 && left < 0; n -= 1) {
    const take = Math.min(list[n].quantity - 1, -left);
    list[n].quantity -= take;
    left += take;
  }
  return left < 0 ? null : list;
};

/**
 * Whether one line of a locked invoice can be corrected, and the invoice lines behind it. `rows` and `items` are all of
 * the invoice's receiving lines and invoice lines.
 */
const analyse = (invoice, row, rows, items) => {
  const sameKind = (a, b) =>
    keyOf(a.sku) === keyOf(b.sku) && priceKey(a.unitPrice) === priceKey(b.unitPrice) && flagOf(a.addedRetroactively) === flagOf(b.addedRetroactively);
  const stock = stockOf(row, invoice);
  const base = { stock, items: [] };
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
  return { stock, items: mine, ok: true, code: null, why: null };
};

const createCorrectionService = ({ sequelize, ledger, cost = createCostService({ sequelize }), now = () => new Date() }) => {
  if (!sequelize) throw new Error("createCorrectionService needs sequelize");
  const money = createInvoiceMoney({ sequelize, ledger });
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

  /** The invoice, locked after its vendor (the ledger's order: its commands may run in this transaction). */
  const lockInvoice = async (transaction, invoiceId) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const [peek] = await select(transaction, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :invoiceId", { invoiceId });
      // eslint-disable-next-line no-await-in-loop
      if (peek?.vendorId) await select(transaction, "SELECT id FROM invoiceTrackerVendors WHERE id = :id FOR UPDATE", { id: peek.vendorId });
      // eslint-disable-next-line no-await-in-loop
      const invoice = await loadInvoice(transaction, invoiceId, { lock: true });
      if (Number(invoice.vendorId || 0) === Number(peek?.vendorId || 0)) return invoice;
    }
    throw httpError(409, "The invoice changed while this was saving. Try again.", "invoice_changed");
  };

  const loadRows = (transaction, invoiceId, { lock = false } = {}) =>
    select(
      transaction,
      `SELECT id, sku, itemName, unitPrice, expectedQty, actualQty, resolutionStatus, mismatchReason, inboundedQty, inboundCompositeSku,
              inboundedAt, addedRetroactively, stockOnReceipt, stockAddedQty, stockAddedAt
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
        differenceReason: row.mismatchReason || null,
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
        WHERE e.action IN (:actions)${invoice !== null ? " AND e.invoiceId = :invoiceId" : ""}
        ORDER BY e.id DESC
        LIMIT :n`,
      { actions: [EVENT_SKU, EVENT_LINE], invoiceId: invoice, n }
    );
    return {
      corrections: rows.map((r) => {
        const before = parseJson(r.beforeJson) || {};
        const after = parseJson(r.afterJson) || {};
        const moved = Number(after.stockMoved || 0);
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
          // What was corrected. Corrections made before Dec 19 recorded only their SKU.
          changes: FIELDS.filter((f) => before[f] !== undefined && after[f] !== undefined && before[f] !== after[f]).map((field) => ({ field, from: before[field], to: after[field] })),
          stockMoved: moved,
          stockChanges:
            after.stockChanges ??
            (moved > 0
              ? [
                  { sku: before.sku, change: -moved },
                  { sku: after.sku, change: moved },
                ]
              : []),
          stockLeftAlone: Boolean(after.stockLeftAlone),
          reason: r.reason || null,
        };
      }),
    };
  };

  // ------------------------------------------------------------------------------------------------ the correction

  const fieldError = (status, message, code, field) => Object.assign(httpError(status, message, code), { field });

  /**
   * The body of a preview or a correction. A value left out (or null) stays as it is. `from…` are the values the page
   * showed: refused if the line changed since.
   */
  const checkInput = (body = {}) => {
    const id = Number(body.invoiceId);
    const row = Number(body.rowId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice.", "bad_invoice");
    if (!Number.isInteger(row) || row <= 0) throw httpError(400, "Invalid line.", "bad_line");
    const given = (value) => value !== undefined && value !== null;
    let sku = null;
    if (given(body.sku)) {
      sku = String(body.sku).trim();
      if (!sku) throw fieldError(400, "Type the right SKU.", "sku_required", "sku");
      if (sku.length > SKU_MAX) throw fieldError(400, "That SKU is too long.", "bad_sku", "sku");
    }
    const whole = (value, options) => (String(value).trim() === "" ? null : toPositiveInteger(value, options));
    const quantity = (field, options, message) => {
      if (!given(body[field])) return null;
      const n = whole(body[field], options);
      if (n === null) throw fieldError(400, message, "bad_quantity", field);
      return n;
    };
    const most = MAX_QUANTITY.toLocaleString("en-US");
    const invoiceQty = quantity("invoiceQty", {}, `The quantity on the invoice must be a whole number from 1 to ${most}.`);
    const receivedQty = quantity("receivedQty", { allowZero: true }, `The quantity received must be a whole number from 0 to ${most}.`);
    let unitPriceCents = null;
    if (given(body.unitPriceCents)) {
      unitPriceCents = Number(body.unitPriceCents);
      if (String(body.unitPriceCents).trim() === "" || !Number.isInteger(unitPriceCents) || unitPriceCents < 0 || unitPriceCents > MAX_MONEY_AMOUNT * 100) {
        throw fieldError(400, "Type the unit price, 0 or more.", "bad_price", "unitPriceCents");
      }
    }
    let differenceReason = null;
    if (given(body.differenceReason) && body.differenceReason !== "") {
      differenceReason = String(body.differenceReason);
      if (!MISMATCH_REASONS.includes(differenceReason)) throw fieldError(400, "Choose why the quantity received differs.", "bad_difference_reason", "differenceReason");
    }
    const number = (value) => (given(value) && value !== "" ? Number(value) : null);
    return {
      id,
      row,
      sku,
      invoiceQty,
      receivedQty,
      unitPriceCents,
      differenceReason,
      changeStock: body.changeStock !== false,
      owed: body.owed === true,
      from: {
        sku: given(body.fromSku) && String(body.fromSku).trim() ? String(body.fromSku).trim() : null,
        invoiceQty: number(body.fromInvoiceQty),
        receivedQty: number(body.fromReceivedQty),
        unitPriceCents: number(body.fromUnitPriceCents),
      },
    };
  };

  /** Refuses when the line isn't what the page showed. */
  const assertUnchanged = (from, now) => {
    if (from.sku !== null && keyOf(from.sku) !== keyOf(now.sku)) {
      throw httpError(409, `This line was changed since you opened it: it is now ${now.sku}. Reload the page.`, "line_changed");
    }
    if (FIELDS.slice(1).some((f) => from[f] !== null && from[f] !== now[f])) {
      throw httpError(409, "This line's quantity or price was changed since you opened it. Reload the page.", "line_changed");
    }
  };

  /**
   * Stock of these products changed by hand (on the product's page) since the line was received: someone may have fixed
   * the mistake already. Newest first; the first few in full.
   */
  const handChanges = async (transaction, skus, since) => {
    if (!skus.length || !since) return { count: 0, changes: [] };
    const rows = await select(
      transaction,
      `SELECT l.id, l.timestamp AS changedAt, l.entityId AS sku, l.previousState, l.newState, COALESCE(u.name, u.username) AS userName
         FROM Logs l LEFT JOIN Users u ON u.id = CAST(l.userId AS UNSIGNED)
        WHERE l.entityId IN (:skus) AND l.type = 'Product' AND l.action = 'update' AND l.entityType = 'product' AND l.timestamp >= :since
        ORDER BY l.id DESC`,
      { skus, since: ts(new Date(since)) }
    );
    const quantityOf = (state) => {
      const value = parseJson(state)?.quantity;
      const n = value === undefined || value === null || value === "" ? NaN : Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const changes = rows
      .map((r) => ({ sku: r.sku, at: iso(r.changedAt), userName: r.userName || null, before: quantityOf(r.previousState), after: quantityOf(r.newState) }))
      .filter((c) => c.before !== null && c.after !== null && c.before !== c.after);
    return { count: changes.length, changes: changes.slice(0, HAND_CHANGES_SHOWN) };
  };

  /**
   * The correction itself, in `transaction`. With `preview` it returns what would change without writing the log or
   * the event (the caller rolls everything back), and a negative stock is only reported; without it a product may go
   * below zero only with `allowNegative`.
   */
  const apply = async (transaction, input, { preview, allowNegative = false, reason = null, actor = null, requestId = null }) => {
    await assertOpen(transaction);
    const invoice = await lockInvoice(transaction, input.id);
    const rows = await loadRows(transaction, invoice.id, { lock: true });
    const row = rows.find((r) => Number(r.id) === input.row);
    if (!row) throw httpError(404, "That line isn't on this invoice any more. Reload the page.", "line_not_found");
    const was = lineOf(row);
    assertUnchanged(input.from, was);
    const items = await loadItems(transaction, invoice.id, { lock: true });
    const a = analyse(invoice, row, rows, items);
    if (!a.ok) throw httpError(409, a.why, a.code);
    const received = row.resolutionStatus === "inbounded";
    if (!received && input.receivedQty !== null) {
      throw fieldError(409, "This line isn't received yet. Count it in Receiving.", "not_received", "receivedQty");
    }

    // The product the line ends up on: when the SKU changes, an existing, active one (spelled as the product spells it).
    const skuChanges = input.sku !== null && keyOf(input.sku) !== keyOf(row.sku);
    const [product] = await select(transaction, "SELECT sku, brand, itemName, sizeOz, isActive FROM Products WHERE sku = :sku", { sku: skuChanges ? input.sku : row.sku });
    if (skuChanges) {
      if (!product) throw fieldError(404, `No product has the SKU ${input.sku}. Create the product first.`, "product_not_found", "sku");
      if (!flagOf(product.isActive)) throw fieldError(409, `${product.sku} is a deactivated product.`, "product_inactive", "sku");
    }
    const is = {
      sku: skuChanges ? product.sku : row.sku,
      invoiceQty: input.invoiceQty ?? was.invoiceQty,
      receivedQty: received ? input.receivedQty ?? was.receivedQty : null,
      unitPriceCents: input.unitPriceCents ?? was.unitPriceCents,
    };
    const changed = FIELDS.filter((f) => (f === "sku" ? skuChanges : is[f] !== was[f]));
    if (!changed.length) throw httpError(400, "Nothing on this line changes. Type what it should be.", "nothing_changed");
    const priceChanges = changed.includes("unitPriceCents");
    const receivedChanges = changed.includes("receivedQty");
    const quantityChanges = changed.includes("invoiceQty");

    const twin = (skuChanges || priceChanges) &&
      rows.some(
        (r) =>
          Number(r.id) !== Number(row.id) &&
          keyOf(r.sku) === keyOf(is.sku) &&
          (cents(r.unitPrice) ?? 0) === is.unitPriceCents &&
          flagOf(r.addedRetroactively) === flagOf(row.addedRetroactively)
      );
    if (twin) {
      throw fieldError(
        409,
        `This invoice already has a line for ${is.sku} at $${toDecimal(is.unitPriceCents)}. Two lines with the same SKU and price couldn't be told apart any more.`,
        "same_as_another_line",
        skuChanges ? "sku" : "unitPriceCents"
      );
    }
    const quantities = quantityChanges ? spreadQuantity(a.items, is.invoiceQty) : null;
    if (quantityChanges && !quantities) {
      throw fieldError(409, `This line stands for ${a.items.length} lines on the bill, so it can't be less than ${a.items.length}.`, "quantity_too_small", "invoiceQty");
    }
    // Received and invoiced differ: a reason, as when counting. One already given stays unless another is chosen.
    const differs = received && is.receivedQty !== is.invoiceQty;
    let differenceReason = row.mismatchReason || null;
    if (received && (receivedChanges || quantityChanges)) {
      differenceReason = differs ? input.differenceReason ?? (was.receivedQty !== was.invoiceQty ? row.mismatchReason : null) : null;
      if (differs && !differenceReason) {
        throw fieldError(400, "Choose why the quantity received differs from the invoice.", "difference_reason_required", "differenceReason");
      }
    }

    // The products, locked in SKU order, and what happens to their stock: only the difference.
    const locked = await select(transaction, "SELECT sku, quantity, averagePrice FROM Products WHERE sku IN (:skus) ORDER BY sku FOR UPDATE", {
      skus: [...new Set([row.sku, is.sku])],
    });
    const byKey = new Map(locked.map((p) => [keyOf(p.sku), p]));
    const productOf = (sku) => byKey.get(keyOf(sku)) || null;
    const stockWas = a.stock.qty;
    const stockIs = received && countsInStock(row, invoice) ? stockWas + is.receivedQty - was.receivedQty : stockWas;
    const stockChanges = (
      skuChanges
        ? [
            { sku: row.sku, change: -stockWas },
            { sku: is.sku, change: stockIs },
          ]
        : [{ sku: productOf(row.sku)?.sku ?? row.sku, change: stockIs - stockWas }]
    ).filter((c) => c.change !== 0);
    const stockLeftAlone = stockChanges.length > 0 && !input.changeStock;
    const applied = stockLeftAlone ? [] : stockChanges;
    const gone = applied.find((c) => !productOf(c.sku));
    if (gone) {
      throw httpError(409, `The product ${gone.sku} no longer exists, so its stock can't be changed. It needs a fix in the database.`, "product_missing");
    }
    const qtyOf = (p) => (p ? Number.parseInt(p.quantity, 10) || 0 : null);
    const changeOf = (sku) => applied.find((c) => keyOf(c.sku) === keyOf(sku))?.change || 0;
    const storedAverage = (p) => (p && p.averagePrice !== null && p.averagePrice !== undefined ? Number(p.averagePrice) : null);
    const products = (skuChanges ? [["wrong", row.sku], ["right", is.sku]] : [["same", row.sku]]).map(([role, sku]) => {
      const p = productOf(sku);
      const stockBefore = qtyOf(p);
      return { role, sku: p?.sku ?? sku, stockBefore, stockAfter: p ? stockBefore + changeOf(sku) : null, averageBefore: storedAverage(p), averageAfter: storedAverage(p) };
    });
    const short = products.find((p) => p.stockAfter !== null && p.stockAfter < p.stockBefore && p.stockAfter < 0);
    const negative = short ? { sku: short.sku, before: short.stockBefore, after: short.stockAfter } : null;
    if (negative && !preview && !allowNegative) {
      throw httpError(
        409,
        `${negative.sku} would show ${negative.after}: ${-negative.after} more were sold than you have. Confirm to go ahead, then count ${negative.sku}.`,
        "negative_stock",
        { negative }
      );
    }

    // The records of the receipt: the stock-in record and the price history row, both on the line's key.
    const key = received ? row.inboundCompositeSku || null : null;
    const prices = key ? await select(transaction, "SELECT id, isActive FROM ProductVendorPrices WHERE inboundCompositeSku = :key ORDER BY id FOR UPDATE", { key }) : [];
    if (prices.length > 1 && (priceChanges || receivedChanges)) {
      throw httpError(409, "This line has more than one price record, so its quantity or price can't be corrected here. It needs a fix in the database.", "price_records_disagree");
    }
    // Nothing had been received (so nothing was recorded), and now something was: the records its receipt would have made.
    const firstReceipt = received && !key && was.receivedQty === 0 && is.receivedQty > 0;
    if (firstReceipt && !productOf(is.sku)) throw httpError(409, `The product ${is.sku} no longer exists.`, "product_missing");

    const totalChanges = quantityChanges || priceChanges;
    const moneyBefore = totalChanges ? await money.read(transaction, invoice) : null;

    // The writes.
    const at = ts();
    const set = (table, values, where, replacements) =>
      update(transaction, `UPDATE ${table} SET ${Object.keys(values).map((c) => `${c} = :${c}`).join(", ")} WHERE ${where}`, { ...values, ...replacements });
    // The line's name is always built from its product (as the Invoice Tracker builds it), so it follows the SKU.
    const toName = skuChanges ? buildInvoiceItemDisplayName(product).slice(0, MAX_ITEM_NAME_LENGTH) || product.sku : null;
    const price = toDecimal(is.unitPriceCents);
    const line = { ...(skuChanges ? { sku: is.sku, itemName: toName } : {}), ...(priceChanges ? { unitPrice: price } : {}) };
    const itemIds = a.items.map((i) => i.id);
    await set("invoiceTrackerInvoiceItems", { ...line, updatedAt: at }, "id IN (:ids)", { ids: itemIds });
    if (quantities) {
      for (const item of quantities) {
        // eslint-disable-next-line no-await-in-loop
        await set("invoiceTrackerInvoiceItems", { quantity: item.quantity }, "id = :id", { id: item.id });
      }
    }

    let stockIn = 0;
    let newKey = null;
    if (key) {
      const inbound = { ...(skuChanges ? { sku: is.sku } : {}), ...(receivedChanges ? { quantity: String(is.receivedQty) } : {}) };
      if (Object.keys(inbound).length) {
        const [, affected] = await sequelize.query(
          `UPDATE Inbounds SET ${Object.keys(inbound).map((c) => `${c} = :${c}`).join(", ")} WHERE compositeSku = :key`,
          { replacements: { ...inbound, key }, transaction, type: QueryTypes.UPDATE }
        );
        stockIn = Number(affected || 0);
      }
    } else if (firstReceipt) {
      newKey = `INVTRACK-${invoice.id}-${row.id}`;
      await sequelize.query(
        `INSERT INTO Inbounds (sku, quantity, date, batch, vendorInvoiceNumber, vendorName, compositeSku)
         VALUES (:sku, :quantity, :date, NULL, :vendorInvoiceNumber, :vendorName, :key)`,
        {
          replacements: {
            sku: is.sku,
            quantity: String(is.receivedQty),
            date: ts(invoice.receivedDate ? new Date(invoice.receivedDate) : now()),
            vendorInvoiceNumber: invoice.invoiceNumber,
            vendorName: invoice.vendorName,
            key: newKey,
          },
          transaction,
          type: QueryTypes.INSERT,
        }
      );
      stockIn = 1;
    }

    await set(
      "invoiceTrackerInboundRows",
      {
        ...line,
        ...(quantityChanges ? { expectedQty: is.invoiceQty } : {}),
        ...(received && (quantityChanges || receivedChanges)
          ? {
              actualQty: is.receivedQty,
              inboundedQty: is.receivedQty,
              deltaQty: is.receivedQty - is.invoiceQty,
              resolutionType: differs ? "mismatch" : "match",
              mismatchReason: differenceReason,
              ...(row.stockAddedAt ? { stockAddedQty: Number(row.stockAddedQty || 0) + is.receivedQty - was.receivedQty } : {}),
            }
          : {}),
        // Counted but not received: counted against another quantity, so it is counted again.
        ...(!received && quantityChanges
          ? { actualQty: null, deltaQty: null, resolutionStatus: "pending", resolutionType: null, mismatchReason: null, resolvedBy: null, resolvedAt: null }
          : {}),
        ...(newKey ? { inboundCompositeSku: newKey, stockOnReceipt: countsInStock(row, invoice) && !row.stockAddedAt ? 1 : 0 } : {}),
        updatedAt: at,
      },
      "id = :id",
      { id: row.id }
    );

    let priceHistory = 0;
    if (prices.length && (skuChanges || priceChanges || receivedChanges)) {
      await set(
        "ProductVendorPrices",
        {
          ...(skuChanges ? { sku: is.sku } : {}),
          ...(priceChanges ? { price } : {}),
          ...(receivedChanges && is.receivedQty > 0 ? { quantity: is.receivedQty } : {}),
          ...(receivedChanges && is.receivedQty === 0 ? { isActive: 0 } : {}),
          ...(receivedChanges && was.receivedQty === 0 ? { isActive: 1 } : {}),
          updatedAt: at,
        },
        "id IN (:ids)",
        { ids: prices.map((p) => p.id) }
      );
      priceHistory = prices.length;
    } else if (!prices.length && received && is.receivedQty > 0 && (firstReceipt || (key && priceChanges && productOf(is.sku)))) {
      await cost.recordAcquisition(transaction, {
        sku: is.sku,
        vendorInvoiceNumber: invoice.invoiceNumber,
        vendorName: invoice.vendorName,
        price,
        quantity: is.receivedQty,
        inboundCompositeSku: key || newKey,
        notes: `Created from a correction of invoice ${invoice.invoiceNumber}`,
        userId: actor?.id || null,
        productLocked: true,
      });
      priceHistory = 1;
    }

    for (const p of products) {
      // eslint-disable-next-line no-await-in-loop
      if (p.stockAfter !== p.stockBefore) await update(transaction, "UPDATE Products SET quantity = :q WHERE sku = :sku", { q: p.stockAfter, sku: p.sku });
      if (priceHistory && p.stockBefore !== null) {
        // Recomputed from the price history, as every price change does (an inactive product keeps its stored average).
        // eslint-disable-next-line no-await-in-loop
        await cost.recomputeAverage(transaction, p.sku);
        // eslint-disable-next-line no-await-in-loop
        const [stored] = await select(transaction, "SELECT averagePrice FROM Products WHERE sku = :sku", { sku: p.sku });
        p.averageAfter = storedAverage(stored);
      }
    }
    // The invoice changed: its save stamp moves, so a form still open on it is told to reload instead of saving old lines.
    await set("invoiceTrackerInvoices", { lastUpdatedBy: actor?.id || null, updatedAt: at }, "id = :id", { id: invoice.id });

    const invoiceMoney = totalChanges ? await money.settle(transaction, { invoice, before: moneyBefore, owed: input.owed, reason, actor }) : null;

    const result = {
      invoiceId: Number(invoice.id),
      invoiceNumber: invoice.invoiceNumber,
      vendorName: invoice.vendorName || null,
      rowId: Number(row.id),
      changed,
      before: { ...was, differenceReason: row.mismatchReason || null },
      after: { ...is, differenceReason },
      fromSku: row.sku,
      toSku: is.sku,
      toProductName: productNameOf(product),
      status: statusOf(row),
      receivedQty: is.receivedQty,
      countCleared: !received && quantityChanges && row.resolutionStatus === "resolved",
      stockMoved: skuChanges && !stockLeftAlone ? stockWas : 0,
      // What the stock would change by, also when the admin leaves it alone.
      stockChanges,
      stockLeftAlone,
      products,
      records: { invoiceLines: itemIds.length, receivingLines: 1, stockIn, priceHistory },
      negative,
      money: invoiceMoney,
    };
    if (preview) return { ...result, handChanges: await handChanges(transaction, stockChanges.map((c) => c.sku), row.stockAddedAt || row.inboundedAt) };

    const stockMap = (which) => (applied.length ? Object.fromEntries(products.filter((p) => p.stockAfter !== p.stockBefore).map((p) => [p.sku, p[which]])) : null);
    const pick = (source) => Object.fromEntries(changed.map((f) => [f, source[f]]));
    await sequelize.query(
      `INSERT INTO Logs (timestamp, type, action, entityType, entityId, changes, previousState, newState, userId, metaData, createdAt, updatedAt)
       VALUES (:at, 'purchasing_correction', :action, :entityType, :entityId, :changes, :previousState, :newState, :userId, :metaData, :at, :at)`,
      {
        replacements: {
          at,
          action: changed.length === 1 && skuChanges ? "sku_corrected" : "line_corrected",
          entityType: key || newKey ? "inbound" : "invoice_inbound_row",
          entityId: key || newKey || String(row.id),
          changes: json({
            ...Object.fromEntries(changed.map((f) => [f, { from: was[f], to: is[f] }])),
            ...(skuChanges ? { itemName: { from: row.itemName || null, to: toName } } : {}),
          }),
          previousState: json({ sku: row.sku, ...pick(was), stock: stockMap("stockBefore") }),
          newState: json({ sku: is.sku, ...pick(is), stock: stockMap("stockAfter") }),
          userId: actor?.id ? String(actor.id) : null,
          metaData: json({ source: "purchasing_corrections", invoiceId: Number(invoice.id), invoiceInboundRowId: Number(row.id), reason }),
        },
        transaction,
        type: QueryTypes.INSERT,
      }
    );
    const byRole = (which) => Object.fromEntries(products.map((p) => [p.role, p[which]]));
    await recordEvent(sequelize, transaction, {
      userId: actor?.id || null,
      action: changed.length === 1 && skuChanges ? EVENT_SKU : EVENT_LINE,
      entityType: "invoice_inbound_row",
      entityId: row.id,
      vendorId: invoice.vendorId || null,
      invoiceId: invoice.id,
      before: { rowId: Number(row.id), ...result.before, stock: byRole("stockBefore"), averages: byRole("averageBefore") },
      after: {
        rowId: Number(row.id),
        ...result.after,
        changed,
        status: result.status,
        countCleared: result.countCleared,
        stockMoved: result.stockMoved,
        stockChanges: applied,
        stockLeftAlone,
        stock: byRole("stockAfter"),
        averages: byRole("averageAfter"),
        records: result.records,
        negativeConfirmed: Boolean(negative),
        ...(invoiceMoney ? { money: { ...invoiceMoney, otherInvoices: invoiceMoney.otherInvoices.map((i) => i.invoiceId) } } : {}),
      },
      reason,
      requestId,
    });
    return result;
  };

  /** What correcting a line would change. Nothing is kept. */
  const preview = async (body = {}, actor = null) => {
    const input = checkInput(body);
    try {
      await withTransaction(sequelize, async (transaction) => {
        throw new PreviewDone(await apply(transaction, input, { preview: true, actor }));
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
      throw fieldError(400, `Say why this line is corrected (${REASON_MIN} to ${REASON_MAX} characters).`, "reason_required", "reason");
    }
    const allowNegative = body.allowNegative === true;
    return runCommand(
      sequelize,
      { requestId, command: COMMAND, payload: { ...input, reason, allowNegative }, userId: actor?.id || null },
      (transaction) => apply(transaction, input, { preview: false, allowNegative, reason, actor, requestId })
    );
  };

  return { findInvoices, invoiceLines, recent, preview, correct };
};

module.exports = { createCorrectionService, stockOf, countsInStock, spreadQuantity, analyse, REASON_MIN, REASON_MAX };
