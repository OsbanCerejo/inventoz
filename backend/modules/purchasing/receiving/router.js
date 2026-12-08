"use strict";

// Routes of the receiving package, mounted at /api/purchasing/receiving by http/router.js. Owned by the receiving
// work package.
//
// Items added later (decision R2-5): an invoice's items added with the Invoice Tracker's retroactive button are
// received without stock. The invoice page in Purchasing lists them, and stock can be added for received ones.
// Adding stock needs the permission employees receive with today (invoiceTracker.edit). It is a write the Invoice
// Tracker never makes (it can't add stock to a row after receipt), so no authority transfer is involved; it goes
// through the receiving service, which also performs every Invoice Tracker receipt. These two routes stay in the
// invoices area, where the invoice page shows them.
//
// Release 5: receiving in Purchasing (the "receiving" area). Every route needs receiving.receive ("Receiving: receive
// invoices in Purchasing", given to nobody at first: admins only, decision R5-2). Reads work as soon as the area is on;
// every write goes through ReceivingService with source "purchasing", which refuses it (409 receiving_not_open) until
// scripts/purchasing/open-receiving.js has moved receiving to the service. Unit prices and values only with
// costs.view (R5-3). Adding items found later also needs invoices.edit (it changes the invoice's lines).
// Each write answers with the invoice's receiving view, read after the commit, so the screen never shows stale lines.
const express = require("express");
const { guard, can } = require("../shared/access");
const { httpError } = require("../shared/db");
const { toDecimal } = require("../shared/money");
const { createReceivingService } = require("./ReceivingService");
const { createReceivingQueries } = require("./queries");
const { SHOW_ALL, describeScope } = require("../flags/oldDataSetting");

const SOURCE = "purchasing";

// The service keeps the Invoice Tracker's wording for both screens; Purchasing's own screen says it plainly.
const FRIENDLY = {
  bad_quantity: "Enter the quantity that arrived: a whole number, 0 or more.",
  reason_required: "The count differs from the invoice: choose a reason.",
  row_not_found: "That line isn't on this invoice any more. Reload the page.",
  already_inbounded: "That line was already received. Reload the page.",
  invalid_id: "Invalid id.",
};
const friendly = (error) => {
  if (error && FRIENDLY[error.code] && error.status && error.status < 500) error.message = FRIENDLY[error.code];
  return error;
};

