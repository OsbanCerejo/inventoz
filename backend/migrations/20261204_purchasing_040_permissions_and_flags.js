"use strict";

// Permission catalog entries for Purchasing and the Vendor Master, plus the vendor-banking capability flag.
// Catalog only: nobody is granted anything (decision R-1 / P1-2). Admins pass every permission check, as
// everywhere in Inventoz; feature flags still apply to them.

const PERMISSIONS = [
  ["vendors", "view", "Vendors: view vendor profiles"],
  ["vendors", "create", "Vendors: create vendors"],
  ["vendors", "edit", "Vendors: edit vendor profiles, contacts, addresses, terms"],
  ["vendors", "merge", "Vendors: merge and deactivate vendors"],
  ["vendorTax", "view", "Vendors: see full tax identifiers"],
  ["vendorBanking", "view", "Vendor banking: see full bank details (every view is audited)"],
  ["vendorBanking", "edit", "Vendor banking: request new or changed bank details"],
  ["vendorBanking", "approve", "Vendor banking: approve bank detail changes requested by someone else"],
  ["purchasingDocuments", "view", "Purchasing documents: open normal documents"],
  ["purchasingDocuments", "financial", "Purchasing documents: open financial and tax documents"],
  ["purchasingDocuments", "upload", "Purchasing documents: upload documents"],
  ["payments", "view", "Payments: see balances, payments and credits"],
  ["payments", "record", "Payments: record payments and allocate them"],
  ["payments", "reverse", "Payments: reverse or fail payments"],
  ["credits", "record", "Credits: record credits and refunds and apply them"],
  ["holds", "manage", "Holds: place and release payment holds"],
  ["costs", "view", "Costs: see unit costs and averages"],
  ["purchasingSettings", "manage", "Purchasing: manage settings and terms templates"],
];
const MENUS = ["purchasing", "vendors"];

const rows = () => [
  ...PERMISSIONS.map(([resource, action, label]) => ({
    key: `${resource}.${action}`,
    scopeType: "resource_action",
    resource,
    action,
    menuKey: null,
    label,
  })),
  ...MENUS.map((menuKey) => ({ key: `menu.${menuKey}`, scopeType: "menu", resource: null, action: null, menuKey, label: `menu ${menuKey}` })),
];

module.exports = {
  async up(queryInterface) {
    const now = new Date();
    const all = rows();
    const [existing] = await queryInterface.sequelize.query(
      `SELECT \`key\` FROM \`Permissions\` WHERE \`key\` IN (${all.map(() => "?").join(", ")})`,
      { replacements: all.map((r) => r.key) }
    );
    const have = new Set(existing.map((r) => r.key));
    const toInsert = all.filter((r) => !have.has(r.key)).map((r) => ({ ...r, createdAt: now, updatedAt: now }));
    if (toInsert.length) await queryInterface.bulkInsert("Permissions", toInsert);

    // Capability flag: banking stays off until the owner turns it on, whatever the vendors area says.
    await queryInterface.sequelize.query(
      "INSERT IGNORE INTO purchasingFeatureFlags (area, mode, audience) VALUES ('vendor_banking', 'off', 'admins')"
    );
  },

  async down(queryInterface) {
    const keys = rows().map((r) => r.key);
    const [granted] = await queryInterface.sequelize.query(
      `SELECT COUNT(*) AS n FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId WHERE p.\`key\` IN (${keys.map(() => "?").join(", ")})`,
      { replacements: keys }
    );
    if (Number(granted[0].n) > 0) throw new Error("Purchasing permissions are granted to users. Not removing them.");
    await queryInterface.bulkDelete("Permissions", { key: keys });
    await queryInterface.sequelize.query("DELETE FROM purchasingFeatureFlags WHERE area = 'vendor_banking' AND mode = 'off'");
  },

  PERMISSIONS,
  MENUS,
};
