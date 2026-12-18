"use strict";

// Where Purchasing's own tables store a SKU, for "Change a SKU everywhere" (the fields are explained in
// modules/skuChange/places.js). Only text that holds the SKU is ever changed: no amount, date, status or document.
//
// purchasingEvents is locked by a trigger. It opens only for the connection of a SKU change that is running, and only
// for these four columns (decision SK-3; migration 20261218_skuchange_010).

const places = [
  {
    table: "purchasingEvents",
    key: ["id"],
    label: "Purchasing history",
    recent: "occurredAt",
    permit: true,
    fields: { entityId: "sku", beforeJson: "json", afterJson: "json", reason: "typed" },
  },
  // A stored answer, so that a repeated request gets the same one. The fingerprint of the request stays as it was.
  { table: "purchasingRequests", key: ["requestId"], label: "Purchasing history", recent: "createdAt", fields: { resultJson: "json" } },
  { table: "vendorTransactions", key: ["id"], label: "Typed notes", fields: { reference: "typed", reason: "typed", statusReason: "typed" } },
  { table: "vendorApplications", key: ["id"], label: "Typed notes", fields: { reversalReason: "typed", pinReason: "typed" } },
  { table: "vendorTransactionLinks", key: ["id"], label: "Typed notes", fields: { note: "typed" } },
  { table: "vendorNotes", key: ["id"], label: "Typed notes", fields: { body: "typed" } },
  { table: "paymentHolds", key: ["id"], label: "Typed notes", fields: { notes: "typed", releaseReason: "typed" } },
  { table: "invoiceKeptDifferences", key: ["id"], label: "Typed notes", fields: { reason: "typed", cancelReason: "typed" } },
  { table: "invoiceTotalChecks", key: ["id"], label: "Typed notes", fields: { reason: "typed" } },
  { table: "notificationMessages", key: ["id"], label: "Typed notes", recent: "createdAt", fields: { payload: "json" } },
];

/** JSON in this module that holds no SKU, and why (the same kind of list as notSkus in modules/skuChange/places.js). */
const notSkus = {
  "invoiceterms.termsjson": "payment terms",
  "vendoragreements.termsjson": "payment terms",
  "vendorbankaccounts.paymentmethods": "payment methods",
  "purchasingcontrolruns.checksjson": "results of the nightly checks: names, numbers and ids; searched",
  "purchasingcontrolruns.waitingjson": "results of the nightly checks: names, numbers and ids; searched",
  "purchasingfeatureflags.nameduserids": "user ids",
  "purchasingsettings.valuejson": "settings",
  "purchasingsettingsaudit.*": "changes of settings",
};

module.exports = { places, notSkus };
