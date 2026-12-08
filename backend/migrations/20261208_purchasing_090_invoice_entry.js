"use strict";

// Release 4 (invoice entry in Purchasing): the permissions to add, edit and archive invoices in Purchasing.
// Catalog only: nobody is granted anything (decision R4-2 A, admins only at first). Admins pass every permission
// check, as everywhere in Inventoz; the invoices feature flag still applies to them. The owner ticks them per person on
// the Users page later, with no release. The Invoice Tracker keeps its own permissions (invoiceTracker.*).

const PERMISSIONS = [
  ["invoices", "create", "Invoices: add invoices in Purchasing"],
  ["invoices", "edit", "Invoices: edit invoices in Purchasing"],
  ["invoices", "archive", "Invoices: archive and restore invoices in Purchasing"],
];

const rows = () =>
  PERMISSIONS.map(([resource, action, label]) => ({
    key: `${resource}.${action}`,
    scopeType: "resource_action",
    resource,
    action,
    menuKey: null,
    label,
  }));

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
  },

  async down(queryInterface) {
    const keys = rows().map((r) => r.key);
    const [granted] = await queryInterface.sequelize.query(
      `SELECT COUNT(*) AS n FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId WHERE p.\`key\` IN (${keys.map(() => "?").join(", ")})`,
      { replacements: keys }
    );
    if (Number(granted[0].n) > 0) throw new Error("Invoice entry permissions are granted to users. Not removing them.");
    await queryInterface.bulkDelete("Permissions", { key: keys });
  },

  PERMISSIONS,
};
