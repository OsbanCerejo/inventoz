"use strict";

// Routes of the vendors package, mounted at /api/purchasing/vendors by http/router.js.
// Every route checks, on the server: the `vendors` flag (read or write), then the user's permission. Banking
// routes also need the `vendor_banking` capability (read for the masked view and reveal, write for any change),
// and banking and tax-id routes answer 503 `encryption_unavailable` when no key is configured.

const express = require("express");
const { guard } = require("../shared/access");
const { requireRecentMfa } = require("../../../middleware/auth");
const v = require("./validate");
const { requestIdOf } = require("./common");
const { createVendorServices } = require("./services");
const { ADDRESS_TYPES } = require("./addressService");
const { KINDS } = require("./agreementService");
const { TERM_TYPES, BASES } = require("./terms");

const createVendorsRouter = ({ featureFlags, sequelize, oldData = null, onCreditFacilityChanged = null, agreementEdit = null }) => {
  const router = express.Router();
  const s = createVendorServices({ sequelize, oldData });

  const read = (resource = "vendors", action = "view") => guard(featureFlags, { area: "vendors", need: "read", resource, action });
  const write = (resource = "vendors", action = "edit") => guard(featureFlags, { area: "vendors", need: "write", resource, action });
  // Banking: the vendors area, then the capability together with the banking permission. Changing bank details also
  // needs a recent second step from anyone who uses two-step sign-in (checkpoint 1, design section 6a).
  const banking = (need, resource, action) => [
    featureFlags.requireArea("vendors", need),
    guard(featureFlags, { area: "vendor_banking", need, resource, action }),
    ...(need === "write" ? [requireRecentMfa] : []),
  ];

  const handle = (fn, status = 200) => async (req, res, next) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.status(typeof status === "function" ? status(out) : status).json(out);
    } catch (error) {
      next(error);
    }
  };
  const vid = (req) => v.id(req.params.id, "Vendor");

  // ---- lists and lookups ----
  // The vendor list is also loaded by the other Purchasing areas (invoices, payments, reports, corrections, settings):
  // its rule accepts their permissions too, and for switched people that rule decides.
  router.get("/", guard(featureFlags, { area: "vendors", need: "read", resource: "vendors", action: "view", ruleDecides: true }), handle((req) => s.vendors.list(req.query)));

  router.get("/export.csv", read(), async (req, res, next) => {
    try {
      const csv = await s.vendors.exportCsv(req.query);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="vendors.csv"');
      res.setHeader("Cache-Control", "no-store");
      res.send(csv);
    } catch (error) {
      next(error);
    }
  });

  router.get(
    "/lookups",
    read(),
    handle(async () => ({
      categories: await s.vendors.categories(),
      contactRoles: await s.contacts.roles(),
      addressTypes: ADDRESS_TYPES,
      paymentMethods: s.vendors.PAYMENT_METHODS,
      agreementKinds: KINDS,
      termTypes: TERM_TYPES,
      termBases: BASES,
    }))
  );

  router.get(
    "/check-name",
    read(),
    handle((req) => s.vendors.findDuplicates(v.text(req.query.name, "name", { max: 255, required: true, collapse: true }), { excludeVendorId: req.query.excludeVendorId ? Number(req.query.excludeVendorId) : null }))
  );

  router.post(
    "/",
    write("vendors", "create"),
    handle((req) => s.vendors.create(req.body || {}, req.user, { requestId: requestIdOf(req) }), (out) => (out.replayed ? 200 : 201))
  );

  // ---- one vendor ----
  router.get("/:id", read(), handle((req) => s.vendors.get(vid(req))));
  router.put("/:id", write(), handle((req) => s.vendors.update(vid(req), req.body || {}, req.user, { requestId: requestIdOf(req) })));
  router.post("/:id/aliases", write(), handle((req) => s.vendors.addAlias(vid(req), req.body?.alias, req.user), 201));
  router.delete("/:id/aliases/:aliasId", write(), handle((req) => s.vendors.removeAlias(vid(req), v.id(req.params.aliasId, "Alias"), req.user, req.body?.reason)));
  router.post("/:id/deactivate", write("vendors", "merge"), handle((req) => s.vendors.deactivate(vid(req), req.body || {}, req.user)));
  router.post("/:id/reactivate", write("vendors", "merge"), handle((req) => s.vendors.reactivate(vid(req), req.body || {}, req.user)));

  // ---- merge ----
  router.get("/:id/merge-preview", read("vendors", "merge"), handle((req) => s.merge.preview(vid(req), req.query.targetVendorId)));
  router.post("/:id/merge", write("vendors", "merge"), handle((req) => s.merge.merge(vid(req), req.body || {}, req.user, { requestId: requestIdOf(req) })));

  // ---- contacts ----
  router.get("/:id/contacts", read(), handle((req) => s.contacts.list(vid(req))));
  router.post("/:id/contacts", write(), handle((req) => s.contacts.create(vid(req), req.body || {}, req.user), 201));
  router.put("/:id/contacts/:contactId", write(), handle((req) => s.contacts.update(vid(req), v.id(req.params.contactId, "Contact"), req.body || {}, req.user)));
  router.put(
    "/:id/contacts/:contactId/subscriptions",
    write(),
    handle((req) => s.contacts.setSubscription(vid(req), v.id(req.params.contactId, "Contact"), req.body || {}, req.user))
  );

  // ---- addresses ----
  router.get("/:id/addresses", read(), handle((req) => s.addresses.list(vid(req))));
  router.post("/:id/addresses", write(), handle((req) => s.addresses.create(vid(req), req.body || {}, req.user), 201));
  router.put("/:id/addresses/:addressId", write(), handle((req) => s.addresses.update(vid(req), v.id(req.params.addressId, "Address"), req.body || {}, req.user)));

  // ---- purchasing profile ----
  router.get("/:id/profile", read(), handle((req) => s.vendors.getProfile(vid(req))));
  router.put("/:id/profile", write(), handle((req) => s.vendors.putProfile(vid(req), req.body || {}, req.user)));

  // ---- agreements and credit ----
  router.get("/:id/agreements", read(), handle((req) => s.agreements.list(vid(req), { kind: req.query.kind })));
  // A credit limit added: the credit-limit rule reworks that vendor's dates now (plan rule 10). Editing and deleting one
  // run the rule themselves.
  const afterCredit = async (vendorId, out, actor) => {
    const kind = out?.agreement?.kind ?? out?.kind;
    if (kind === "credit_facility" && onCreditFacilityChanged) await onCreditFacilityChanged(vendorId, actor);
    return out;
  };
  router.post(
    "/:id/agreements",
    write(),
    handle(async (req) => afterCredit(vid(req), await s.agreements.create(vid(req), req.body || {}, req.user), req.user), 201)
  );
  // Dec 14: editing the agreement in force today, or one that hasn't started, in place. The preview does the whole edit
  // (the agreement, the invoices that follow its terms, the credit-limit rule) and rolls it back, so it shows what saving does.
  // Dec 15: deleting one works the same way, for any agreement that isn't deleted yet.
  const changeAgreement = (work) =>
    handle(async (req) => {
      if (!agreementEdit) throw Object.assign(new Error("Changing agreements isn't available here."), { status: 503, code: "agreement_edit_unavailable" });
      return work(vid(req), v.id(req.params.agreementId, "Agreement"), req);
    });
  router.post("/:id/agreements/:agreementId/edit-preview", write(), changeAgreement((id, agreementId, req) => agreementEdit.preview(id, agreementId, req.body, req.user)));
  router.put("/:id/agreements/:agreementId", write(), changeAgreement((id, agreementId, req) => agreementEdit.save(id, agreementId, req.body, req.user)));
  router.post("/:id/agreements/:agreementId/delete-preview", write(), changeAgreement((id, agreementId, req) => agreementEdit.previewDelete(id, agreementId, req.user)));
  router.delete("/:id/agreements/:agreementId", write(), changeAgreement((id, agreementId, req) => agreementEdit.remove(id, agreementId, req.body, req.user)));
  router.get(
    "/:id/effective",
    read(),
    handle(async (req) => {
      const vendorId = vid(req);
      await s.vendors.get(vendorId);
      const onDate = req.query.onDate || (await sequelize.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d"))[0][0].d;
      return {
        onDate,
        terms: await s.agreements.getEffectiveTerms(vendorId, onDate),
        creditFacility: await s.agreements.getCreditFacility(vendorId, onDate),
        lastCreditConfirmation: await s.agreements.getLastCreditConfirmation(vendorId, { asOf: onDate }),
      };
    })
  );
  router.get("/:id/credit-confirmations", read(), handle((req) => s.agreements.listConfirmations(vid(req))));
  router.post("/:id/credit-confirmations", write(), handle((req) => s.agreements.addConfirmation(vid(req), req.body || {}, req.user), 201));

  // ---- notes and activity ----
  router.get("/:id/notes", read(), handle((req) => s.notes.list(vid(req))));
  router.post("/:id/notes", write(), handle((req) => s.notes.add(vid(req), req.body || {}, req.user), 201));
  router.delete("/:id/notes/:noteId", write(), handle((req) => s.notes.remove(vid(req), v.id(req.params.noteId, "Note"), req.body || {}, req.user)));
  router.get("/:id/activity", read(), handle((req) => s.notes.activity(vid(req), req.query)));

  // ---- tax id (encrypted; reveal is audited) ----
  router.put("/:id/tax-id", write(), handle((req) => s.taxIds.setTaxId(vid(req), req.body || {}, req.user)));
  router.post("/:id/tax-id/reveal", read("vendorTax", "view"), handle((req) => s.taxIds.revealTaxId(vid(req), req.body || {}, req.user)));

  // ---- banking (capability vendor_banking) ----
  router.get("/:id/bank-accounts", ...banking("read", "vendors", "view"), handle((req) => s.banking.list(vid(req))));
  router.get("/:id/bank-accounts/audit", ...banking("read", "vendorBanking", "view"), handle((req) => s.banking.auditTrail(vid(req), req.query)));
  router.post("/:id/bank-accounts", ...banking("write", "vendorBanking", "edit"), handle((req) => s.banking.requestChange(vid(req), req.body || {}, req.user), 201));
  const bid = (req) => v.id(req.params.accountId, "Bank account");
  router.post("/:id/bank-accounts/:accountId/approve", ...banking("write", "vendorBanking", "approve"), handle((req) => s.banking.approve(vid(req), bid(req), req.body || {}, req.user)));
  router.post("/:id/bank-accounts/:accountId/reject", ...banking("write", "vendorBanking", "approve"), handle((req) => s.banking.reject(vid(req), bid(req), req.body || {}, req.user)));
  router.post("/:id/bank-accounts/:accountId/verify", ...banking("write", "vendorBanking", "approve"), handle((req) => s.banking.verify(vid(req), bid(req), req.body || {}, req.user)));
  router.post("/:id/bank-accounts/:accountId/deactivate", ...banking("write", "vendorBanking", "edit"), handle((req) => s.banking.deactivate(vid(req), bid(req), req.body || {}, req.user)));
  router.post("/:id/bank-accounts/:accountId/reveal", ...banking("read", "vendorBanking", "view"), (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  }, handle((req) => s.banking.reveal(vid(req), bid(req), req.body || {}, req.user)));

  // Client errors carry extra detail (the existing vendor, possible duplicates, the field). The key-missing 503 is
  // answered here too, with its own message. Everything else goes to the Purchasing error handler.
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    const status = Number(error.status) || 500;
    if (status >= 500 && error.code !== "encryption_unavailable") return next(error);
    return res.status(status).json({
      error: error.message,
      code: error.code || "request_error",
      ...(error.field ? { field: error.field } : {}),
      ...(error.details && typeof error.details === "object" ? error.details : {}),
    });
  });

  return router;
};

module.exports = { createVendorsRouter };
