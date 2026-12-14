"use strict";

// Checkpoint 2 of the permissions redesign (docs/permissions/PERMISSIONS-DESIGN.md sections 2, 11, 12 and 15;
// docs/security/CHECKPOINT2-DEPLOY.md). New tables only: nothing existing is changed, and today's access system keeps
// deciding every request. Everything saved in these tables is a draft until checkpoint 3.
// - accessSettings: shadow mode on/off (off at first) and a counter that goes up with every draft access change.
// - accessRoles / accessRolePermissions: roles and their permissions (keys from core/access/catalog.js). The 13
//   starter roles below are seeded as first drafts; the owner edits them in Inventoz from then on.
// - accessUserRoles: draft roles per person, optionally until a date, always with a reason.
// - accessExceptions: draft "also allow" / "never allow" per person and permission, with a reason, optional dates.
// - accessReviewDecisions: the owner's approvals of gained permissions and accepted losses, with what they were based
//   on, so a later change shows them as outdated. Only ever added to.
// - accessShadowEvents / accessShadowHealth: shadow mode's counts (per day, person, route and outcome) and its health
//   per hour and server process. Old rows are removed after ACCESS_SHADOW_RETENTION_DAYS (30).
// All times are UTC.

const { QueryTypes } = require("sequelize");

const shipments = (platform, actions) => actions.map((a) => `${platform}.shipments.${a}`);


const STARTER_ROLES = [
  {
    name: "Owner",
    description: "Built in: the owner account holds everything. Can't be given to anyone or edited.",
    isSystem: true,
    assignable: false,
    permissions: [],
  },
  {
    name: "Operations Manager",
    description: "Runs the warehouse: products, inbound, orders, packing, TikTok and Whatnot, customer service, reports without money, managing people.",
    permissions: [
      "products.catalog.view", "products.catalog.create", "products.catalog.edit", "products.stock.adjust",
      "products.brands.view", "products.brands.create", "products.brands.edit", "products.priceScanner.use", "products.priceList.view",
      "inbound.shipments.view", "inbound.shipments.create", "inbound.shipments.edit",
      "orders.marketplace.view", "orders.marketplace.approve",
      "packing.scans.view", "packing.scans.record", "packing.analytics.view", "checklist.daily.use",
      "tiktok.shows.view", "tiktok.shows.create", ...shipments("tiktok", ["view", "import", "scan", "close", "removeLink", "reset"]), "tiktok.sortingAnalytics.view",
      "whatnot.shows.view", "whatnot.shows.create", ...shipments("whatnot", ["view", "import", "scan", "close", "removeLink", "reset"]), "whatnot.sortingAnalytics.view",
      "customerService.tickets.view", "customerService.tickets.create", "customerService.tickets.edit", "customerService.tickets.assign",
      "customerService.tickets.resolve", "customerService.tickets.archive",
      "hba.orders.view", "hba.orders.edit", "hba.listings.view",
      "access.users.view", "access.users.manage", "access.sessions.view", "access.sessions.end",
    ],
  },
  {
    name: "Warehouse Lead",
    description: "Products and stock, inbound, receiving, TikTok and Whatnot shipments, packing, checklists.",
    permissions: [
      "products.catalog.view", "products.stock.adjust", "products.brands.view", "products.priceScanner.use",
      "inbound.shipments.view", "inbound.shipments.create", "inbound.shipments.edit", "purchasing.receiving.receive",
      ...shipments("tiktok", ["view", "import", "scan", "close", "removeLink", "reset"]),
      ...shipments("whatnot", ["view", "import", "scan", "close", "removeLink", "reset"]),
      "packing.scans.view", "packing.scans.record", "checklist.daily.use",
    ],
  },
  {
    name: "Receiving Employee",
    description: "Inbound shipments and Purchasing receiving, products to look up, without costs.",
    permissions: [
      "inbound.shipments.view", "inbound.shipments.create", "inbound.shipments.edit", "purchasing.receiving.receive",
      "products.catalog.view", "products.brands.view", "checklist.daily.use",
    ],
  },
  {
    name: "Packer",
    description: "Packing mode, TikTok and Whatnot shipment scanning and closing.",
    permissions: [
      "packing.scans.view", "packing.scans.record",
      ...shipments("tiktok", ["view", "scan", "close"]), ...shipments("whatnot", ["view", "scan", "close"]),
      "checklist.daily.use",
    ],
  },
  {
    name: "Sorter",
    description: "Sorting screens and scanning, sorting analytics.",
    permissions: [
      ...shipments("tiktok", ["view", "scan"]), ...shipments("whatnot", ["view", "scan"]),
      "tiktok.sortingAnalytics.view", "whatnot.sortingAnalytics.view", "checklist.daily.use",
    ],
  },
  {
    name: "Listing Specialist",
    description: "Products and brands, sale prices, price list without costs, HBA website listings.",
    permissions: [
      "products.catalog.view", "products.catalog.create", "products.catalog.edit",
      "products.brands.view", "products.brands.create", "products.brands.edit",
      "products.priceScanner.use", "products.priceList.view", "hba.listings.view", "hba.listings.edit",
    ],
  },
  {
    name: "Purchasing Manager",
    description: "Vendors, invoices, receiving, documents, costs and vendor pricing; payments view only.",
    permissions: [
      "purchasing.vendors.view", "purchasing.vendors.create", "purchasing.vendors.edit", "purchasing.vendors.merge", "purchasing.vendors.export",
      "purchasing.invoices.view", "purchasing.invoices.create", "purchasing.invoices.edit", "purchasing.invoices.archive",
      "purchasing.receiving.receive", "purchasing.payments.view",
      "purchasing.documents.view", "purchasing.documents.viewFinancial", "purchasing.documents.upload",
      "invoiceTracker.invoices.view", "invoiceTracker.invoices.create", "invoiceTracker.invoices.edit",
      "products.catalog.view", "products.vendorPrices.view", "products.vendorPrices.create", "products.vendorPrices.edit",
      "products.priceList.view", "products.priceList.edit", "products.priceList.upload", "products.priceList.export",
      "data.costs.view", "data.vendorPricing.view",
    ],
  },
  {
    name: "Accounts",
    description: "Invoices, payments, credits, vendor balances, bank details, tax documents, financial files.",
    permissions: [
      "purchasing.invoices.view", "purchasing.invoices.create", "purchasing.invoices.edit",
      "purchasing.payments.view", "purchasing.payments.record", "purchasing.payments.reverse",
      "purchasing.credits.record", "purchasing.holds.manage", "purchasing.exports.download",
      "purchasing.vendors.view", "purchasing.vendorTax.view", "purchasing.banking.view", "purchasing.banking.edit", "purchasing.banking.approve",
      "purchasing.documents.view", "purchasing.documents.viewFinancial", "purchasing.documents.upload",
      "invoiceTracker.invoices.view", "invoiceTracker.invoices.edit",
      "data.vendorBalances.view", "data.payments.view", "data.bankDetails.view", "data.taxDocuments.view", "data.financialFiles.view",
    ],
  },
  {
    name: "Customer Service",
    description: "Tickets (own and unassigned), order lookup, customer details.",
    permissions: [
      "customerService.tickets.view", "customerService.tickets.create", "customerService.tickets.edit", "customerService.tickets.resolve",
      "orders.marketplace.view", "hba.orders.view", "products.catalog.view", "data.customers.view",
    ],
  },
  {
    name: "Live Show Host",
    description: "TikTok and Whatnot shows.",
    permissions: ["tiktok.shows.view", "tiktok.shows.create", "whatnot.shows.view", "whatnot.shows.create", "products.catalog.view"],
  },
  {
    name: "Reports Viewer",
    description: "Report pages without money.",
    permissions: ["packing.analytics.view", "tiktok.sortingAnalytics.view", "whatnot.sortingAnalytics.view"],
  },
  {
    name: "No Access",
    description: "Nothing. For new people until they are given a role.",
    permissions: [],
  },
];

