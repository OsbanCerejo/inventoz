"use strict";

// Routes of the ledger package, mounted at /api/purchasing/ by http/router.js. Owned by the ledger work package.
//
// Every route: feature flag of its area plus the user's permission, on the server (shared/access.js).
// Money writes also need the write type to have moved to the service in the authority registry
// (parallel-operation.md §6: allowed = flag ∧ permission ∧ authority(write type) = service). Until the payment
// cutover the Invoice Tracker owns payments, so these answer 409 not_moved_to_purchasing. Schedules (terms,
// obligations) are shadow records the Invoice Tracker doesn't write, so they need no transfer.
//
// Money in and out is integer cents (…Cents). Idempotent writes take the request id from the
// Idempotency-Key header or body.requestId.

const express = require("express");
const { guard, can } = require("../shared/access");
const { httpError } = require("../shared/db");
const { createLedger, createControlRuns } = require("./public");
const { createLedgerExports } = require("./exports");
const { isDate } = require("./dates");
const { SHOW_ALL, describeScope } = require("../flags/oldDataSetting");

const createLedgerRouter = ({ featureFlags, authority, sequelize, oldData = null }) => {
  const router = express.Router();
  const ledger = createLedger({ sequelize, authority });
  const q = ledger.query;
  const exportsOf = createLedgerExports({ sequelize, query: q });
  const nightly = createControlRuns({ sequelize, query: q });

  const g = (area, need, resource, action) => guard(featureFlags, { area, need, resource, action });
  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (error) {
      next(error);
    }
  };
  const idParam = (req, name = "id") => {
    const n = Number(req.params[name]);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id.", "bad_id");
    return n;
  };
  const input = (req, extra = {}) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    return { ...body, ...extra, requestId: req.get("Idempotency-Key") || body.requestId };
  };
  // "Show old data" (Release 5.1): the reads behind screens, reports and exports follow the setting; each answer says
  // what it shows (oldData). The control checks and the nightly runs never do: they always cover everything.
  const scopeOf = async () => (oldData ? oldData.scope() : SHOW_ALL);
  const withOld = (out, scope) => ({ ...out, oldData: describeScope(scope) });
  const scoped = (fn) =>
    wrap(async (req, res) => {
      const scope = await scopeOf();
      return withOld(await fn(req, scope), scope);
    });

  const asOfOf = (req) => {
    const d = req.query.asOf;
    if (d !== undefined && !isDate(d)) throw httpError(400, "asOf must be a date like 2026-12-04.", "bad_date");
    return d;
  };

  const WRITE_TYPE = { payment: "payments.record", credit_memo: "credits.refunds_holds", refund: "credits.refunds_holds", legacy_settlement: "payments.record" };
  const MOVED_MESSAGE = {
    "payments.record": "Payments are still recorded in the Invoice Tracker. Nothing was saved.",
    "credits.refunds_holds": "Credits, refunds and holds are not open in Purchasing yet. Nothing was saved.",
  };
  const assertAuthority = async (writeType) => {
    if (!authority) throw httpError(503, "Write authority is unavailable.", "authority_unavailable");
    if ((await authority.ownerOf(writeType)) !== "service") {
      throw Object.assign(httpError(409, MOVED_MESSAGE[writeType], "not_moved_to_purchasing"), { writeType, details: { writeType } });
    }
  };
  const requireAuthority = (writeType) => (req, res, next) =>
    assertAuthority(writeType).then(
      () => next(),
      (e) => next(e)
    );

  /** Permission and authority that depend on the transaction's type (a credit needs credits.record). */
  const byTransactionType = (lookup, { payment, credit }) => async (req, res, next) => {
    try {
      const [rows] = await sequelize.query(lookup, { replacements: { id: idParam(req) } });
      if (!rows[0]) throw httpError(404, "Not found.", "not_found");
      const { type } = rows[0];
      const [resource, action] = type === "credit_memo" ? credit : payment;
      if (!(await can(req.user, resource, action))) {
        return res.status(403).json({ error: "You don't have permission for this.", code: "forbidden", permission: `${resource}.${action}` });
      }
      await assertAuthority(WRITE_TYPE[type] || "payments.record");
      req.ledgerTransactionType = type;
      return next();
    } catch (error) {
      return next(error);
    }
  };

  // ---------- invoices ----------
  // The invoice list is also what the Invoices area (invoice entry) works from: its rule accepts that area's permission
  // too, and for switched people that rule decides.
  router.get("/invoices", guard(featureFlags, { area: "invoices", need: "read", resource: "payments", action: "view", ruleDecides: true }), scoped((req, scope) => q.listInvoices(req.query, { scope })));
  router.get(
    "/invoices/:id",
    g("invoices", "read", "payments", "view"),
    scoped(async (req, scope) => q.invoiceDetail(idParam(req), { asOf: asOfOf(req), includeUnitPrices: await can(req.user, "costs", "view"), scope }))
  );
  router.post("/invoices/:id/terms", g("invoices", "write", "payments", "record"), wrap((req) => ledger.captureTerms(input(req, { invoiceId: idParam(req) }), req.user)));
  // What "Use the vendor's terms" would give (read only); the switch itself is POST /terms with useVendorTerms and a reason.
  router.get("/invoices/:id/vendor-terms", g("invoices", "write", "payments", "record"), wrap((req) => ledger.vendorTermsPreview({ invoiceId: idParam(req) })));
  router.post("/invoices/:id/schedule", g("invoices", "write", "payments", "record"), wrap((req) => ledger.reschedule(input(req, { invoiceId: idParam(req) }), req.user)));
  router.post("/invoices/:id/sync-total", g("invoices", "write", "payments", "record"), wrap((req) => ledger.syncInvoiceTotal(input(req, { invoiceId: idParam(req) }), req.user)));
  // Decision R2-5: a changed total is either added to the schedule (sync-total) or kept out of it, with a reason.
  // Like sync-total these are schedule decisions, which the Invoice Tracker never writes: no authority transfer.
  router.post(
    "/invoices/:id/keep-difference",
    g("invoices", "write", "payments", "record"),
    wrap((req) => ledger.keepTotalDifference(input(req, { invoiceId: idParam(req) }), req.user))
  );
  router.post(
    "/invoices/:id/kept-differences/:keptId/cancel",
    g("invoices", "write", "payments", "record"),
    wrap((req) => ledger.cancelKeptDifference(input(req, { invoiceId: idParam(req), keptId: idParam(req, "keptId") }), req.user))
  );
  router.post("/invoices/:id/basis-date", g("invoices", "write", "payments", "record"), wrap((req) => ledger.syncBasisDate(input(req, { invoiceId: idParam(req) }), req.user)));

  // ---------- payments, credits, refunds, holds ----------
  // For a vendor the credit-limit rule covers: where a payment or credit of this amount would go, oldest first (CB-1).
  router.get(
    "/credit-limit/vendors/:id/where",
    g("payments", "read", "payments", "view"),
    wrap((req) => ledger.whereMoneyGoes({ vendorId: idParam(req), amountCents: req.query.amountCents }))
  );
  router.get("/payments", g("payments", "read", "payments", "view"), scoped((req, scope) => q.listTransactions(req.query, { scope })));
  router.get("/payments/:id", g("payments", "read", "payments", "view"), scoped((req, scope) => q.transactionDetail(idParam(req), { scope })));
  router.post(
    "/payments",
    g("payments", "write", "payments", "record"),
    requireAuthority("payments.record"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.recordPayment(input(req), req.user);
    })
  );
  // "Mark paid" (FB-012): one payment for everything open on the invoice, dated today.
  router.post(
    "/invoices/:id/mark-paid",
    g("payments", "write", "payments", "record"),
    requireAuthority("payments.record"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.markInvoicePaid(input(req, { invoiceId: idParam(req) }), req.user);
    })
  );
  // "Pay shipping" (Dec 16): a payment for the shipping on this invoice's own bill. It always stays on this invoice.
  router.post(
    "/invoices/:id/pay-shipping",
    g("payments", "write", "payments", "record"),
    requireAuthority("payments.record"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.payInvoiceShipping(input(req, { invoiceId: idParam(req) }), req.user);
    })
  );
  // Move what a payment (or credit) has on one invoice to another invoice of the vendor, in one step (FB-013).
  router.post(
    "/payments/:id/move",
    g("payments", "write"),
    byTransactionType("SELECT type FROM vendorTransactions WHERE id = :id", { payment: ["payments", "record"], credit: ["credits", "record"] }),
    wrap((req) => ledger.moveToInvoice(input(req, { transactionId: idParam(req) }), req.user))
  );
  router.post(
    "/payments/:id/allocations",
    g("payments", "write"),
    byTransactionType("SELECT type FROM vendorTransactions WHERE id = :id", { payment: ["payments", "record"], credit: ["credits", "record"] }),
    wrap((req) => ledger.allocate(input(req, { transactionId: idParam(req) }), req.user))
  );
  router.post(
    "/payments/:id/reverse",
    g("payments", "write", "payments", "reverse"),
    byTransactionType("SELECT type FROM vendorTransactions WHERE id = :id", { payment: ["payments", "reverse"], credit: ["payments", "reverse"] }),
    wrap((req) => {
      const body = input(req, { transactionId: idParam(req) });
      if (req.ledgerTransactionType === "credit_memo") return ledger.reverseCredit(body, req.user);
      if (req.ledgerTransactionType === "legacy_settlement") return ledger.reverseLegacySettlement(body, req.user);
      // Undo a refund (R3-5): payments-reverse permission, and credits.refunds_holds must be open in Purchasing.
      if (req.ledgerTransactionType === "refund") return ledger.reverseRefund(body, req.user);
      return ledger.reversePayment(body, req.user);
    })
  );
  router.post(
    "/applications/:id/reverse",
    g("payments", "write"),
    byTransactionType("SELECT t.type FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId WHERE a.id = :id", {
      payment: ["payments", "record"],
      credit: ["credits", "record"],
    }),
    wrap((req) => ledger.unallocate(input(req, { applicationId: idParam(req) }), req.user))
  );
  router.post(
    "/credits",
    g("payments", "write", "credits", "record"),
    requireAuthority("credits.refunds_holds"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.recordCredit(input(req), req.user);
    })
  );
  router.post(
    "/refunds",
    g("payments", "write", "credits", "record"),
    requireAuthority("credits.refunds_holds"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.recordRefund(input(req), req.user);
    })
  );
  router.post(
    "/holds",
    g("payments", "write", "holds", "manage"),
    requireAuthority("credits.refunds_holds"),
    wrap(async (req, res) => {
      res.status(201);
      return ledger.placeHold(input(req), req.user);
    })
  );
  router.post(
    "/holds/:id/release",
    g("payments", "write", "holds", "manage"),
    requireAuthority("credits.refunds_holds"),
    wrap((req) => ledger.releaseHold(input(req, { holdId: idParam(req) }), req.user))
  );

  // ---------- balances, statements, dashboard, reports ----------
  router.get("/balances/vendors/:id", g("payments", "read", "payments", "view"), scoped((req, scope) => q.vendorBalance(idParam(req), { asOf: asOfOf(req), scope })));
  router.get(
    "/statements/vendors/:id",
    g("reports", "read", "payments", "view"),
    scoped((req, scope) => q.statement(idParam(req), { from: req.query.from, to: req.query.to, scope }))
  );
  router.get(
    "/dashboard",
    g("overview", "read", "payments", "view"),
    scoped((req, scope) => q.dashboard({ today: req.query.today, paidDays: req.query.paidDays === undefined ? 30 : Number(req.query.paidDays), scope, shippingApart: true }))
  );
  router.get("/reports/aging", g("reports", "read", "payments", "view"), scoped((req, scope) => q.aging({ asOf: asOfOf(req), vendorId: req.query.vendorId, scope })));
  router.get("/reports/controls", g("reports", "read", "payments", "view"), wrap((req) => q.controls({ today: req.query.today })));
  // The nightly runs of the same checks (Release 2 part 8), newest first. Read-only: only the nightly job runs them.
  router.get("/reports/controls/nightly", g("reports", "read", "payments", "view"), wrap((req) => nightly.list({ limit: req.query.limit })));

  // ---------- CSV exports, each with its control total in the last row ----------
  const csv = (name, fn) =>
    wrap(async (req, res) => {
      const filters = { ...req.query };
      if (filters.asOf !== undefined) asOfOf(req);
      ["from", "to"].forEach((k) => {
        if (filters[k] !== undefined && !isDate(filters[k])) throw httpError(400, `${k} must be a date.`, "bad_date");
      });
      const out = await fn(filters, await scopeOf());
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${name}-${out.asOf || q.today()}.csv"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(out.csv);
    });
  router.get("/exports/payments", g("reports", "read", "payments", "view"), csv("payments", exportsOf.payments));
  router.get("/exports/open-obligations", g("reports", "read", "payments", "view"), csv("open-obligations", exportsOf.openObligations));
  router.get("/exports/aging", g("reports", "read", "payments", "view"), csv("aging", exportsOf.aging));

  return router;
};

module.exports = { createLedgerRouter };
