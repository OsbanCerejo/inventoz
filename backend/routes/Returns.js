"use strict";

// /returns: customer returns coming back into the warehouse (docs/returns/RETURNS-PLAN.md). Every route: signed in,
// schema current (503 until the database change is applied).
//
// Today's ticks (Users page, "Returns"):
//   returns.view    see returns, search them, the hold shelf (read only)
//   returns.create  receive: scan packages, add items and conditions; sealed items go straight back into stock
//   returns.edit    decide: the hold shelf's decisions, undo, reopen a finished return
// The screens every one of them uses (the lists, a return's page) accept any of the three, so a receiver can work
// without also needing "view". For people switched over to the new rules, each route's rule decides instead
// (core/access/routePolicies.js).

const express = require("express");
const router = express.Router();
const db = require("../models");
const { auth } = require("../middleware/auth");
const { checkPermission } = require("../middleware/permissions");
const { decidedByNewRules } = require("../core/access/enforce");
const PermissionService = require("../Services/PermissionService");
const schemaGuard = require("../core/schema/schemaGuard");
const { createReturnsService } = require("../modules/returns");

const svc = createReturnsService({ sequelize: db.sequelize });

router.use(auth);
router.use(schemaGuard.requireCurrentSchema);
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

/** Any one of these Returns ticks (admins pass, as with every tick). */
const anyReturnsTick = (...actions) => async (req, res, next) => {
  try {
    if (decidedByNewRules(req)) return next();
    for (const action of actions) {
      // eslint-disable-next-line no-await-in-loop
      if (await PermissionService.hasResourceAction(req.user, "returns", action)) return next();
    }
    return res.status(403).json({ error: "You don't have access to Returns.", code: "forbidden" });
  } catch (error) {
    console.error("returns permission check error", error);
    return res.status(500).json({ error: "Internal server error during permission check" });
  }
};
const anyReturns = anyReturnsTick("view", "create", "edit");
const receiveOrDecide = anyReturnsTick("create", "edit");

const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error("returns error", req.method, req.originalUrl, error);
    res.status(status).json({
      error: status >= 500 ? "Something went wrong. Nothing was saved." : error.message,
      code: error.code || (status >= 500 ? "server_error" : "error"),
      field: error.field,
      details: error.details,
    });
  }
};
const uid = (req) => req.user.id;
const rid = (req) => req.body?.requestId || req.get("Idempotency-Key");

/** What this person may do on the Returns screens (the server checks every action again). */
const abilities = async (req) => {
  const has = (action) => PermissionService.hasResourceAction(req.user, "returns", action);
  const [view, receive, decide] = await Promise.all([has("view"), has("create"), has("edit")]);
  return { view: view || receive || decide, receive, decide };
};

router.get("/meta", anyReturns, handle(async (req) => ({ ...svc.meta(), can: await abilities(req) })));
router.get("/summary", anyReturns, handle(() => svc.summary()));
router.get("/hold-shelf", anyReturns, handle(() => svc.holdShelf()));
router.get("/products", receiveOrDecide, handle((req) => svc.products(req.query)));
router.get("/", anyReturns, handle((req) => svc.list(req.query)));
router.get("/:id", anyReturns, handle((req) => svc.detail(req.params.id)));

router.post("/scan", checkPermission("returns", "create"), handle((req) => svc.scan({ trackingNumber: req.body?.trackingNumber })));
router.post("/", checkPermission("returns", "create"), handle((req) => svc.create({ requestId: rid(req), input: req.body?.return || {}, userId: uid(req) })));
router.patch("/:id", receiveOrDecide, handle((req) => svc.update({ requestId: rid(req), id: req.params.id, input: req.body?.return || {}, userId: uid(req) })));
router.post("/:id/open", checkPermission("returns", "create"), handle((req) => svc.open({ requestId: rid(req), id: req.params.id, userId: uid(req) })));
router.post("/:id/items", checkPermission("returns", "create"), handle((req) => svc.addItem({ requestId: rid(req), id: req.params.id, input: req.body?.item || {}, userId: uid(req) })));
router.delete("/:id/items/:itemId", checkPermission("returns", "create"), handle((req) =>
  svc.removeItem({ requestId: rid(req), id: req.params.id, itemId: req.params.itemId, userId: uid(req) })
));
router.post("/:id/finish", checkPermission("returns", "create"), handle((req) => svc.finish({ requestId: rid(req), id: req.params.id, userId: uid(req) })));
router.post("/:id/reopen", checkPermission("returns", "edit"), handle((req) => svc.reopen({ requestId: rid(req), id: req.params.id, userId: uid(req) })));
router.post("/items/:itemId/decide", checkPermission("returns", "edit"), handle((req) =>
  svc.decide({ requestId: rid(req), itemId: req.params.itemId, input: req.body?.decision || {}, userId: uid(req) })
));
router.post("/items/:itemId/undo", checkPermission("returns", "edit"), handle((req) =>
  svc.undo({ requestId: rid(req), itemId: req.params.itemId, input: { reason: req.body?.reason }, userId: uid(req) })
));

module.exports = router;
