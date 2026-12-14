"use strict";

// /api/access: the owner's Access review page and shadow mode (checkpoint 2). Only the owner account, and every change
// needs a recent second step when the owner uses two-step sign-in (as other access changes do). Everything saved here
// is a draft: today's access system keeps deciding every request until checkpoint 3.

const express = require("express");
const { auth, requireRecentMfa } = require("../../middleware/auth");
const { getClientIp } = require("../../utils/requestContext");

const createAccessRouter = ({ store, service, shadow, report, audit }) => {
  const router = express.Router();

  router.use(auth);
  router.use((req, res, next) => {
    if (!(req.security && req.security.isOwner)) {
      return res.status(403).json({ error: "Only the owner can open the access review.", code: "owner_only" });
    }
    return next();
  });
  router.use(async (req, res, next) => {
    try {
      if (await store.tablesReady()) return next();
      return res.status(503).json({ error: "The access review tables aren't there yet. Run the migrations first.", code: "access_tables_missing" });
    } catch (error) {
      return next(error);
    }
  });

  const actor = (req) => ({ userId: Number(req.user.id), sessionId: req.sessionId || null, ip: req.authIp || getClientIp(req) || null });
  const read = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      next(error);
    }
  };
  const write = (fn) => [requireRecentMfa, read(fn)];

  router.get("/overview", read(() => service.overview()));
  router.get("/people", read(async () => (await service.overview()).people));
  router.get("/people/:id", read((req) => service.person(req.params.id)));
  router.post("/people/:id/roles", ...write((req) => service.assignRole(actor(req), req.params.id, req.body || {})));
  router.delete("/people/:id/roles/:assignmentId", ...write((req) => service.removeRole(actor(req), req.params.id, req.params.assignmentId, req.body || {})));
  router.post("/people/:id/exceptions", ...write((req) => service.addException(actor(req), req.params.id, req.body || {})));
  router.delete("/people/:id/exceptions/:exceptionId", ...write((req) => service.revokeException(actor(req), req.params.id, req.params.exceptionId, req.body || {})));
  router.post("/people/:id/decisions", ...write((req) => service.decide(actor(req), req.params.id, req.body || {})));
  router.get("/roles", read(() => service.roles()));
  router.post("/roles", ...write((req) => service.createRole(actor(req), req.body || {})));
  router.put("/roles/:id", ...write((req) => service.updateRole(actor(req), req.params.id, req.body || {})));
  router.get("/catalog", read(() => service.catalog()));

  router.get("/shadow", read((req) => report.report({ days: req.query.days, app: req.app })));
  // Turning shadow mode off never needs anything but the owner's session: it must always be possible at once.
  const recentWhenTurningOn = (req, res, next) => (req.body && req.body.on === true ? requireRecentMfa(req, res, next) : next());
  router.put("/shadow", recentWhenTurningOn, async (req, res, next) => {
    try {
      const on = req.body && req.body.on === true;
      const reason = String((req.body && req.body.reason) || "").trim();
      if (on && reason.length < 3) return res.status(400).json({ error: "Write a short reason (at least 3 characters).", code: "reason_required" });
      const a = actor(req);
      await require("../../models").sequelize.transaction(async (t) => {
        await store.setSetting("shadowMode", on ? "on" : "off", a.userId, t);
        await audit.record(
          { event: on ? "access.shadow.on" : "access.shadow.off", actor: { userId: a.userId, sessionId: a.sessionId }, target: { type: "setting", id: "shadowMode" }, details: { on }, reason: reason || null, ip: a.ip },
          { transaction: t }
        );
      });
      await shadow.applySetting();
      // This process reports at once, so the page shows it as running straight away.
      if (on) await shadow.flush().catch(() => {});
      return res.json({ shadowMode: on ? "on" : "off", here: shadow.status() });
    } catch (error) {
      return next(error);
    }
  });

  // Errors: client mistakes carry their message and code; anything else is logged and answered generally.
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    if (error && error.status && error.status < 500) {
      return res.status(error.status).json({ error: error.message, code: error.code, permission: error.permission });
    }
    console.error("Access review:", error);
    return res.status(500).json({ error: "Something went wrong in the access review.", code: "server_error" });
  });

  return router;
};

module.exports = { createAccessRouter };