const utc = () => new Date().toISOString().replace("T", " ").replace("Z", "");

const tables = [
  `CREATE TABLE accessSettings (
     name VARCHAR(64) NOT NULL PRIMARY KEY,
     value VARCHAR(255) NOT NULL,
     updatedBy INT NULL,
     updatedAt DATETIME(3) NOT NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessRoles (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     name VARCHAR(80) NOT NULL,
     description VARCHAR(500) NULL,
     isSystem TINYINT(1) NOT NULL DEFAULT 0,
     assignable TINYINT(1) NOT NULL DEFAULT 1,
     version INT NOT NULL DEFAULT 1,
     createdBy INT NULL,
     createdAt DATETIME(3) NOT NULL,
     updatedBy INT NULL,
     updatedAt DATETIME(3) NOT NULL,
     UNIQUE KEY access_roles_name (name)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessRolePermissions (
     roleId INT NOT NULL,
     permissionKey VARCHAR(100) NOT NULL,
     addedBy INT NULL,
     addedAt DATETIME(3) NOT NULL,
     PRIMARY KEY (roleId, permissionKey),
     CONSTRAINT access_role_permissions_role_fk FOREIGN KEY (roleId) REFERENCES accessRoles (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessUserRoles (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     roleId INT NOT NULL,
     roleVersion INT NOT NULL,
     reason VARCHAR(255) NOT NULL,
     startsAt DATETIME(3) NULL,
     expiresAt DATETIME(3) NULL,
     assignedBy INT NULL,
     assignedAt DATETIME(3) NOT NULL,
     removedAt DATETIME(3) NULL,
     removedBy INT NULL,
     removeReason VARCHAR(255) NULL,
     KEY access_user_roles_user (userId, removedAt),
     CONSTRAINT access_user_roles_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE,
     CONSTRAINT access_user_roles_role_fk FOREIGN KEY (roleId) REFERENCES accessRoles (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessExceptions (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     permissionKey VARCHAR(100) NOT NULL,
     effect ENUM('allow', 'deny') NOT NULL,
     reason VARCHAR(255) NOT NULL,
     carriedOver TINYINT(1) NOT NULL DEFAULT 0,
     startsAt DATETIME(3) NULL,
     expiresAt DATETIME(3) NULL,
     createdBy INT NULL,
     createdAt DATETIME(3) NOT NULL,
     revokedAt DATETIME(3) NULL,
     revokedBy INT NULL,
     revokeReason VARCHAR(255) NULL,
     KEY access_exceptions_user (userId, revokedAt),
     CONSTRAINT access_exceptions_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessReviewDecisions (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     permissionKey VARCHAR(100) NOT NULL,
     kind ENUM('gain', 'loss') NOT NULL,
     decision ENUM('approve', 'letGo') NOT NULL,
     reason VARCHAR(255) NOT NULL,
     basis CHAR(64) NOT NULL,
     catalogVersion VARCHAR(16) NOT NULL,
     policyVersion VARCHAR(16) NOT NULL,
     configVersion INT NOT NULL,
     decidedBy INT NULL,
     decidedAt DATETIME(3) NOT NULL,
     KEY access_review_decisions_user (userId, permissionKey, id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessShadowEvents (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     eventKey CHAR(40) NOT NULL,
     day DATE NOT NULL,
     userId INT NOT NULL DEFAULT 0,
     routeKey VARCHAR(255) NOT NULL,
     outcome VARCHAR(24) NOT NULL,
     configured TINYINT(1) NOT NULL DEFAULT 0,
     detail VARCHAR(500) NULL,
     catalogVersion VARCHAR(16) NULL,
     policyVersion VARCHAR(16) NULL,
     configVersion INT NULL,
     lastStatus SMALLINT NULL,
     count INT NOT NULL DEFAULT 0,
     firstAt DATETIME(3) NOT NULL,
     lastAt DATETIME(3) NOT NULL,
     UNIQUE KEY access_shadow_events_key (eventKey),
     KEY access_shadow_events_day (day),
     KEY access_shadow_events_outcome (outcome, day),
     KEY access_shadow_events_route (routeKey(191))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessShadowHealth (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     hour DATETIME NOT NULL,
     process VARCHAR(64) NOT NULL,
     evaluated INT NOT NULL DEFAULT 0,
     matchedAllow INT NOT NULL DEFAULT 0,
     matchedDeny INT NOT NULL DEFAULT 0,
     oldDenyNewAllow INT NOT NULL DEFAULT 0,
     oldAllowNewDeny INT NOT NULL DEFAULT 0,
     refusedInAction INT NOT NULL DEFAULT 0,
     errors INT NOT NULL DEFAULT 0,
     unmapped INT NOT NULL DEFAULT 0,
     notRoute INT NOT NULL DEFAULT 0,
     skipped INT NOT NULL DEFAULT 0,
     dropped INT NOT NULL DEFAULT 0,
     flushFailures INT NOT NULL DEFAULT 0,
     cacheMisses INT NOT NULL DEFAULT 0,
     pathMicros BIGINT NOT NULL DEFAULT 0,
     evalMicros BIGINT NOT NULL DEFAULT 0,
     maxEvalMicros INT NOT NULL DEFAULT 0,
     versions VARCHAR(64) NULL,
     lastError VARCHAR(255) NULL,
     lastSeenAt DATETIME(3) NOT NULL,
     UNIQUE KEY access_shadow_health_hour (hour, process),
     KEY access_shadow_health_seen (lastSeenAt)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const DROP_ORDER = [
  "accessShadowHealth",
  "accessShadowEvents",
  "accessReviewDecisions",
  "accessExceptions",
  "accessUserRoles",
  "accessRolePermissions",
  "accessRoles",
  "accessSettings",
];

module.exports = {
  STARTER_ROLES,
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    for (const sql of tables) {
      // eslint-disable-next-line no-await-in-loop
      await q.query(sql);
    }
    const now = utc();
    await q.query(
      "INSERT INTO accessSettings (name, value, updatedBy, updatedAt) VALUES ('shadowMode', 'off', NULL, :now), ('configVersion', '1', NULL, :now)",
      { replacements: { now } }
    );
    for (const role of STARTER_ROLES) {
      // eslint-disable-next-line no-await-in-loop
      const [id] = await q.query(
        `INSERT INTO accessRoles (name, description, isSystem, assignable, version, createdBy, createdAt, updatedBy, updatedAt)
         VALUES (:name, :description, :isSystem, :assignable, 1, NULL, :now, NULL, :now)`,
        { replacements: { name: role.name, description: role.description, isSystem: role.isSystem ? 1 : 0, assignable: role.assignable === false ? 0 : 1, now }, type: QueryTypes.INSERT }
      );
      for (const key of [...new Set(role.permissions)]) {
        // eslint-disable-next-line no-await-in-loop
        await q.query("INSERT INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt) VALUES (:id, :key, NULL, :now)", {
          replacements: { id, key, now },
        });
      }
    }
  },
  async down(queryInterface) {
    const q = queryInterface.sequelize;
    for (const table of DROP_ORDER) {
      // eslint-disable-next-line no-await-in-loop
      await q.query(`DROP TABLE IF EXISTS ${table}`);
    }
  },
};
