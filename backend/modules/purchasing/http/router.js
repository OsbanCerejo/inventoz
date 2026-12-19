"use strict";

// /api/purchasing. Every route requires a signed-in user and a current schema (schema guard).
// Feature routes are added per release, each wrapped in featureFlags.requireArea(area, "read" | "write").

const express = require("express");
const { auth, adminAuth } = require("../../../middleware/auth");
const schemaGuard = require("../../../core/schema/schemaGuard");
const { createVendorsRouter } = require("../vendors/router");
const { createLedgerRouter } = require("../ledger/router");
const { createReceivingRouter } = require("../receiving/router");
const { createDocumentsRouter } = require("../documents/router");
const { createInvoiceEntryRouter } = require("../invoices/router");
const { createCorrectionsRouter } = require("../corrections/router");
const fieldCipher = require("../../../core/crypto/fieldCipher");
const { createOldDataSetting, describeScope } = require("../flags/oldDataSetting");
const { createCreditBucketPreview } = require("../ledger/creditBucketPreview");
const { createLedger, createCreditLimitSwitch, createAgreementEdit } = require("../ledger/public");

const createRouter = ({ featureFlags, authority, sequelize, invoices = null, shipping = null, oldData = createOldDataSetting({ sequelize }) }) => {
  const router = express.Router();

  router.use(auth);
  router.use(schemaGuard.requireCurrentSchema);

  // What the menu may show. Display only: every request is checked again. Users who can see Purchasing also
  // learn which money writes have moved here (owner per write type only), so a form can say "still recorded
  // in the Invoice Tracker" up front instead of after a refusal.
  router.get("/features", async (req, res, next) => {
    try {
      const described = await featureFlags.describeForUser(req.user);
      if (!described.enabled) return res.json(described);
      const all = await authority.getAll();
      const writeAuthority = {};
      Object.values(all).forEach((a) => {
        writeAuthority[a.writeType] = a.owner;
      });
      // Release 5.1: whether old data (entered before the cut-off date) is hidden, for the screens' notes and tags.
      return res.json({ ...described, writeAuthority, oldData: describeScope(await oldData.scope()) });
    } catch (error) {
      return next(error);
    }
  });

  /** The latest settings change per flag, with its reason. Copies; never changes the cached flags. */
  const lastFlagChanges = async () => {
    const [rows] = await sequelize.query(
      `SELECT a.entityKey, a.reason, a.userId, a.createdAt
         FROM purchasingSettingsAudit a
         JOIN (SELECT entityKey, MAX(id) AS id FROM purchasingSettingsAudit WHERE entityType = 'flag' GROUP BY entityKey) last ON last.id = a.id`
    );
    return new Map(rows.map((r) => [r.entityKey, { reason: r.reason, userId: r.userId, at: r.createdAt ? new Date(r.createdAt).toISOString() : null }]));
  };


  // Settings for the owner: flags and write authority. Admin only, and deliberately not behind a flag,
  // so an area can always be turned back off.
  router.get("/settings/flags", adminAuth, async (req, res, next) => {
    try {
      const [flags, writeAuthority, last, old] = await Promise.all([featureFlags.getFlags(), authority.getAll(), lastFlagChanges(), oldData.describe()]);
      const withLast = Object.fromEntries(Object.entries(flags).map(([k, f]) => [k, { ...f, lastChange: last.get(k) || null }]));
      // encryption: a yes/no only, never anything about the key itself.
      res.json({
        flags: withLast,
        writeAuthority,
        oldData: old,
        environment: { ...featureFlags.environment(), encryption: { available: fieldCipher.isAvailable() } },
      });
    } catch (error) {
      next(error);
    }
  });

  router.put("/settings/flags/:area", adminAuth, async (req, res, next) => {
    try {
      const { mode, audience, namedUserIds, reason } = req.body || {};
      res.json(await featureFlags.setFlag(req.params.area, { mode, audience, namedUserIds, reason }, req.user));
    } catch (error) {
      next(error);
    }
  });

  // "Show old data" (Release 5.1): one system-wide switch, admin only, with a reason, in the settings history.
  router.put("/settings/old-data", adminAuth, async (req, res, next) => {
    try {
      const { show, reason } = req.body || {};
      res.json(await oldData.set({ show, reason }, req.user));
    } catch (error) {
      next(error);
    }
  });

  // The credit-limit preview (CREDIT-BUCKET-PLAN.md, Part A): what the bucket rule would change if it were switched on.
  // Admin only, like the rest of Settings. Read only: nothing is changed.
  const creditPreview = createCreditBucketPreview({ sequelize });
  router.get("/settings/credit-limit-preview", adminAuth, async (req, res, next) => {
    try {
      res.json(await creditPreview({ asOf: req.query.asOf }));
    } catch (error) {
      next(error);
    }
  });

  // The switch "Credit limit decides what is due" (CREDIT-BUCKET-PLAN.md, Part B): admin only, with a reason, in the
  // settings history. Switching on runs the rule for every vendor with a credit limit, in the same transaction.
  const creditSwitch = createCreditLimitSwitch({ sequelize, ledger: createLedger({ sequelize, authority }) });
  router.get("/settings/credit-limit-rule", adminAuth, async (req, res, next) => {
    try {
      res.json(await creditSwitch.describe());
    } catch (error) {
      next(error);
    }
  });
  router.put("/settings/credit-limit-rule", adminAuth, async (req, res, next) => {
    try {
      const { on, reason } = req.body || {};
      res.json(await creditSwitch.set({ on, reason }, req.user));
    } catch (error) {
      next(error);
    }
  });
  // Plan rule 10: a credit limit added, changed or cancelled reworks that vendor's dates the same day. The agreement
  // is already saved; if the rule can't run now, the nightly run does it.
  const onCreditFacilityChanged = async (vendorId, actor) => {
    try {
      return await creditSwitch.afterFacilityChange(vendorId, actor);
    } catch (error) {
      console.error(`Credit-limit rule after a credit limit change (vendor ${vendorId}) failed:`, error.message);
      return null;
    }
  };

  // Work-package routers. Each checks its own flag area and permissions on every route (shared/access.js).
  // Dec 14: editing an agreement in place moves the invoices that follow it and runs the credit-limit rule, all or nothing.
  const agreementEdit = createAgreementEdit({ sequelize, ledger: createLedger({ sequelize, authority }) });

  const deps = { featureFlags, authority, sequelize, oldData, onCreditFacilityChanged, agreementEdit };
  router.use("/vendors", createVendorsRouter(deps));
  router.use("/documents", createDocumentsRouter(deps));
  router.use("/receiving", createReceivingRouter(deps));
  // Release 5.3: fixing a line entered under the wrong SKU, quantity or price, admins only.
  router.use("/corrections", createCorrectionsRouter(deps));
  // Release 4: adding, editing, archiving and restoring invoices (before the ledger's /invoices/:id reads).
  if (invoices) router.use("/", createInvoiceEntryRouter({ ...deps, invoices, shipping }));
  router.use("/", createLedgerRouter(deps)); // /invoices, /payments, /credits, /holds, /dashboard, /reports

  // Errors raised by Purchasing services carry a status and a code; anything else is a 500.
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error("Purchasing route error:", error);
    // Client errors may carry the field at fault and structured details (for example the existing vendor
    // or possible duplicates); server errors never expose internals.
    res.status(status).json({
      error: status >= 500 ? "Purchasing request failed." : error.message,
      code: error.code || (status >= 500 ? "internal_error" : "request_error"),
      ...(status < 500 && error.field ? { field: error.field } : {}),
      ...(status < 500 && error.details && typeof error.details === "object" ? error.details : {}),
    });
  });

  return router;
};

module.exports = { createRouter };
