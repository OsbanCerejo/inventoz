"use strict";

// InvoiceService (Release 4, cutover B3): adding, editing, archiving and restoring an invoice. Both screens save
// through it: the Invoice Tracker's routes (always) and Purchasing's invoice routes (once invoice entry is open).
//
// Until the opening step (scripts/purchasing/open-invoice-entry.js) moves `invoice.header_lines` to the service, it
// does exactly what the Invoice Tracker's routes did; the characterization tests in test/invoiceTracker pin that.
// After the opening:
// - R4-3: archiving refuses an invoice with an active payment, vendor credit or hold on it. A legacy settlement
//   (marked paid before the payment move) doesn't count;
// - R4-4: once receiving has started, the item lines, vendor, shipment status and item check are locked, and a
//   changed locked field is refused (409 locked_after_receiving) instead of ignored. The invoice number, dates,
//   shipping, miscellaneous, tracking and notes can still be fixed;
// - a typed vendor name goes through VendorService (an alias counts as the vendor; a new name similar to another
//   vendor's needs `confirmNewVendor`), and a vendor new to an invoice must be usable (not inactive or merged);
// - every change is written to the audit trail (purchasingEvents).

const { Transaction } = require("sequelize");
const { httpError, recordEvent } = require("../shared/db");
const R = require("./rules");
const od = require("../shared/oldData");
const bt = require("../shared/billTotal");
const shippingReads = require("../shared/shipping");

const MAX_BILL_CENTS = 100000000; // $1,000,000, the Invoice Tracker's limit
const REASON_MIN = 5;
const REASON_MAX = 500;

const OPEN_WRITE_TYPE = "invoice.header_lines";
const SOURCES = ["invoice_tracker", "purchasing"];
const PAYMENT_KEYS = ["paymentStatus", "paymentDueBy", "paymentDate", "partialPaymentAmount"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Dec 12: the start of a number made for an invoice the vendor gave no number for (madeUpNumber). */
const NO_NUMBER_PREFIX = "NONUM-";

const LOCKED_LABELS = {
  vendor: "vendor",
  items: "item lines",
  shipmentStatus: "shipment status",
  itemCheckStatus: "item check",
};

const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const toCents = (value) => Math.round(Number(value || 0) * 100);
const listOf = (parts) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

/** After the payment move: did the form change the payment fields? Fields left out, or sent unchanged, are not a change. */
const paymentFieldsChanged = (invoice, body) => {
  if (!["paymentStatus", "paymentDueBy", "paymentDate"].some((key) => body?.[key] !== undefined)) return false;
  const status = R.sanitizeString(body?.paymentStatus) || "unpaid";
  const dueBy = R.sanitizeString(body?.paymentDueBy) || null;
  const paidOn = R.sanitizeString(body?.paymentDate) || null;
  if (status !== invoice.paymentStatus) return true;
  if ((status === "credit" || status === "partial") && dueBy !== (invoice.paymentDueBy || null)) return true;
  if (status === "paid" && paidOn !== (invoice.paymentDate || null)) return true;
  return false;
};

const parseHeader = (body) => ({
  vendorIdInput: R.parseOptionalInteger(body?.vendorId),
  vendorName: R.sanitizeString(body?.vendorName),
  invoiceNumber: R.sanitizeString(body?.invoiceNumber),
  orderDate: R.sanitizeString(body?.orderDate),
  shipmentStatus: R.sanitizeString(body?.shipmentStatus) || "order_placed",
  itemCheckStatus: R.sanitizeString(body?.itemCheckStatus) || "not_checked",
  receivedDate: R.sanitizeString(body?.receivedDate) || null,
  trackingInfo: R.sanitizeString(body?.trackingInfo) || null,
  miscellaneousAmount: R.toMoneyNumber(body?.miscellaneousAmount),
  shippingAmount: R.toMoneyNumber(body?.shippingAmount),
  notes: R.sanitizeString(body?.notes) || null,
});

/** What the audit trail keeps of an invoice (no payment fields: those are the ledger's). */
const snapshotOf = (row, lines = null) => ({
  vendorId: row.vendorId === null || row.vendorId === undefined ? null : Number(row.vendorId),
  vendorName: row.vendorName,
  invoiceNumber: row.invoiceNumber,
  orderDate: row.orderDate || null,
  shipmentStatus: row.shipmentStatus,
  itemCheckStatus: row.itemCheckStatus,
  receivedDate: row.receivedDate || null,
  trackingInfo: row.trackingInfo || null,
  shippingAmount: Number(row.shippingAmount || 0).toFixed(2),
  miscellaneousAmount: Number(row.miscellaneousAmount || 0).toFixed(2),
  notes: row.notes || null,
  ...(lines ? { lines: lines.map((l) => ({ sku: l.sku, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice).toFixed(2) })) } : {}),
});

/** Only what changed: { before, after } with the keys whose values differ. */
const diff = (before, after) => {
  const b = {};
  const a = {};
  Object.keys(after).forEach((key) => {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      b[key] = before[key];
      a[key] = after[key];
    }
  });
  return { before: b, after: a, changed: Object.keys(a) };
};

const lineSignature = (rows) =>
  rows
    .map((r) => `${R.sanitizeString(String(r.sku ?? "")).toLowerCase()}|${Number(r.quantity)}|${Number(r.unitPrice).toFixed(2)}`)
    .sort()
    .join("\n");

