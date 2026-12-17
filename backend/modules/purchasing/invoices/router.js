"use strict";

// Release 4: adding, editing, archiving and restoring invoices in Purchasing. Mounted at /api/purchasing/ by
// http/router.js, before the ledger's invoice routes. Every route checks the invoices area flag and a permission
// (shared/access.js); the permissions invoices.create, .edit and .archive are granted to nobody, admins pass
// (decision R4-2 A). Writes also need invoice entry to be open: until the opening step has run, InvoiceService
// refuses them with 409 invoice_entry_not_open.
//
// Money in and out is integer cents, as everywhere in Purchasing; InvoiceService takes the Invoice Tracker's dollar
// amounts, converted here. An edit sends only what changed: the rest is taken from the invoice as it is, and
// `expectedUpdatedAt` (the updatedAt the form loaded) is required, so a change made meanwhile is never overwritten.

const express = require("express");
const { guard, can } = require("../shared/access");
const { httpError } = require("../shared/db");
const { SHOW_ALL, describeScope } = require("../flags/oldDataSetting");

const MAX_CENTS = 100000000; // $1,000,000, the Invoice Tracker's limit
const MAX_LINES = 500;
const TEXT_FIELDS = ["invoiceNumber", "orderDate", "shipmentStatus", "itemCheckStatus", "receivedDate", "trackingInfo", "notes", "expectedUpdatedAt", "dueDateChoice"];

const bad = (message, code, field) => Object.assign(httpError(400, message, code), { field });

const dollarsOf = (value, field) => {
  const n = Number(value);
  if (value === null || value === "" || !Number.isInteger(n) || n < 0 || n > MAX_CENTS) {
    throw bad(`${field} must be a whole number of cents from 0 to ${MAX_CENTS}.`, "bad_amount", field);
  }
  return n / 100;
};

/** Purchasing's body → InvoiceService's (the Invoice Tracker's shape, in dollars). Keys left out stay out. */
const toServiceBody = (body) => {
  const out = {};
  TEXT_FIELDS.forEach((k) => {
    if (body[k] !== undefined) out[k] = body[k] === null ? "" : body[k];
  });
  if (body.vendorId !== undefined) out.vendorId = body.vendorId;
  if (body.dueDate !== undefined) out.paymentDueBy = body.dueDate === null ? "" : body.dueDate;
  // Release 5.2: the bill's total stays in cents (InvoiceService checks it); its reason is required when it changes.
  if (body.billTotalCents !== undefined) out.billTotalCents = body.billTotalCents === null ? null : Math.round(dollarsOf(body.billTotalCents, "billTotalCents") * 100);
  if (body.billTotalReason !== undefined) out.billTotalReason = body.billTotalReason === null ? "" : String(body.billTotalReason);
  if (body.shippingCents !== undefined) out.shippingAmount = dollarsOf(body.shippingCents, "shippingCents");
  if (body.miscellaneousCents !== undefined) out.miscellaneousAmount = dollarsOf(body.miscellaneousCents, "miscellaneousCents");
  if (body.lines !== undefined) {
    if (!Array.isArray(body.lines) || body.lines.length > MAX_LINES) throw bad(`lines must be a list of at most ${MAX_LINES}.`, "bad_lines", "lines");
    // Unlike the Invoice Tracker, a line without a SKU is refused, not dropped without a word.
    out.items = body.lines.map((line, i) => {
      const sku = typeof line?.sku === "string" ? line.sku.trim() : "";
      if (!sku) throw bad(`Line ${i + 1} needs a SKU.`, "line_sku_required", `lines[${i}].sku`);
      if (line.unitPriceCents === undefined) throw bad(`Line ${i + 1} needs a price.`, "line_price_required", `lines[${i}].unitPriceCents`);
      return { sku, quantity: line.quantity, unitPrice: dollarsOf(line.unitPriceCents, `lines[${i}].unitPriceCents`) };
    });
  }
  return out;
};

/** The invoice as it is, in InvoiceService's shape: what an edit doesn't send stays as it is. */
const fromView = (v) => ({
  vendorId: v.vendorId,
  vendorName: v.vendorName,
  invoiceNumber: v.invoiceNumber,
  orderDate: v.orderDate || "",
  shipmentStatus: v.shipmentStatus,
  itemCheckStatus: v.itemCheckStatus,
  receivedDate: v.receivedDate || "",
  trackingInfo: v.trackingInfo || "",
  notes: v.notes || "",
  shippingAmount: v.shippingCents / 100,
  miscellaneousAmount: v.miscellaneousCents / 100,
  items: v.lines.map((l) => ({ sku: l.sku, quantity: l.quantity, unitPrice: l.unitPriceCents / 100 })),
});

