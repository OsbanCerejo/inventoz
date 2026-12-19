"use strict";

// Routes of Corrections (Release 5.3), mounted at /api/purchasing/corrections by http/router.js. Every route needs the
// "corrections" area to be on for the user AND the user to be an admin (decision SC-2): the area can't be given to
// anyone else (featureFlagService refuses any other audience), and this router checks the role again on every request.
// Reads and the preview need the area readable; a correction needs it writable and a request key (Idempotency-Key
// header or requestId).
const express = require("express");
const { guard } = require("../shared/access");
const { httpError } = require("../shared/db");
const { createLedger } = require("../ledger/public");
const { createCorrectionService } = require("./CorrectionService");

const createCorrectionsRouter = ({
  featureFlags,
  sequelize,
  authority = null,
  corrections = createCorrectionService({ sequelize, ledger: createLedger({ sequelize, authority }) }),
}) => {
  const router = express.Router();
  const adminsOnly = (req, res, next) =>
    req.user?.role === "admin" ? next() : res.status(403).json({ error: "Corrections are for admins only.", code: "admins_only" });
  const read = [guard(featureFlags, { area: "corrections", need: "read" }), adminsOnly];
  const write = [guard(featureFlags, { area: "corrections", need: "write" }), adminsOnly];
  const wrap = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      next(error);
    }
  };
  const bodyOf = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
  const idParam = (req) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id.", "bad_id");
    return n;
  };

  router.get("/invoices", read, wrap((req) => corrections.findInvoices({ q: req.query.q, vendorId: req.query.vendorId })));
  router.get("/invoices/:id", read, wrap((req) => corrections.invoiceLines(idParam(req))));
  router.get("/recent", read, wrap((req) => corrections.recent({ invoiceId: req.query.invoiceId, limit: req.query.limit })));
  router.post("/preview", read, wrap((req) => corrections.preview(bodyOf(req), req.user)));
  router.post(
    "/",
    write,
    wrap((req) => corrections.correct(bodyOf(req), req.user, req.get("Idempotency-Key") || bodyOf(req).requestId || null))
  );

  return router;
};

module.exports = { createCorrectionsRouter };
