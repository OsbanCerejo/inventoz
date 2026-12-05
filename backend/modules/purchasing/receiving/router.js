"use strict";

// Routes of the receiving package, mounted at /api/purchasing/receiving by http/router.js. Owned by the receiving
// work package.
//
// Items added later (decision R2-5): an invoice's items added with the Invoice Tracker's retroactive button are
// received without stock. The invoice page in Purchasing lists them, and stock can be added for received ones.
// Adding stock needs the permission employees receive with today (invoiceTracker.edit). It is a write the Invoice
// Tracker never makes (it can't add stock to a row after receipt), so no authority transfer is involved; it goes
// through the receiving service, which also performs every Invoice Tracker receipt.
const express = require("express");
const { guard, can } = require("../shared/access");
const { httpError } = require("../shared/db");
const { createReceivingService } = require("./ReceivingService");

const createReceivingRouter = ({ featureFlags, sequelize }) => {
  const router = express.Router();
  const receiving = createReceivingService({ sequelize });
  const g = (area, need, resource, action) => guard(featureFlags, { area, need, resource, action });
  const wrap = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      next(error);
    }
  };
  const idParam = (req) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id.", "bad_id");
    return n;
  };

  router.get(
    "/invoices/:id/later-items",
    g("invoices", "read", "payments", "view"),
    wrap(async (req) => receiving.laterItems(idParam(req), { includeUnitPrices: await can(req.user, "costs", "view") }))
  );
  router.post(
    "/invoices/:id/later-items/add-stock",
    g("invoices", "write", "invoiceTracker", "edit"),
    wrap((req) => {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      return receiving.addStockForLaterItems({
        invoiceId: idParam(req),
        rowIds: body.rowIds,
        actor: req.user,
        requestId: req.get("Idempotency-Key") || body.requestId,
      });
    })
  );

  return router;
};

module.exports = { createReceivingRouter };
