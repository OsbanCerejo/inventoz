"use strict";

// Shared setup for the Vendor Master tests: the real Purchasing router (and, for compatibility tests, the real
// Invoice Tracker router) on a bare Express app with the test database. Every value is invented.

const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { createFeatureFlagService } = require("../../../modules/purchasing/flags/featureFlagService");

// Fictional bank and tax numbers. Tests assert these never appear outside the reveal endpoints.
const FAKE = Object.freeze({
  accountNumber: "000123456789",
  routingNumber: "011000015",
  iban: "GB82WEST12345698765432",
  taxId: "98-7654321",
  taxIdDigits: "987654321",
  intermediary: "Intermediary Test Bank, account 000555666777",
  instructions: "Reference 000999888777 on every wire",
});

const mountApp = ({ invoiceTracker = false } = {}) =>
  startApp((app) => {
    // eslint-disable-next-line global-require
    app.use("/api/purchasing", require("../../../modules/purchasing").router);
    // eslint-disable-next-line global-require
    if (invoiceTracker) app.use("/invoice-tracker", require("../../../routes/InvoiceTracker"));
  });

const checkSchema = (db) => schemaGuard.check(db.sequelize, { models: db });

const flagsFor = (db) => createFeatureFlagService({ sequelize: db.sequelize });

/** Turns an area or capability on for everyone permitted (permissions still apply). */
const setFlag = (db, actor, area, mode = "write", audience = "permitted") =>
  flagsFor(db).setFlag(area, { mode, audience, reason: `vendor tests: ${area} ${mode}` }, actor);

/** Grants catalog permissions ("vendors.view", ...) to a non-admin user. */
const grant = async (db, user, keys) => {
  const [perms] = await db.sequelize.query("SELECT id, `key` FROM Permissions WHERE `key` IN (:keys)", { replacements: { keys } });
  if (perms.length !== keys.length) throw new Error(`Unknown permission in ${keys.join(", ")}`);
  for (const p of perms) {
    // eslint-disable-next-line no-await-in-loop
    await db.sequelize.query(
      "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) VALUES (:userId, :permissionId, 1, NOW(), NOW())",
      { replacements: { userId: user.id, permissionId: p.id } }
    );
  }
  PermissionService.clearUserCache(user.id);
};

// reset() truncates Users, so ids repeat between tests; PermissionService caches by id for 60 s. Every new
// user therefore starts with a cleared cache entry.
const makeUser = async (db, permissions = []) => {
  const u = await createUser(db, { role: "listing" });
  PermissionService.clearUserCache(u.user.id);
  if (permissions.length) await grant(db, u.user, permissions);
  return u;
};

const makeAdmin = async (db) => {
  const u = await createUser(db, { role: "admin" });
  PermissionService.clearUserCache(u.user.id);
  return u;
};

/** A client bound to one user's token. */
const client = (app, who) => ({
  get: (path) => app.request("GET", path, { token: who?.token }),
  post: (path, body) => app.request("POST", path, { token: who?.token, body: body ?? {} }),
  put: (path, body) => app.request("PUT", path, { token: who?.token, body: body ?? {} }),
  del: (path, body) => app.request("DELETE", path, { token: who?.token, body: body ?? {} }),
});

const V = "/api/purchasing/vendors";

const count = async (db, sql, replacements) => Number((await db.sequelize.query(sql, { replacements }))[0][0].n);

/** A vendor the way the Invoice Tracker creates one (no vendorCode, model defaults). */
const legacyVendor = async (db, name) => {
  const row = await db.InvoiceTrackerVendor.create({ name, normalizedName: name.trim().replace(/\s+/g, " ").toLowerCase() });
  return row.id;
};

const legacyInvoice = async (db, vendorId, { invoiceNumber = `INV-${Math.floor(Math.random() * 1e9)}`, vendorName, orderDate = "2026-11-02", isArchived = false } = {}) => {
  const vendor = await db.InvoiceTrackerVendor.findByPk(vendorId);
  const inv = await db.InvoiceTrackerInvoice.create({
    vendorId,
    vendorName: vendorName || vendor.name,
    invoiceNumber,
    orderDate,
    isArchived,
  });
  return inv.id;
};

module.exports = { FAKE, mountApp, checkSchema, setFlag, grant, makeUser, makeAdmin, client, V, count, legacyVendor, legacyInvoice };