const createInvoiceService = ({ sequelize, models, adapter, vendorService }) => {
  const rules = R.createInvoiceRules({ models });
  const { InvoiceTrackerInvoice, InvoiceTrackerInvoiceItem, InvoiceTrackerPartialPayment, InvoiceTrackerVendor } = models;
  const q = async (sql, replacements, transaction) => (await sequelize.query(sql, { replacements, transaction }))[0];

  /** True once invoice entry is open (the opening step moved `invoice.header_lines` to the service). Exact, no cache. */
  const isOpen = async (transaction = null) => {
    try {
      const rows = await q("SELECT owner FROM purchasingAuthority WHERE writeType = :w", { w: OPEN_WRITE_TYPE }, transaction);
      return rows.length > 0 && rows[0].owner === "service";
    } catch (error) {
      const code = error?.parent?.code || error?.original?.code;
      if (code === "ER_NO_SUCH_TABLE") return false; // Purchasing migrations not applied: the old behaviour applies.
      throw error;
    }
  };

  /** The Invoice Tracker's transaction: READ COMMITTED once payments are in the ledger (the ledger's own level). */
  const inTransaction = async (fn) => {
    const moved = await adapter.paymentsMoved();
    const transaction = moved
      ? await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED })
      : await sequelize.transaction();
    try {
      const result = await fn(transaction, moved);
      await transaction.commit();
      return result;
    } catch (error) {
      if (!transaction.finished) await transaction.rollback();
      throw error;
    }
  };

  const sourceOf = (options) => {
    const source = options?.source || "invoice_tracker";
    if (!SOURCES.includes(source)) throw httpError(500, `Unknown invoice source: ${source}`, "bad_source");
    return source;
  };

  /** Reads whether entry is open, in the transaction. Purchasing may write only once it is. */
  const openFor = async (source, transaction) => {
    const opened = await isOpen(transaction);
    if (source === "purchasing" && !opened) {
      throw httpError(
        409,
        "Invoices are still added and edited in the Invoice Tracker. Purchasing takes over once invoice entry is opened.",
        "invoice_entry_not_open"
      );
    }
    return opened;
  };

  /** Purchasing's form doesn't carry payment fields: payments are recorded in the ledger. */
  const inputFor = (source, body) => {
    const input = { ...(body || {}) };
    if (source === "purchasing") PAYMENT_KEYS.forEach((k) => delete input[k]);
    return input;
  };

  const checkFresh = (invoice, body, source) => {
    const raw = R.sanitizeString(body?.expectedUpdatedAt);
    const expected = R.parseExpectedUpdatedAt(body?.expectedUpdatedAt);
    if (raw && !expected) throw httpError(400, "Invalid expectedUpdatedAt");
    if (!expected && source === "purchasing") {
      throw httpError(400, "expectedUpdatedAt (the updatedAt you loaded) is required.", "expected_updated_at_required");
    }
    const stale = R.assertOptimisticLock(invoice, expected);
    if (stale) throw httpError(stale.status, stale.body.error, stale.body.code);
  };

  const vendorOf = (row) => ({ vendorId: row.id, vendorName: row.name, normalizedVendorName: row.normalizedName });

  /**
   * The invoice's vendor. Before the opening: the Invoice Tracker's rule (by id, else exact name, else a new vendor).
   * After: by id; a typed name (Invoice Tracker only) matches a vendor's name or alias, else creates the vendor
   * through VendorService with its duplicate check (similar names need `confirmNewVendor`).
   */
  const resolveVendor = async ({ opened, source, vendorIdInput, vendorName, confirmNewVendor, actor, transaction }) => {
    if (!opened) {
      return rules.resolveInvoiceVendor({ vendorId: vendorIdInput, vendorName, actorUserId: actor?.id || null, transaction });
    }
    if (vendorIdInput) {
      const row = await InvoiceTrackerVendor.findByPk(vendorIdInput, { transaction });
      if (!row) throw httpError(400, "Selected vendor could not be found");
      return vendorOf(row);
    }
    if (source === "purchasing") throw httpError(400, "Choose the vendor.", "vendor_required");
    if (!R.normalizeVendorName(vendorName)) throw httpError(400, "Vendor Name is required");
    const found = await vendorService.findDuplicates(vendorName, { transaction });
    if (found.exact) {
      const row = await InvoiceTrackerVendor.findByPk(found.exact.id, { transaction });
      return vendorOf(row);
    }
    const { vendor } = await vendorService.createWithin({ name: vendorName, confirmNotDuplicate: confirmNewVendor === true }, actor, transaction);
    return vendorOf(await InvoiceTrackerVendor.findByPk(vendor.id, { transaction }));
  };

  const event = (transaction, actor, { action, invoiceId, vendorId, before, after, reason = null }) =>
    recordEvent(sequelize, transaction, {
      userId: actor?.id || null,
      action,
      entityType: "invoice",
      entityId: invoiceId,
      vendorId: vendorId || null,
      invoiceId,
      before,
      after,
      reason,
    });

  const linesOf = (invoiceId, transaction) =>
    InvoiceTrackerInvoiceItem.findAll({
      where: { invoiceId },
      attributes: ["sku", "quantity", "unitPrice"],
      order: [["id", "ASC"]],
      raw: true,
      transaction,
    });

  // ---------------------------------------------------------------- Release 5.2: the bill's total

  /**
   * The invoice's typed bill total in cents, or null (none typed). Locked for the edit when in a transaction. Null
   * before migration 120 too, so the Invoice Tracker keeps saving while a deploy waits for its migration.
   */
  const billOf = async (invoiceId, transaction) => {
    try {
      const rows = await q(`SELECT billTotal FROM invoiceBillTotals WHERE invoiceId = :id${transaction ? " FOR UPDATE" : ""}`, { id: invoiceId }, transaction);
      return rows.length ? toCents(rows[0].billTotal) : null;
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") return null;
      throw error;
    }
  };

  const billCentsOf = (value) => {
    const n = Number(value);
    if (value === "" || !Number.isInteger(n) || n < 0 || n > MAX_BILL_CENTS) {
      throw Object.assign(httpError(400, `The bill's total must be a whole number of cents from 0 to ${MAX_BILL_CENTS}.`, "bad_amount"), { field: "billTotalCents" });
    }
    return n;
  };

  /**
   * TT-8: what an edit does to the typed total. Left out: nothing. Changed, or typed for the first time on an invoice
   * without one: a reason is required. It can be changed, not removed. Returns { cents, changed, reason }.
   */
  const billChangeOf = async (invoice, input, transaction) => {
    const current = await billOf(invoice.id, transaction);
    if (input.billTotalCents === undefined) return { cents: current, changed: false, reason: null };
    if (input.billTotalCents === null) {
      if (current === null) return { cents: null, changed: false, reason: null };
      throw Object.assign(httpError(400, "The bill's total can be changed, not removed.", "bill_total_required"), { field: "billTotalCents" });
    }
    const cents = billCentsOf(input.billTotalCents);
    if (cents === current) return { cents, changed: false, reason: null };
    const reason = R.sanitizeString(input.billTotalReason);
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw Object.assign(
        httpError(400, `Say why the bill's total ${current === null ? "is added" : "changed"} (${REASON_MIN} to ${REASON_MAX} characters).`, "bill_total_reason_required"),
        { field: "billTotalReason" }
      );
    }
    return { cents, changed: true, reason, before: current };
  };

  /** Writes the typed total and its history row (who, when, from, to, why). */
  const writeBill = async ({ invoice, cents, before = null, reason = null, actor, source, transaction }) => {
    const dollars = (c) => (c === null ? null : (c / 100).toFixed(2));
    if (before === null) {
      await q(
        "INSERT INTO invoiceBillTotals (invoiceId, billTotal, createdBy, updatedBy) VALUES (:id, :total, :by, :by)",
        { id: invoice.id, total: dollars(cents), by: actor?.id || null },
        transaction
      );
    } else {
      await q(
        "UPDATE invoiceBillTotals SET billTotal = :total, updatedBy = :by, updatedAt = CURRENT_TIMESTAMP(3) WHERE invoiceId = :id",
        { id: invoice.id, total: dollars(cents), by: actor?.id || null },
        transaction
      );
    }
    await event(transaction, actor, {
      action: "invoice.bill_total_set",
      invoiceId: invoice.id,
      vendorId: invoice.vendorId,
      before: { billTotal: dollars(before) },
      after: { billTotal: dollars(cents), source },
      reason,
    });
  };

  // ---------------------------------------------------------------- create

  /**
   * Dec 12: "The vendor gave no invoice number" (Purchasing's form, new invoices only). The number is made from the
   * order date: NONUM-2026-12-11, then NONUM-2026-12-11-2, -3… for the vendor's next ones with that order date.
   * Numbers on archived invoices count as taken too, so restoring one never clashes. The vendor's row is locked first
   * (the ledger's lock order, ADR 003), so two people saving at once get different numbers: the second waits, then
   * sees the first one's number (READ COMMITTED, the level once payments are in the ledger).
   */
  const madeUpNumber = async ({ vendorId, vendorName, orderDate, transaction }) => {
    const base = `${NO_NUMBER_PREFIX}${orderDate}`;
    if (vendorId) await q("SELECT id FROM invoiceTrackerVendors WHERE id = :vendorId FOR UPDATE", { vendorId }, transaction);
    const rows = await q(
      `SELECT invoiceNumber FROM invoiceTrackerInvoices
        WHERE ${vendorId ? "vendorId = :vendorId" : "vendorName = :vendorName"} AND (invoiceNumber = :base OR invoiceNumber LIKE :like)`,
      { vendorId, vendorName, base, like: `${base}-%` },
      transaction
    );
    const taken = new Set(rows.map((r) => String(r.invoiceNumber).trim().toUpperCase()));
    let n = 1;
    let number = base;
    while (taken.has(number)) {
      n += 1;
      number = `${base}-${n}`;
    }
    return number;
  };

  /** "create" inside the caller's transaction (`moved`: payments are in the ledger); also how a shipper's bill is made. */
  const createIn = async (transaction, moved, body, actor, options = {}) => {
    const source = sourceOf(options);
    const opened = await openFor(source, transaction);
    const input = inputFor(source, body);
    const h = parseHeader(input);
    let paymentStatus = R.sanitizeString(input.paymentStatus) || "unpaid";
    const paymentDueBy = R.sanitizeString(input.paymentDueBy || body?.paymentDueBy) || null;
    const paymentDate = R.sanitizeString(input.paymentDate) || null;
    const partialPaymentAmount = R.toMoneyNumber(input.partialPaymentAmount);
    if (source === "purchasing") {
      // A typed due date is the invoice's own due date (bought on terms); without one the vendor's terms give it.
      if (paymentDueBy && !DATE.test(paymentDueBy)) throw httpError(400, "The due date must be in YYYY-MM-DD format.", "bad_date");
      paymentStatus = paymentDueBy ? "credit" : "unpaid";
    }
    // Release 5.2 (TT-3): an invoice entered in Purchasing carries the bill's total, which is what it is for (TT-1).
    const billCents = source === "purchasing" && input.billTotalCents !== undefined && input.billTotalCents !== null ? billCentsOf(input.billTotalCents) : null;
    if (source === "purchasing" && billCents === null) {
      throw Object.assign(httpError(400, "Type the bill's total (what the vendor's invoice says).", "bill_total_required"), { field: "billTotalCents" });
    }
    const items = await rules.buildItems(input.items);
    const invoiceGrandTotal = R.computeInvoiceGrandTotal({ items, miscellaneousAmount: h.miscellaneousAmount, shippingAmount: h.shippingAmount });

    const vendor = await resolveVendor({
      opened,
      source,
      vendorIdInput: h.vendorIdInput,
      vendorName: h.vendorName,
      confirmNewVendor: input.confirmNewVendor,
      actor,
      transaction,
    });
    if (opened) await vendorService.assertVendorUsable(vendor.vendorId, { transaction });

    // Dec 12: the vendor gave no invoice number, so one is made from the order date (a typed one is not used).
    const noNumber = source === "purchasing" && input.noInvoiceNumber === true;
    if (noNumber && DATE.test(h.orderDate || "")) {
      h.invoiceNumber = await madeUpNumber({ vendorId: vendor.vendorId, vendorName: vendor.vendorName, orderDate: h.orderDate, transaction });
    }

    const validationError = R.validateHeaderFields({
      vendorId: vendor.vendorId,
      vendorName: vendor.vendorName,
      invoiceNumber: h.invoiceNumber,
      notes: h.notes,
      orderDate: h.orderDate,
      shipmentStatus: h.shipmentStatus,
      itemCheckStatus: h.itemCheckStatus,
      inboundStatus: "pending",
      paymentStatus,
      paymentDueBy,
      paymentDate,
      partialPaymentAmount,
      invoiceGrandTotal,
      receivedDate: h.receivedDate,
      trackingInfo: h.trackingInfo,
      miscellaneousAmount: h.miscellaneousAmount,
      shippingAmount: h.shippingAmount,
    });
    if (validationError) throw httpError(400, validationError);

    const duplicate = await rules.findDuplicateInvoice({
      vendorId: vendor.vendorId,
      vendorName: vendor.vendorName,
      invoiceNumber: h.invoiceNumber,
      transaction,
    });
    if (duplicate) throw httpError(409, "An invoice with this vendor and invoice number already exists", opened ? "duplicate_invoice" : undefined);

    // After the move a new invoice is saved as "credit" (typed due date) or "unpaid", and the payment it was
    // entered with goes through the ledger below (the database guard refuses a new invoice that is already paid).
    const typedDueBy = paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null;
    const paymentFields = moved
      ? { paymentStatus: typedDueBy ? "credit" : "unpaid", paymentDueBy: typedDueBy, paymentDate: null, partialPaymentAmount: null }
      : {
          paymentStatus,
          paymentDueBy: typedDueBy,
          paymentDate: paymentStatus === "paid" ? paymentDate : null,
          partialPaymentAmount: paymentStatus === "partial" ? partialPaymentAmount : null,
        };

    const invoice = await InvoiceTrackerInvoice.create(
      {
        vendorId: vendor.vendorId,
        vendorName: vendor.vendorName,
        invoiceNumber: h.invoiceNumber,
        orderDate: h.orderDate,
        shipmentStatus: h.shipmentStatus,
        itemCheckStatus: h.itemCheckStatus,
        inboundStatus: "pending",
        ...paymentFields,
        receivedDate: h.shipmentStatus === "received" ? h.receivedDate : null,
        trackingInfo: h.trackingInfo,
        miscellaneousAmount: h.miscellaneousAmount,
        shippingAmount: h.shippingAmount,
        notes: h.notes,
        createdBy: actor?.id || null,
        lastUpdatedBy: actor?.id || null,
      },
      { transaction }
    );

    if (items.length) {
      await InvoiceTrackerInvoiceItem.bulkCreate(
        items.map((item) => ({ ...item, invoiceId: invoice.id })),
        { transaction }
      );
    }

    // Before its schedule, so the schedule is for the bill's total.
    if (billCents !== null) await writeBill({ invoice, cents: billCents, actor, source, transaction });

    if (moved) {
      // Its schedule, then the payment it was entered with: paid in full on its payment date, or a first part
      // dated with the payment date given for it, else today (before the move that row took the due date).
      await adapter.onCreated(
        {
          invoiceId: invoice.id,
          paymentStatus,
          paymentDate,
          paymentDueBy: typedDueBy,
          partialAmountCents: paymentStatus === "partial" && partialPaymentAmount !== null ? Math.round(partialPaymentAmount * 100) : null,
          // R2-4: "typed" or "terms", sent once the person has chosen (the first save is refused when they differ).
          dueDateChoice: R.sanitizeString(input.dueDateChoice) || null,
        },
        actor,
        transaction
      );
    } else if (paymentStatus === "partial" && partialPaymentAmount > 0) {
      // Seed payment log entry for initial partial payment amount
      await InvoiceTrackerPartialPayment.create(
        {
          invoiceId: invoice.id,
          amount: partialPaymentAmount,
          paymentDate: paymentDueBy || new Date().toISOString().slice(0, 10),
          notes: null,
          createdBy: actor?.id || null,
        },
        { transaction }
      );
    }

    if (opened) {
      await event(transaction, actor, {
        action: "invoice.created",
        invoiceId: invoice.id,
        vendorId: vendor.vendorId,
        after: {
          ...snapshotOf(invoice, items),
          ...(billCents !== null ? { billTotal: (billCents / 100).toFixed(2) } : {}),
          ...(noNumber ? { noVendorInvoiceNumber: true } : {}),
          source,
        },
      });
    }
    return { invoiceId: invoice.id };
  };

  const create = (body, actor, options = {}) => inTransaction((transaction, moved) => createIn(transaction, moved, body, actor, options));

  // ---------------------------------------------------------------- edit

  /** R4-4: what a save after receiving started would change among the locked fields. Fields left out don't count. */
  const lockedChanges = async (invoice, input, transaction) => {
    const fields = [];
    const sentVendorId = R.parseOptionalInteger(input.vendorId);
    if (sentVendorId) {
      if (sentVendorId !== Number(invoice.vendorId)) fields.push("vendor");
    } else if (R.sanitizeString(input.vendorName) && R.normalizeVendorName(input.vendorName) !== R.normalizeVendorName(invoice.vendorName)) {
      fields.push("vendor");
    }
    if (input.items !== undefined) {
      const sent = (Array.isArray(input.items) ? input.items : []).filter((i) => R.sanitizeString(i?.sku));
      if (lineSignature(sent) !== lineSignature(await linesOf(invoice.id, transaction))) fields.push("items");
    }
    ["shipmentStatus", "itemCheckStatus"].forEach((key) => {
      if (input[key] !== undefined && input[key] !== null && R.sanitizeString(input[key]) !== invoice[key]) fields.push(key);
    });
    return fields;
  };

  /** R4-4, after the opening: an edit once receiving has started fixes the header; the locked fields are refused. */
  const editAfterReceiving = async ({ invoice, input, source, moved, paymentChange, requestedPayment, actor, transaction }) => {
    const locked = await lockedChanges(invoice, input, transaction);
    if (locked.length) {
      const e = httpError(
        409,
        `Receiving has started for this invoice, so its ${listOf(locked.map((f) => LOCKED_LABELS[f]))} can't change. ` +
          "Missing items are added with Add items later.",
        "locked_after_receiving"
      );
      e.details = { fields: locked };
      throw e;
    }
    const keep = (key, parse, current) => (input[key] === undefined ? current : parse(input[key]));
    const text = (v) => R.sanitizeString(v) || null;
    const invoiceNumber = keep("invoiceNumber", R.sanitizeString, invoice.invoiceNumber);
    const orderDate = keep("orderDate", R.sanitizeString, invoice.orderDate);
    const receivedDate = keep("receivedDate", text, invoice.receivedDate || null);
    const trackingInfo = keep("trackingInfo", text, invoice.trackingInfo || null);
    const notes = keep("notes", text, invoice.notes || null);
    const shippingAmount = keep("shippingAmount", R.toMoneyNumber, Number(invoice.shippingAmount || 0));
    const miscellaneousAmount = keep("miscellaneousAmount", R.toMoneyNumber, Number(invoice.miscellaneousAmount || 0));
    const lines = await linesOf(invoice.id, transaction);
    const newTotal = R.computeInvoiceGrandTotal({ items: lines, miscellaneousAmount, shippingAmount });

    const validationError = R.validateHeaderFields({
      vendorId: invoice.vendorId,
      vendorName: invoice.vendorName,
      invoiceNumber,
      notes,
      orderDate,
      shipmentStatus: invoice.shipmentStatus,
      itemCheckStatus: invoice.itemCheckStatus,
      inboundStatus: invoice.inboundStatus,
      ...(moved && !paymentChange
        ? { paymentStatus: "unpaid", paymentDueBy: null, paymentDate: null, partialPaymentAmount: null }
        : { ...requestedPayment, partialPaymentAmount: 0 }),
      invoiceGrandTotal: newTotal,
      receivedDate,
      trackingInfo,
      miscellaneousAmount,
      shippingAmount,
    });
    if (validationError) throw httpError(400, validationError);
    // Release 5.2 (TT-8): the bill's total can still be corrected after receiving started (Purchasing's form only).
    const bill = source === "purchasing" ? await billChangeOf(invoice, input, transaction) : { cents: await billOf(invoice.id, transaction), changed: false };

    const duplicate = await rules.findDuplicateInvoice({
      vendorId: invoice.vendorId,
      vendorName: invoice.vendorName,
      invoiceNumber,
      excludeId: invoice.id,
      transaction,
    });
    if (duplicate) throw httpError(409, "An invoice with this vendor and invoice number already exists", "duplicate_invoice");

    if (moved) {
      const newTotalCents = bill.cents === null ? Math.round(newTotal * 100) : bill.cents;
      await adapter.beforeEdit({ invoiceId: invoice.id, vendorId: invoice.vendorId, paymentChange, newTotalCents }, transaction);
    }
    const before = snapshotOf(invoice);
    const previousReceivedDate = invoice.receivedDate || null;
    const fields = {
      invoiceNumber,
      orderDate,
      receivedDate: invoice.shipmentStatus === "received" ? receivedDate : null,
      trackingInfo,
      miscellaneousAmount,
      shippingAmount,
      notes,
    };
    const change = diff(before, snapshotOf({ ...before, ...fields }));
    if (change.changed.length || paymentChange || bill.changed) {
      await invoice.update({ ...fields, lastUpdatedBy: actor?.id || null }, { transaction });
    }
    // Before the schedule follows the total.
    if (bill.changed) await writeBill({ invoice, cents: bill.cents, before: bill.before, reason: bill.reason, actor, source, transaction });
    if (moved) {
      await adapter.afterEdit(
        {
          invoiceId: invoice.id,
          receivedDateChanged: previousReceivedDate !== (fields.receivedDate || null),
          noBalance: paymentChange ? requestedPayment : null,
          dueDateChoice: R.sanitizeString(input.dueDateChoice) || null,
        },
        actor,
        transaction
      );
    }
    if (change.changed.length) {
      await event(transaction, actor, {
        action: "invoice.edited",
        invoiceId: invoice.id,
        vendorId: invoice.vendorId,
        before: change.before,
        after: { ...change.after, afterReceiving: true, source },
      });
    }
    return { invoiceId: invoice.id };
  };

  const edit = async (invoiceId, body, actor, options = {}) => {
    const source = sourceOf(options);
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id");
    return inTransaction(async (transaction, moved) => {
      const opened = await openFor(source, transaction);
      const input = inputFor(source, body);

      // After the move: the vendor rows, then the invoice, in the ledger's lock order.
      if (moved) await adapter.lockForEdit({ invoiceId: id, vendorIds: [R.parseOptionalInteger(input.vendorId)] }, transaction);

      const invoice = await InvoiceTrackerInvoice.findOne({ where: { id, isArchived: false }, transaction });
      if (!invoice) throw httpError(404, "Invoice not found");
      // A shipper's bill is split over the invoices it is for, so its amount never changes on its own.
      if (await shippingReads.isShippingBill(sequelize, id, { transaction })) {
        const e = httpError(409, "This is a shipping invoice. To change it, remove it in Purchasing and add it again.", "shipping_bill");
        e.details = { purchasingInvoiceUrl: `/purchasing/shipping/${id}` };
        throw e;
      }
      checkFresh(invoice, input, source);

      const paymentStatus = R.sanitizeString(input.paymentStatus) || "unpaid";
      const paymentDueBy = R.sanitizeString(input.paymentDueBy) || null;
      const paymentDate = R.sanitizeString(input.paymentDate) || null;
      const isPaymentOnlyEdit = invoice.inboundStatus !== "pending";

      // After the move the payment fields follow the ledger: left out or unchanged, they are ignored; changed, they
      // are refused, except on an invoice with no balance ($0, nothing paid), which still sets them here as before.
      const paymentChange = moved && paymentFieldsChanged(invoice, input);
      const requestedPayment = { paymentStatus, paymentDueBy, paymentDate, partialAmountCents: 0 };

      if (isPaymentOnlyEdit && opened) {
        return editAfterReceiving({ invoice, input, source, moved, paymentChange, requestedPayment, actor, transaction });
      }

      const existingItemsForTotal = await InvoiceTrackerInvoiceItem.findAll({
        where: { invoiceId: invoice.id },
        attributes: ["unitPrice", "quantity"],
        raw: true,
        transaction,
      });
      const existingInvoiceGrandTotal = R.computeInvoiceGrandTotal({
        items: existingItemsForTotal,
        miscellaneousAmount: invoice.miscellaneousAmount,
        shippingAmount: invoice.shippingAmount,
      });

      // Compute partialPaymentAmount from the payment log (authoritative for existing invoices)
      const activePaymentRows = await InvoiceTrackerPartialPayment.findAll({
        where: { invoiceId: invoice.id, deletedAt: null },
        attributes: ["amount"],
        raw: true,
        transaction,
      });
      const computedPartialAmount = Number(activePaymentRows.reduce((sum, p) => sum + Number(p.amount || 0), 0).toFixed(2));

      if (isPaymentOnlyEdit) {
        // Before the opening: after receiving starts only the payment fields change; everything else is ignored.
        if (!moved || paymentChange) {
          const paymentValidationError = R.validatePaymentFields({
            paymentStatus,
            paymentDueBy,
            paymentDate,
            partialPaymentAmount: moved ? 0 : computedPartialAmount,
            invoiceGrandTotal: existingInvoiceGrandTotal,
          });
          if (paymentValidationError) throw httpError(400, paymentValidationError);
        }
        if (!moved) {
          await invoice.update(
            {
              paymentStatus,
              paymentDueBy: paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null,
              paymentDate: paymentStatus === "paid" ? paymentDate : null,
              partialPaymentAmount: paymentStatus === "partial" ? computedPartialAmount : null,
              lastUpdatedBy: actor?.id || null,
            },
            { transaction }
          );
        } else if (paymentChange) {
          await invoice.update({ lastUpdatedBy: actor?.id || null }, { transaction });
          await adapter.setNoBalanceStatus({ invoiceId: invoice.id, fields: requestedPayment }, transaction);
        }
        return { invoiceId: invoice.id };
      }

      const h = parseHeader(input);
      const items = await rules.buildItems(input.items);
      const updatedInvoiceGrandTotal = R.computeInvoiceGrandTotal({ items, miscellaneousAmount: h.miscellaneousAmount, shippingAmount: h.shippingAmount });
      const vendor = await resolveVendor({
        opened,
        source,
        vendorIdInput: h.vendorIdInput,
        vendorName: h.vendorName,
        confirmNewVendor: input.confirmNewVendor,
        actor,
        transaction,
      });
      if (opened && Number(vendor.vendorId) !== Number(invoice.vendorId)) {
        await vendorService.assertVendorUsable(vendor.vendorId, { transaction });
      }

      const validationError = R.validateHeaderFields({
        vendorId: vendor.vendorId,
        vendorName: vendor.vendorName,
        invoiceNumber: h.invoiceNumber,
        notes: h.notes,
        orderDate: h.orderDate,
        shipmentStatus: h.shipmentStatus,
        itemCheckStatus: h.itemCheckStatus,
        inboundStatus: invoice.inboundStatus || "pending",
        // After the move, payment fields the form didn't change aren't checked: they are the ledger's.
        ...(moved && !paymentChange
          ? { paymentStatus: "unpaid", paymentDueBy: null, paymentDate: null, partialPaymentAmount: null }
          : { paymentStatus, paymentDueBy, paymentDate, partialPaymentAmount: moved ? 0 : computedPartialAmount }),
        invoiceGrandTotal: updatedInvoiceGrandTotal,
        receivedDate: h.receivedDate,
        trackingInfo: h.trackingInfo,
        miscellaneousAmount: h.miscellaneousAmount,
        shippingAmount: h.shippingAmount,
      });
      if (validationError) throw httpError(400, validationError);
      // Release 5.2 (TT-8): Purchasing's form may change the bill's total, with a reason; the Invoice Tracker never does.
      const bill = source === "purchasing" ? await billChangeOf(invoice, input, transaction) : { cents: await billOf(invoice.id, transaction), changed: false };

      const duplicate = await rules.findDuplicateInvoice({
        vendorId: vendor.vendorId,
        vendorName: vendor.vendorName,
        invoiceNumber: h.invoiceNumber,
        excludeId: invoice.id,
        transaction,
      });
      if (duplicate) throw httpError(409, "An invoice with this vendor and invoice number already exists", opened ? "duplicate_invoice" : undefined);

      if (moved) {
        // Refuses a vendor change once the invoice has payments, and changed payment fields unless it keeps no balance.
        // With a typed bill total, that is the invoice's total whatever its items add up to.
        const newTotalCents = bill.cents === null ? Math.round(updatedInvoiceGrandTotal * 100) : bill.cents;
        await adapter.beforeEdit({ invoiceId: invoice.id, vendorId: vendor.vendorId, paymentChange, newTotalCents }, transaction);
      }
      const previousReceivedDate = invoice.receivedDate || null;
      const before = opened ? snapshotOf(invoice, await linesOf(invoice.id, transaction)) : null;

      await invoice.update(
        {
          vendorId: vendor.vendorId,
          vendorName: vendor.vendorName,
          invoiceNumber: h.invoiceNumber,
          orderDate: h.orderDate,
          shipmentStatus: h.shipmentStatus,
          itemCheckStatus: h.itemCheckStatus,
          ...(moved
            ? {}
            : {
                paymentStatus,
                paymentDueBy: paymentStatus === "credit" || paymentStatus === "partial" ? paymentDueBy : null,
                paymentDate: paymentStatus === "paid" ? paymentDate : null,
                partialPaymentAmount: paymentStatus === "partial" ? computedPartialAmount : null,
              }),
          receivedDate: h.shipmentStatus === "received" ? h.receivedDate : null,
          trackingInfo: h.trackingInfo,
          miscellaneousAmount: h.miscellaneousAmount,
          shippingAmount: h.shippingAmount,
          notes: h.notes,
          lastUpdatedBy: actor?.id || null,
        },
        { transaction }
      );

      await InvoiceTrackerInvoiceItem.destroy({ where: { invoiceId: invoice.id }, transaction });
      if (items.length) {
        await InvoiceTrackerInvoiceItem.bulkCreate(
          items.map((item) => ({ ...item, invoiceId: invoice.id })),
          { transaction }
        );
      }

      await rules.syncInvoiceInboundRows(invoice, transaction);
      await rules.recomputeInvoiceInboundStatus(invoice.id, transaction, actor?.id || null);

      // Before the schedule follows the total.
      if (bill.changed) await writeBill({ invoice, cents: bill.cents, before: bill.before, reason: bill.reason, actor, source, transaction });

      if (moved) {
        // The schedule follows the total and the received date (the vendor it follows in the database); then a
        // no-balance invoice's fields.
        const receivedDateNow = h.shipmentStatus === "received" ? h.receivedDate : null;
        await adapter.afterEdit(
          {
            invoiceId: invoice.id,
            receivedDateChanged: previousReceivedDate !== (receivedDateNow || null),
            noBalance: paymentChange ? requestedPayment : null,
            dueDateChoice: R.sanitizeString(input.dueDateChoice) || null,
          },
          actor,
          transaction
        );
      }

      if (opened) {
        const change = diff(before, snapshotOf(invoice, items));
        if (change.changed.length) {
          await event(transaction, actor, {
            action: "invoice.edited",
            invoiceId: invoice.id,
            vendorId: vendor.vendorId,
            before: change.before,
            after: { ...change.after, source },
          });
        }
      }
      return { invoiceId: invoice.id };
    });
  };

  // ---------------------------------------------------------------- archive and restore

  /** R4-3: the money on an invoice that stops it being archived. Legacy settlements don't count. */
  const moneyOn = async (invoiceId, transaction) => {
    const applied = await q(
      `SELECT t.type, COUNT(DISTINCT t.id) AS n, COALESCE(SUM(a.amount), 0) AS amount
         FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId
        WHERE a.invoiceId = :id AND a.status = 'active' AND t.type IN ('payment', 'credit_memo')
        GROUP BY t.type`,
      { id: invoiceId },
      transaction
    );
    const [holds] = await q("SELECT COUNT(*) AS n FROM paymentHolds WHERE invoiceId = :id AND status = 'active'", { id: invoiceId }, transaction);
    const byType = new Map(applied.map((r) => [r.type, { n: Number(r.n), cents: toCents(r.amount) }]));
    return { payments: byType.get("payment") || { n: 0, cents: 0 }, credits: byType.get("credit_memo") || { n: 0, cents: 0 }, holds: Number(holds.n) };
  };

  const assertNoMoney = async (invoiceId, transaction) => {
    const m = await moneyOn(invoiceId, transaction);
    const parts = [];
    if (m.payments.n === 1) parts.push(`a ${money(m.payments.cents)} payment`);
    if (m.payments.n > 1) parts.push(`${m.payments.n} payments (${money(m.payments.cents)})`);
    if (m.credits.n === 1) parts.push(`a ${money(m.credits.cents)} vendor credit`);
    if (m.credits.n > 1) parts.push(`${m.credits.n} vendor credits (${money(m.credits.cents)})`);
    if (m.holds === 1) parts.push("a payment hold");
    if (m.holds > 1) parts.push(`${m.holds} payment holds`);
    if (!parts.length) return;
    const moneyCount = m.payments.n + m.credits.n;
    const action =
      moneyCount && m.holds
        ? "Move or undo the money and release the hold first."
        : moneyCount
          ? `Move or undo ${moneyCount === 1 ? "it" : "them"} first.`
          : `Release ${m.holds === 1 ? "it" : "them"} first.`;
    const e = httpError(409, `This invoice has ${listOf(parts)}. ${action}`, "invoice_has_money");
    e.details = {
      paymentCents: m.payments.cents,
      paymentCount: m.payments.n,
      creditCents: m.credits.cents,
      creditCount: m.credits.n,
      holdCount: m.holds,
      purchasingInvoiceUrl: `/purchasing/invoices/${invoiceId}`,
    };
    throw e;
  };

  /** "archive" inside the caller's transaction. `fresh: false` skips the save stamp (the caller just changed the invoice itself). */
  const archiveIn = async (transaction, moved, invoiceId, body, actor, options = {}) => {
    const source = sourceOf(options);
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id");
    const opened = await openFor(source, transaction);
    // In the ledger's lock order, so a payment being recorded at the same moment waits or is seen.
    if (opened && moved) await adapter.lockForEdit({ invoiceId: id }, transaction);
    const invoice = await InvoiceTrackerInvoice.findOne({ where: { id, isArchived: false }, transaction });
    if (!invoice) throw httpError(404, "Invoice not found");
    if (options.fresh !== false) checkFresh(invoice, body, source);
    if (opened) await assertNoMoney(id, transaction);
    await invoice.update(
      { isArchived: true, archivedAt: new Date(), archivedBy: actor?.id || null, lastUpdatedBy: actor?.id || null },
      { transaction }
    );
    if (opened) {
      await event(transaction, actor, {
        action: "invoice.archived",
        invoiceId: id,
        vendorId: invoice.vendorId,
        before: { isArchived: false },
        after: { isArchived: true, source },
        reason: R.sanitizeString(body?.reason) || null,
      });
    }
    return { invoiceId: id };
  };

  const archive = (invoiceId, body, actor, options = {}) => inTransaction((transaction, moved) => archiveIn(transaction, moved, invoiceId, body, actor, options));

  const restore = async (invoiceId, body, actor, options = {}) => {
    const source = sourceOf(options);
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id");
    return inTransaction(async (transaction) => {
      const opened = await openFor(source, transaction);
      const invoice = await InvoiceTrackerInvoice.findOne({ where: { id, isArchived: true }, transaction });
      if (!invoice) throw httpError(404, "Archived invoice not found");
      checkFresh(invoice, body, source);
      const duplicate = await rules.findDuplicateInvoice({
        vendorId: invoice.vendorId || null,
        vendorName: invoice.vendorName,
        invoiceNumber: invoice.invoiceNumber,
        excludeId: invoice.id,
        transaction,
      });
      if (duplicate) {
        throw httpError(
          409,
          "Cannot restore because an active invoice with this vendor and invoice number already exists",
          opened ? "duplicate_invoice" : undefined
        );
      }
      await invoice.update({ isArchived: false, archivedAt: null, archivedBy: null, lastUpdatedBy: actor?.id || null }, { transaction });
      if (opened) {
        await event(transaction, actor, {
          action: "invoice.restored",
          invoiceId: id,
          vendorId: invoice.vendorId,
          before: { isArchived: true },
          after: { isArchived: false, source },
        });
      }
      return { invoiceId: id };
    });
  };

  // ---------------------------------------------------------------- Release 5.2: "Checked, with a reason"

  /**
   * TT-5, TT-6: the reviewer leaves a difference between the bill and the items as it is. Only while the alert is open
   * (received and checked, they differ, not checked yet), and only for the amounts the reviewer saw (`billCents`,
   * `itemsCents`, when sent): a change made meanwhile is refused (409 totals_changed) so nobody checks what they
   * didn't see. The check is kept with who, when and why; nothing else changes.
   */
  const checkTotals = async (invoiceId, body, actor) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid invoice id");
    const reason = R.sanitizeString(body?.reason);
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
      throw Object.assign(httpError(400, `Say why the difference stays (${REASON_MIN} to ${REASON_MAX} characters).`, "reason_required"), { field: "reason" });
    }
    return inTransaction(async (transaction) => {
      await openFor("purchasing", transaction);
      const invoice = await InvoiceTrackerInvoice.findOne({ where: { id }, transaction, lock: transaction.LOCK.UPDATE });
      if (!invoice) throw httpError(404, "Invoice not found");
      const v = await bt.billTotalView(sequelize, id, { transaction });
      if (!v || v.billCents === null) throw httpError(409, "This invoice has no bill total to compare its items with.", "no_bill_total");
      const sentBill = body?.billCents === undefined ? v.billCents : Number(body.billCents);
      const sentItems = body?.itemsCents === undefined ? v.itemsCents : Number(body.itemsCents);
      if (sentBill !== v.billCents || sentItems !== v.itemsCents) {
        const e = httpError(409, "The totals changed since you opened this invoice. Look at them again before checking.", "totals_changed");
        e.details = { billCents: v.billCents, itemsCents: v.itemsCents };
        throw e;
      }
      if (v.state !== "to_check") {
        const why = {
          matches: "The items add up to the bill's total now: there is nothing to check.",
          checked: "This difference is already checked.",
          items_to_add: "The shipment isn't received and checked yet: the items may still be added.",
          items_over: "The shipment isn't received and checked yet: the items may still change.",
        }[v.state];
        throw httpError(409, why || "There is nothing to check.", "nothing_to_check");
      }
      const dollars = (c) => (c / 100).toFixed(2);
      await q(
        "INSERT INTO invoiceTotalChecks (invoiceId, billTotal, itemsTotal, reason, checkedBy) VALUES (:id, :bill, :items, :reason, :by)",
        { id, bill: dollars(v.billCents), items: dollars(v.itemsCents), reason, by: actor?.id || null },
        transaction
      );
      await event(transaction, actor, {
        action: "invoice.totals_checked",
        invoiceId: id,
        vendorId: invoice.vendorId,
        before: null,
        after: { billTotal: dollars(v.billCents), itemsTotal: dollars(v.itemsCents), difference: dollars(v.itemsCents - v.billCents) },
        reason,
      });
      return { invoiceId: id };
    });
  };

  // ---------------------------------------------------------------- the Invoice Tracker's "Add vendor"

  /**
   * The Invoice Tracker's Add vendor. Before the opening: the same name returns that vendor, else a new one is made.
   * After: a vendor's name or alias returns that vendor; a new name goes through VendorService's duplicate check
   * (similar names: 409 possible_duplicate until `confirmNotDuplicate`). Returns { vendor, created }.
   */
  const trackerVendor = async ({ name, confirmNotDuplicate = false }, actor) => {
    const displayName = R.sanitizeString(name).replace(/\s+/g, " ");
    const normalizedName = R.normalizeVendorName(name);
    if (!normalizedName) throw httpError(400, "Vendor name is required");
    if (displayName.length > R.MAX_VENDOR_NAME_LENGTH) throw httpError(400, "Vendor name is too long");
    return inTransaction(async (transaction) => {
      const opened = await isOpen(transaction);
      if (!opened) {
        const existing = await InvoiceTrackerVendor.findOne({ where: { normalizedName }, transaction });
        if (existing) return { vendor: existing, created: false };
        const vendor = await InvoiceTrackerVendor.create(
          { name: displayName, normalizedName, createdBy: actor?.id || null, lastUpdatedBy: actor?.id || null },
          { transaction }
        );
        return { vendor, created: true };
      }
      const found = await vendorService.findDuplicates(displayName, { transaction });
      if (found.exact) return { vendor: await InvoiceTrackerVendor.findByPk(found.exact.id, { transaction }), created: false };
      const { vendor } = await vendorService.createWithin({ name: displayName, confirmNotDuplicate }, actor, transaction);
      return { vendor: await InvoiceTrackerVendor.findByPk(vendor.id, { transaction }), created: true };
    });
  };

  // ---------------------------------------------------------------- reads for Purchasing's form

  /** The invoice as Purchasing's form edits it, money in cents. Null when there is no such invoice. */
  const view = async (invoiceId, { transaction = null } = {}) => {
    const invoice = await InvoiceTrackerInvoice.findByPk(Number(invoiceId), { transaction });
    if (!invoice) return null;
    const items = await InvoiceTrackerInvoiceItem.findAll({ where: { invoiceId: invoice.id }, order: [["id", "ASC"]], raw: true, transaction });
    const [vendor] = invoice.vendorId
      ? await q("SELECT id, name, status FROM invoiceTrackerVendors WHERE id = :id", { id: invoice.vendorId }, transaction)
      : [null];
    const receivingStarted = invoice.inboundStatus !== "pending";
    const lines = items.map((i) => ({
      sku: i.sku,
      itemName: i.itemName,
      quantity: Number(i.quantity),
      unitPriceCents: toCents(i.unitPrice),
      lineTotalCents: toCents(i.unitPrice) * Number(i.quantity),
      addedLater: Boolean(i.addedRetroactively),
    }));
    const itemsCents = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
    const shippingCents = toCents(invoice.shippingAmount);
    const miscellaneousCents = toCents(invoice.miscellaneousAmount);
    return {
      id: invoice.id,
      vendorId: invoice.vendorId,
      vendorName: vendor ? vendor.name : invoice.vendorName,
      vendorStatus: vendor ? vendor.status : null,
      invoiceNumber: invoice.invoiceNumber,
      orderDate: invoice.orderDate || null,
      shipmentStatus: invoice.shipmentStatus,
      itemCheckStatus: invoice.itemCheckStatus,
      inboundStatus: invoice.inboundStatus,
      receivingStarted,
      receivedDate: invoice.receivedDate || null,
      trackingInfo: invoice.trackingInfo || null,
      notes: invoice.notes || null,
      shippingCents,
      miscellaneousCents,
      itemsCents,
      // What the items add up to, with shipping and miscellaneous. Release 5.2: billTotalCents, the bill's total typed
      // for the invoice (null when none was typed), is what the invoice is for when there is one.
      totalCents: itemsCents + shippingCents + miscellaneousCents,
      billTotalCents: await billOf(invoice.id, null),
      typedDueDate: invoice.paymentDueBy || null,
      isArchived: Boolean(invoice.isArchived),
      archivedAt: invoice.archivedAt || null,
      updatedAt: invoice.updatedAt,
      // R4-4: what can't change once receiving has started.
      lockedFields: receivingStarted ? Object.keys(LOCKED_LABELS) : [],
      lines,
    };
  };

  /**
   * Archived invoices, newest first, for Purchasing's Restore list. Release 5.1: while old data is hidden, archived
   * invoices entered before the cut-off are left out too (a search says how many it hid); `old` marks them otherwise.
   * Dec 17: removed shipping invoices are in the Shipping tab, not here.
   */
  const listArchived = async ({ search = "", limit = 200 } = {}, { scope = od.SHOW_ALL } = {}) => {
    const s = R.sanitizeString(search);
    const from = `FROM invoiceTrackerInvoices i
         LEFT JOIN invoiceTrackerVendors v ON v.id = i.vendorId
         LEFT JOIN Users u ON u.id = i.archivedBy
        WHERE i.isArchived = 1 AND NOT ${shippingReads.isShippingBillSql("i")} ${s ? "AND (i.invoiceNumber LIKE :like OR i.vendorName LIKE :like OR v.name LIKE :like)" : ""}`;
    const r = {
      ...od.params(scope),
      like: `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      limit: Math.min(500, Math.max(1, Number(limit) || 200)),
    };
    let hiddenOld = 0;
    if (scope.hideOld && s) {
      const [{ n }] = await q(`SELECT COUNT(*) AS n ${from} AND NOT (${od.newInvoice("i")})`, r);
      hiddenOld = Number(n);
    }
    const rows = await q(
      `SELECT i.id, i.vendorId, COALESCE(v.name, i.vendorName) AS vendorName, i.invoiceNumber,
              DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, i.archivedAt, i.updatedAt,
              COALESCE(u.name, u.username) AS archivedByName, ${od.oldInvoiceColumn("i", scope)} AS isOld
         ${from}${od.andIf(scope, od.newInvoice("i"))}
        ORDER BY i.archivedAt DESC, i.id DESC
        LIMIT :limit`,
      r
    );
    return {
      items: rows.map(({ isOld, ...row }) => ({
        ...row,
        id: Number(row.id),
        vendorId: row.vendorId ? Number(row.vendorId) : null,
        ...(scope.beforeSql ? { old: Number(isOld) === 1 } : {}),
      })),
      ...(scope.hideOld ? { hiddenOld } : {}),
    };
  };

  // The shared rules: the pure helpers and the ones on the legacy models (items, vendor, duplicates, receiving rows).
  const { createInvoiceRules, ...pure } = R;
  const billTotalView = (invoiceId) => bt.billTotalView(sequelize, invoiceId);
  return { isOpen, createIn, archiveIn, create, edit, archive, restore, trackerVendor, moneyOn, view, listArchived, checkTotals, billTotalView, rules: { ...pure, ...rules } };
};

module.exports = { createInvoiceService, paymentFieldsChanged, OPEN_WRITE_TYPE };
