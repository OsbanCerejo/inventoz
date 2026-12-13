"use strict";

// Who must use two-step sign-in, and the WebAuthn settings (design section 6a; owner decisions 1 and 3, Dec 13, 2026).
//
// Required: the owner, admins, and anyone holding a permission below (managing people or access, money, bank details,
// customer details). Everyone else may turn it on for themselves; once on, it is asked at every sign-in.
// MFA_ENFORCEMENT=on makes "required" bite: such a person can only set it up until they have. Off (the default), nobody
// is forced, so the owner can set it up and try it before switching it on for everyone required.
//
// WebAuthn (security keys, passkeys) is tied to the site's address:
//   WEBAUTHN_RP_ID    the frontend's host name (production default: inventoz-frontend.lprpnx.easypanel.host)
//   WEBAUTHN_ORIGINS  the frontend's full address(es), comma-separated (production default: https://<that host>)

const PRODUCTION_FRONTEND = "https://inventoz-frontend.lprpnx.easypanel.host";

const REQUIRED_PERMISSION_KEYS = Object.freeze([
  // Managing people and access
  "users.create",
  "users.edit",
  "users.delete",
  "purchasingSettings.manage",
  // Money: payments, balances, costs, bank and tax details, financial files, invoices, operating expenses
  "payments.view",
  "payments.record",
  "payments.reverse",
  "credits.record",
  "vendorBanking.view",
  "vendorBanking.edit",
  "vendorBanking.approve",
  "vendorTax.view",
  "costs.view",
  "purchasingDocuments.financial",
  "invoices.create",
  "invoices.edit",
  "invoices.archive",
  "invoiceTracker.view",
  "operationsCost.view",
  "operationsCost.edit",
  // Customer details: names, addresses, phone numbers
  "customerService.view",
  "orders.view",
  "hbaOrders.view",
]);

const enforcementOn = () => ["on", "true", "1", "yes"].includes(String(process.env.MFA_ENFORCEMENT || "").trim().toLowerCase());

const splitList = (raw) =>
  String(raw || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

const webauthnOrigins = () => {
  const explicit = splitList(process.env.WEBAUTHN_ORIGINS);
  if (explicit.length) return explicit;
  if (process.env.NODE_ENV === "production") return [PRODUCTION_FRONTEND];
  const cors = splitList(process.env.CORS_ORIGIN);
  return cors.length ? cors : ["http://localhost:5173"];
};

const webauthnRpId = () => {
  const explicit = String(process.env.WEBAUTHN_RP_ID || "").trim();
  if (explicit) return explicit;
  try {
    return new URL(webauthnOrigins()[0]).hostname;
  } catch (error) {
    return "localhost";
  }
};

const RP_NAME = "Inventoz";
/** A second step this recent lets a person do sensitive things without confirming again. */
const RECENT_MFA_MS = 10 * 60 * 1000;
/** Wrong codes or keys before a 15-minute pause (counted from the security history, so across every server). */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MINUTES = 15;

module.exports = {
  REQUIRED_PERMISSION_KEYS,
  enforcementOn,
  webauthnOrigins,
  webauthnRpId,
  RP_NAME,
  RECENT_MFA_MS,
  MAX_FAILURES,
  FAILURE_WINDOW_MINUTES,
  PRODUCTION_FRONTEND,
};
