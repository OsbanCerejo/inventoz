"use strict";

// The Purchasing section's functional areas. One exposure flag each (purchasingFeatureFlags).
const AREAS = Object.freeze(["overview", "invoices", "receiving", "payments", "vendors", "reports", "settings", "corrections"]);

// Areas only admins may ever see (Release 5.3, decision SC-2): any other audience is refused when the flag is set.
const ADMIN_ONLY_AREAS = Object.freeze(["corrections"]);

// Capabilities: switches for one sensitive function inside an area, off until the owner enables them.
// vendor_banking: bank details on vendor profiles (migration 040).
const CAPABILITIES = Object.freeze(["vendor_banking"]);

const MODES = Object.freeze(["off", "read", "write"]);
const MODE_RANK = Object.freeze({ off: 0, read: 1, write: 2 });

// admins: users with role "admin". named: only the listed user ids. permitted: anyone, subject to permissions.
const AUDIENCES = Object.freeze(["admins", "named", "permitted"]);

// Who performs each kind of write (docs/purchasing/parallel-operation.md, table 24.3).
// legacy_route: the Invoice Tracker's own route writes directly, as today.
// service: the owning service writes; any screen, including the Invoice Tracker, must call it.
// none: a new kind of record that nothing writes yet.
const OWNERS = Object.freeze(["legacy_route", "service", "none"]);

const WRITE_TYPES = Object.freeze({
  "invoice.header_lines": "Invoice header and lines (create, edit)",
  "invoice.shipment_tracking": "Shipment status, tracking, item check",
  "invoice.due_dates": "Payment due dates",
  "invoice.payment_status_fields": "Legacy payment fields: paymentStatus, partialPaymentAmount, paymentDate",
  "invoice.archive": "Archive and restore (visibility only)",
  "receiving.stock_inbound": "Receiving: stock, Inbound, batches, log",
  "cost.acquisition": "Acquisition cost: vendor price rows and the average",
  "vendor.master": "Vendor master (name)",
  "vendor.profile_terms": "Vendor profile, terms and credit facility",
  "payments.record": "Payments, including partial payments",
  "credits.refunds_holds": "Credits, refunds, advances and holds",
  "documents.proofs_attachments": "Payment proofs and invoice attachments",
  "reminders.payment": "Payment reminder emails",
});

const STAGES = Object.freeze(["S0", "S1", "S2", "S3", "S4", "S5", "S6"]);

module.exports = { AREAS, ADMIN_ONLY_AREAS, CAPABILITIES, MODES, MODE_RANK, AUDIENCES, OWNERS, WRITE_TYPES, STAGES };