// Release 5.1: the lists and Differences follow "Show old data"; every answer says whether old data is hidden.
const createReceivingRouter = ({ featureFlags, sequelize, oldData = null }) => {
  const router = express.Router();
  const receiving = createReceivingService({ sequelize });
  const queries = createReceivingQueries({ sequelize });
  const g = (area, need, resource, action) => guard(featureFlags, { area, need, resource, action });
  const wrap = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      next(friendly(error));
    }
  };
  const idParam = (req, name = "id") => {
    const n = Number(req.params[name]);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id.", "bad_id");
    return n;
  };
  const bodyOf = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
  const requestIdOf = (req) => req.get("Idempotency-Key") || bodyOf(req).requestId || null;
  const seesCosts = (req) => can(req.user, "costs", "view");
  const scopeOf = async () => (oldData ? oldData.scope() : SHOW_ALL);

  /** What this person may do on the receiving screens. Display only: every write is checked again. */
  const access = async (req) => {
    const [open, canSeeCosts, canEditInvoices] = await Promise.all([receiving.isOpen(), seesCosts(req), can(req.user, "invoices", "edit")]);
    return { open, canReceive: open, canSeeCosts, canAddItems: open && canEditInvoices };
  };
  const view = async (req, id, result = undefined) => {
    const [a, scope] = await Promise.all([access(req), scopeOf()]);
    const v = await queries.invoiceView(id, { includeUnitPrices: a.canSeeCosts, scope });
    return { ...v, access: a, oldData: describeScope(scope), ...(result === undefined ? {} : { result }) };
  };

  // ---------------------------------------------------------------------------------------------------------
  // Items added later (Release 2, invoices area).
  // ---------------------------------------------------------------------------------------------------------

  router.get(
    "/invoices/:id/later-items",
    g("invoices", "read", "payments", "view"),
    wrap(async (req) => receiving.laterItems(idParam(req), { includeUnitPrices: await seesCosts(req) }))
  );
  router.post(
    "/invoices/:id/later-items/add-stock",
    g("invoices", "write", "invoiceTracker", "edit"),
    wrap((req) =>
      receiving.addStockForLaterItems({ invoiceId: idParam(req), rowIds: bodyOf(req).rowIds, actor: req.user, requestId: requestIdOf(req) })
    )
  );

  // ---------------------------------------------------------------------------------------------------------
  // Release 5: receiving in Purchasing (receiving area).
  // ---------------------------------------------------------------------------------------------------------

  const read = g("receiving", "read", "receiving", "receive");
  const write = g("receiving", "write", "receiving", "receive");

  router.get("/status", read, wrap(access));

  router.get(
    "/invoices",
    read,
    wrap(async (req) => {
      const scope = await scopeOf();
      const out = await queries.listInvoices(
        {
          status: req.query.status,
          q: req.query.q,
          vendorId: req.query.vendorId,
          page: req.query.page,
          pageSize: req.query.pageSize,
        },
        { scope }
      );
      return { ...out, oldData: describeScope(scope) };
    })
  );

  router.get(
    "/differences",
    read,
    wrap(async (req) => {
      const scope = await scopeOf();
      const out = await queries.differences(
        {
          vendorId: req.query.vendorId,
          reason: req.query.reason,
          from: req.query.from,
          to: req.query.to,
          page: req.query.page,
          pageSize: req.query.pageSize,
        },
        { includeUnitPrices: await seesCosts(req), scope }
      );
      return { ...out, oldData: describeScope(scope) };
    })
  );

  router.get("/invoices/:id", read, wrap((req) => view(req, idParam(req))));

  // Start receiving: add to stock (recordOnly false) or record only (true). Changes nothing once a line is received.
  router.post(
    "/invoices/:id/start",
    write,
    wrap(async (req) => {
      const id = idParam(req);
      const result = await receiving.startReceiving({ invoiceId: id, recordOnly: bodyOf(req).recordOnly, actor: req.user, source: SOURCE });
      return view(req, id, result);
    })
  );

  // Count one line: { countedQty, reason } (a reason only when the count differs from the invoice).
  router.post(
    "/invoices/:id/lines/:rowId/count",
    write,
    wrap(async (req) => {
      const id = idParam(req);
      const body = bodyOf(req);
      const qty = body.countedQty;
      const result = await receiving.countLine({
        invoiceId: id,
        rowId: idParam(req, "rowId"),
        // The service takes any whole number; a blank or a decimal is refused here with the same code.
        actualQty: qty === "" || qty === null || qty === undefined || typeof qty === "boolean" ? NaN : qty,
        mismatchReason: body.reason,
        actor: req.user,
        source: SOURCE,
      });
      return view(req, id, result);
    })
  );

  // Verify all: the lines not counted yet at the invoiced quantity (R5-4: counted lines keep their count).
  router.post(
    "/invoices/:id/verify-all",
    write,
    wrap(async (req) => {
      const id = idParam(req);
      const result = await receiving.verifyAllLines({ invoiceId: id, actor: req.user, source: SOURCE });
      return view(req, id, result);
    })
  );

  // Receive counted lines: { rowIds } with a request key (Idempotency-Key header or requestId). A repeat answers with
  // the first receipt instead of receiving twice.
  router.post(
    "/invoices/:id/receive",
    write,
    wrap(async (req) => {
      const id = idParam(req);
      const result = await receiving.submitInboundRows({
        invoiceId: id,
        rowIds: bodyOf(req).rowIds,
        actor: req.user,
        requestId: requestIdOf(req),
        source: SOURCE,
      });
      return view(req, id, result);
    })
  );

  // Items found later that weren't on the invoice: { items: [{ sku, quantity, unitPriceCents }], requestId }. They
  // become invoice lines marked added later, each with a receiving line, received without stock (R5-5).
  router.post(
    "/invoices/:id/items-later",
    write,
    wrap(async (req) => {
      if (!(await can(req.user, "invoices", "edit"))) {
        throw Object.assign(httpError(403, "You don't have permission for this.", "forbidden"), { details: { permission: "invoices.edit" } });
      }
      const id = idParam(req);
      const raw = bodyOf(req).items;
      if (!Array.isArray(raw) || !raw.length) throw Object.assign(httpError(400, "Add at least one item.", "no_items"), { field: "items" });
      if (raw.length > 100) throw Object.assign(httpError(400, "At most 100 items at a time.", "too_many_items"), { field: "items" });
      const items = raw.map((it, i) => {
        const sku = typeof it?.sku === "string" ? it.sku.trim() : "";
        if (!sku) throw Object.assign(httpError(400, `Item ${i + 1} needs a SKU.`, "sku_required"), { field: `items.${i}.sku` });
        const cents = it?.unitPriceCents;
        if (!Number.isSafeInteger(cents) || cents < 0) {
          throw Object.assign(httpError(400, `Enter the unit price of ${sku} (0 or more).`, "bad_unit_price"), { field: `items.${i}.unitPriceCents` });
        }
        return { sku, quantity: it?.quantity, unitPrice: toDecimal(cents) };
      });
      const result = await receiving.addItemsLater({ invoiceId: id, items, actor: req.user, requestId: requestIdOf(req), source: SOURCE });
      return view(req, id, result);
    })
  );

  return router;
};

module.exports = { createReceivingRouter };