const createInvoiceEntryRouter = ({ featureFlags, invoices, shipping = null, oldData = null }) => {
  const router = express.Router();
  const scopeOf = async () => (oldData ? oldData.scope() : SHOW_ALL);
  const g = (need, resource, action) => guard(featureFlags, { area: "invoices", need, resource, action });
  const wrap = (fn) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (error) {
      next(error);
    }
  };
  const idParam = (req) => {
    const n = Number(req.params.id);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id.", "bad_id");
    return n;
  };
  const bodyOf = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
  const viewOr404 = async (id, { archived = false } = {}) => {
    const v = await invoices.view(id);
    if (!v || v.isArchived !== archived) throw httpError(404, archived ? "Archived invoice not found." : "Invoice not found.", "invoice_not_found");
    return v;
  };
  const SOURCE = { source: "purchasing" };

  /** For the screens: whether invoice entry is open here, and what this person may do. Display only. */
  router.get(
    "/invoice-entry",
    g("read"),
    wrap(async (req) => ({
      open: await invoices.isOpen(),
      canCreate: await can(req.user, "invoices", "create"),
      canEdit: await can(req.user, "invoices", "edit"),
      canArchive: await can(req.user, "invoices", "archive"),
    }))
  );

  // Release 5.1: follows "Show old data" like the other lists.
  router.get(
    "/invoices/archived",
    g("read", "invoices", "archive"),
    wrap(async (req) => {
      const scope = await scopeOf();
      const out = await invoices.listArchived({ search: req.query.search, limit: req.query.limit }, { scope });
      return { ...out, oldData: describeScope(scope) };
    })
  );

  // The invoice as the form edits it; archived ones too (read only), so Restore can send their save stamp. For whoever
  // may edit or archive invoices.
  router.get(
    "/invoices/:id/entry",
    g("read"),
    wrap(async (req, res) => {
      if (!(await can(req.user, "invoices", "edit")) && !(await can(req.user, "invoices", "archive"))) {
        res.status(403).json({ error: "You don't have permission for this.", code: "forbidden", permission: "invoices.edit" });
        return undefined;
      }
      const v = await invoices.view(idParam(req));
      if (!v) throw httpError(404, "Invoice not found.", "invoice_not_found");
      return v;
    })
  );

  router.post(
    "/invoices",
    g("write", "invoices", "create"),
    wrap(async (req, res) => {
      const body = bodyOf(req);
      // Dec 12: "The vendor gave no invoice number": the number is made from the order date (new invoices only).
      const noNumber = body.noInvoiceNumber === true ? { noInvoiceNumber: true } : {};
      const { invoiceId } = await invoices.create({ ...toServiceBody(body), ...noNumber }, req.user, SOURCE);
      res.status(201);
      return { invoice: await invoices.view(invoiceId) };
    })
  );

  router.put(
    "/invoices/:id",
    g("write", "invoices", "edit"),
    wrap(async (req) => {
      const id = idParam(req);
      const current = await viewOr404(id);
      await invoices.edit(id, { ...fromView(current), ...toServiceBody(bodyOf(req)) }, req.user, SOURCE);
      return { invoice: await invoices.view(id) };
    })
  );

  // Release 5.2 (TT-5, TT-6): "Checked, with a reason" for a difference between the bill and the items. For whoever may
  // edit invoices. Body: { reason, billCents, itemsCents } (the amounts the person saw). Answers the invoice's totals.
  router.post(
    "/invoices/:id/total-check",
    g("write", "invoices", "edit"),
    wrap(async (req) => {
      const id = idParam(req);
      const { reason, billCents, itemsCents } = bodyOf(req);
      await invoices.checkTotals(id, { reason, billCents, itemsCents }, req.user);
      return { billTotal: await invoices.billTotalView(id) };
    })
  );

  router.post(
    "/invoices/:id/archive",
    g("write", "invoices", "archive"),
    wrap(async (req) => {
      const id = idParam(req);
      const { expectedUpdatedAt, reason } = bodyOf(req);
      await invoices.archive(id, { expectedUpdatedAt, reason }, req.user, SOURCE);
      return { invoice: await invoices.view(id) };
    })
  );

  router.post(
    "/invoices/:id/restore",
    g("write", "invoices", "archive"),
    wrap(async (req) => {
      const id = idParam(req);
      const { expectedUpdatedAt } = bodyOf(req);
      await invoices.restore(id, { expectedUpdatedAt }, req.user, SOURCE);
      return { invoice: await invoices.view(id) };
    })
  );

  // ---------- shipping by someone else (Dec 16, docs/purchasing/build/SHIPPING-PAYMENTS.md) ----------
  if (shipping) {
    const requestIdOf = (req) => req.get("Idempotency-Key") || bodyOf(req).requestId;

    // Who shipped before, the latest first: what "Who shipped it" offers.
    router.get("/shipping/shippers", g("write", "invoices", "edit"), wrap(() => shipping.shippers()));

    // "Add shipping", "New shipping invoice". Body: { vendorId | newVendorName, confirmNewVendor, invoiceNumber (the
    // shipper's, else one is made), amountCents, shares: [{ invoiceId, amountCents }] (left out or empty: not linked),
    // paid: { date, method, reference } | null, dueDate, note }. Recording it as paid also needs the permission to record
    // payments, and a new shipper the one to add vendors.
    router.post(
      "/shipping",
      g("write", "invoices", "edit"),
      wrap(async (req, res) => {
        const { requestId, ...body } = bodyOf(req);
        const allow = { payments: await can(req.user, "payments", "record"), createVendor: await can(req.user, "vendors", "create") };
        const out = await shipping.add(body, req.user, { requestId: requestIdOf(req), allow });
        res.status(201);
        return out;
      })
    );

    // "Link invoices" (the shipper's bill :id). Body: { shares: [{ invoiceId, amountCents }] (empty: none), was: the same
    // list as the person saw it }.
    router.put(
      "/shipping/:id/links",
      g("write", "invoices", "edit"),
      wrap(async (req) => {
        const { shares, was } = bodyOf(req);
        return shipping.setLinks(idParam(req), { shares, was }, req.user, { requestId: requestIdOf(req) });
      })
    );

    // "Remove" (the shipper's bill :id), with a reason. Cancelling its payment also needs the permission to cancel payments.
    router.post(
      "/shipping/:id/remove",
      g("write", "invoices", "edit"),
      wrap(async (req) => shipping.remove(idParam(req), { reason: bodyOf(req).reason }, req.user, { requestId: requestIdOf(req), allow: { reverse: await can(req.user, "payments", "reverse") } }))
    );
  }

  return router;
};

module.exports = { createInvoiceEntryRouter, toServiceBody };
