"use strict";
// /api/opex. Every route: signed in (auth), schema current (503 until migrated), and on the Operating Expenses access
// list (403 otherwise, admins included). Changes need the edit level; access and the records start need the owner.
// Amounts in requests are decimal text ("1234.56"); amounts in responses are integer cents.

const express = require("express");
const { auth } = require("../../middleware/auth");
const schemaGuard = require("../../core/schema/schemaGuard");
const { createAccessGuard } = require("./access");
const { createOpexService } = require("./service");

const createRouter = ({ sequelize }) => {
  const router = express.Router();
  const guard = createAccessGuard({ sequelize });
  const svc = createOpexService({ sequelize });
  const view = guard.require("view");
  const edit = guard.require("edit");
  const owner = guard.require("owner");

  router.use(auth);
  router.use(schemaGuard.requireCurrentSchema);
  // Nothing here may be cached by a browser or proxy: it is private money data.
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const handle = (fn) => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error("opex error", req.method, req.path, error);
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

  router.get("/me", view, handle(async (req) => {
    const ctx = await svc.context();
    return { level: req.opex.level, canEdit: req.opex.canEdit, isOwner: req.opex.isOwner, today: ctx.today, currentMonth: ctx.currentMonth, recordsStart: ctx.recordsStart };
  }));

  router.get("/overview", view, handle((req) => svc.overview({ month: req.query.month, userId: uid(req) })));
  router.get("/compare", view, handle((req) => svc.compare({ from: req.query.from, to: req.query.to, month: req.query.month })));
  router.get("/occurrences", view, handle((req) => svc.occurrences(req.query)));
  router.get("/expenses", view, handle((req) => svc.listExpenses(req.query)));
  router.get("/expenses/:id", view, handle((req) => svc.expenseDetail(req.params.id)));
  router.get("/suggestions", view, handle((req) => svc.suggestions(req.query)));
  router.get("/budgets", view, handle((req) => svc.budgets(req.query)));
  router.get("/settings", view, handle((req) => svc.settings(req.opex)));
  router.get("/history", view, handle((req) => svc.history(req.query)));

  router.post("/expenses", edit, handle((req) => svc.createExpense({ requestId: rid(req), input: req.body?.expense, userId: uid(req) })));
  router.post("/expenses/:id/preview", edit, handle((req) => svc.previewChange({ expenseId: req.params.id, change: req.body?.change })));
  router.post("/expenses/:id/changes", edit, handle((req) =>
    svc.changeExpense({ requestId: rid(req), expenseId: req.params.id, rowVersion: req.body?.rowVersion, change: req.body?.change, reason: req.body?.reason, userId: uid(req) })
  ));

  router.post("/categories", edit, handle((req) => svc.createCategory({ requestId: rid(req), name: req.body?.name, userId: uid(req) })));
  router.patch("/categories/:id", edit, handle((req) =>
    svc.updateCategory({ requestId: rid(req), id: Number(req.params.id), rowVersion: req.body?.rowVersion, name: req.body?.name, archived: req.body?.archived, sortOrder: req.body?.sortOrder, userId: uid(req) })
  ));
  router.post("/categories/:id/move-expenses", edit, handle((req) =>
    svc.moveCategoryExpenses({ requestId: rid(req), fromCategoryId: req.params.id, toCategoryId: req.body?.toCategoryId, userId: uid(req) })
  ));

  router.put("/budgets", edit, handle((req) =>
    svc.setBudget({ requestId: rid(req), categoryId: req.body?.categoryId, month: req.body?.month, amount: req.body?.amount, scope: req.body?.scope, reason: req.body?.reason, userId: uid(req) })
  ));

  router.put("/settings/alerts", edit, handle((req) => svc.setAlerts({ requestId: rid(req), alerts: req.body?.alerts, rowVersion: req.body?.rowVersion, userId: uid(req) })));
  router.post("/alerts/dismiss", view, handle((req) => svc.dismissAlert({ key: req.body?.key, fingerprint: req.body?.fingerprint, userId: uid(req) })));

  router.put("/settings/records-start", owner, handle((req) =>
    svc.setRecordsStart({ requestId: rid(req), month: req.body?.month, reason: req.body?.reason, rowVersion: req.body?.rowVersion, userId: uid(req) })
  ));
  router.get("/access", owner, handle(() => svc.accessList()));
  router.put("/access/:userId", owner, handle((req) => svc.grantAccess({ requestId: rid(req), targetUserId: req.params.userId, level: req.body?.level, userId: uid(req) })));
  router.delete("/access/:userId", owner, handle((req) => svc.revokeAccess({ requestId: rid(req), targetUserId: req.params.userId, userId: uid(req) })));

  router.use((req, res) => res.status(404).json({ error: "Not found.", code: "not_found" }));
  return router;
};

module.exports = { createRouter };
