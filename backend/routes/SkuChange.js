"use strict";

// /sku-changes: change a SKU everywhere (docs/sku-change/SKU-CHANGE-PLAN.md). The owner only (decisions SK-1 and SK-4):
// the list of past changes is the one place that still knows an old SKU. Every route: signed in as the owner, schema
// current (503 until the database change is applied).

const express = require("express");
const router = express.Router();
const db = require("../models");
const { auth, requireRecentMfa } = require("../middleware/auth");
const schemaGuard = require("../core/schema/schemaGuard");
const sideEffects = require("../core/runtime/sideEffectGuard");
const { createSkuChange } = require("../modules/skuChange");

const { service, followUp } = createSkuChange({
  sequelize: db.sequelize,
  searchDb: require("../utils/reportsDb"),
  jobs: sideEffects.status().jobs,
  onChanged: () => {
    const { clearCache } = require("./tiktokAnalytics");
    if (clearCache) clearCache();
  },
});

router.use(auth);
router.use((req, res, next) => {
  if (!(req.security && req.security.isOwner)) return res.status(403).json({ error: "Only the owner can change SKUs.", code: "owner_only" });
  return next();
});
router.use(schemaGuard.requireCurrentSchema);
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error("sku change error", req.method, req.originalUrl, error.message, error.sql ? error.sql.slice(0, 200) : "");
    res.status(status).json({
      error: status >= 500 ? "Something went wrong. Nothing was changed." : error.message,
      code: error.code && status < 500 ? error.code : "server_error",
      field: error.field,
      details: error.details,
    });
  }
};

router.get("/", handle(() => service.recent()));
router.post("/check", handle((req) => service.check(req.body || {})));
router.post("/preview", handle((req) => service.preview(req.body || {})));
router.get("/:id/left", handle((req) => service.left(req.params.id)));
// Like other sensitive changes: a recent second step, when the owner uses two-step sign-in.
router.post("/", requireRecentMfa, handle((req) => service.change(req.body || {}, req.user, req.body?.requestId || req.get("Idempotency-Key"))));

module.exports = router;
module.exports.followUp = followUp;
