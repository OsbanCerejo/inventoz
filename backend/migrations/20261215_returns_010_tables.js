"use strict";

// Returns, release 1 (docs/returns/RETURNS-PLAN.md): the three tables and today's permission ticks.
//
//   returnPackages  one row per box that came back (tracking number, channel, order, status)
//   returnItems     one row per product line in a box (condition, and where it went: stock, hold shelf, thrown away...)
//   returnEvents    an add-only history of every action, with the request id that makes a double click harmless
//
// The ticks (Permissions rows) are new and given to nobody: until the owner ticks people, only admins see Returns.
// Nothing else is touched: no product, no stock, no role.

const PERMISSIONS = [
  { key: "returns.view", scopeType: "resource_action", resource: "returns", action: "view", menuKey: null, label: "Returns view" },
  { key: "returns.create", scopeType: "resource_action", resource: "returns", action: "create", menuKey: null, label: "Returns receive" },
  { key: "returns.edit", scopeType: "resource_action", resource: "returns", action: "edit", menuKey: null, label: "Returns decide" },
  { key: "menu.returns", scopeType: "menu", resource: null, action: null, menuKey: "returns", label: "menu returns" },
];

module.exports = {
  PERMISSIONS,

  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);

    await q(`CREATE TABLE IF NOT EXISTS returnPackages (
      id INT NOT NULL AUTO_INCREMENT,
      returnNumber VARCHAR(20) NULL,
      trackingNumber VARCHAR(100) NULL,
      trackingKey VARCHAR(100) NULL,
      carrier VARCHAR(20) NULL,
      noTrackingReason VARCHAR(30) NULL,
      channel VARCHAR(40) NOT NULL,
      orderNumber VARCHAR(100) NULL,
      buyer VARCHAR(150) NULL,
      customerReason VARCHAR(255) NULL,
      notes TEXT NULL,
      status VARCHAR(10) NOT NULL DEFAULT 'waiting',
      receivedAt DATETIME(3) NOT NULL,
      receivedBy INT NULL,
      openedAt DATETIME(3) NULL,
      openedBy INT NULL,
      finishedAt DATETIME(3) NULL,
      finishedBy INT NULL,
      createdAt DATETIME(3) NOT NULL,
      updatedAt DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY returnPackages_returnNumber (returnNumber),
      KEY returnPackages_trackingKey (trackingKey),
      KEY returnPackages_orderNumber (orderNumber),
      KEY returnPackages_status_received (status, receivedAt),
      KEY returnPackages_received (receivedAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await q(`CREATE TABLE IF NOT EXISTS returnItems (
      id INT NOT NULL AUTO_INCREMENT,
      packageId INT NOT NULL,
      sku VARCHAR(255) NULL,
      productName VARCHAR(255) NULL,
      description VARCHAR(255) NULL,
      quantity INT NOT NULL,
      itemCondition VARCHAR(20) NOT NULL,
      outcome VARCHAR(20) NOT NULL,
      stockSku VARCHAR(255) NULL,
      stockQuantity INT NULL,
      unitCost DECIMAL(10,2) NULL,
      decidedAt DATETIME(3) NULL,
      decidedBy INT NULL,
      decisionNote VARCHAR(255) NULL,
      splitFromId INT NULL,
      createdBy INT NULL,
      createdAt DATETIME(3) NOT NULL,
      updatedAt DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY returnItems_package (packageId),
      KEY returnItems_sku (sku),
      KEY returnItems_outcome_created (outcome, createdAt),
      CONSTRAINT returnItems_package_fk FOREIGN KEY (packageId) REFERENCES returnPackages (id) ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await q(`CREATE TABLE IF NOT EXISTS returnEvents (
      id BIGINT NOT NULL AUTO_INCREMENT,
      packageId INT NOT NULL,
      itemId INT NULL,
      action VARCHAR(40) NOT NULL,
      details JSON NULL,
      requestId VARCHAR(64) NULL,
      userId INT NULL,
      createdAt DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY returnEvents_requestId (requestId),
      KEY returnEvents_package (packageId, id),
      KEY returnEvents_item (itemId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const now = new Date();
    const keys = PERMISSIONS.map((p) => p.key);
    const [existing] = await queryInterface.sequelize.query(
      `SELECT \`key\` FROM \`Permissions\` WHERE \`key\` IN (${keys.map(() => "?").join(", ")})`,
      { replacements: keys }
    );
    const have = new Set((existing || []).map((r) => r.key));
    const rows = PERMISSIONS.filter((p) => !have.has(p.key)).map((p) => ({ ...p, createdAt: now, updatedAt: now }));
    if (rows.length) await queryInterface.bulkInsert("Permissions", rows);
  },

  async down(queryInterface) {
    const keys = PERMISSIONS.map((p) => p.key);
    const [rows] = await queryInterface.sequelize.query(
      `SELECT id FROM \`Permissions\` WHERE \`key\` IN (${keys.map(() => "?").join(", ")})`,
      { replacements: keys }
    );
    const ids = (rows || []).map((r) => r.id);
    if (ids.length) {
      await queryInterface.bulkDelete("UserPermissions", { permissionId: ids });
      await queryInterface.bulkDelete("Permissions", { key: keys });
    }
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS returnEvents");
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS returnItems");
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS returnPackages");
  },
};
