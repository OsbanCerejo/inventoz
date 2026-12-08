"use strict";

// Release 5 (receiving in Purchasing).
// 1. The permission to receive invoices in Purchasing. Catalog only: nobody is granted it (decision R5-2 A, admins
//    only at first). Admins pass every permission check, as everywhere in Inventoz; the receiving feature flag still
//    applies to them. The owner ticks it per person on the Users page later, with no release. The Invoice Tracker keeps
//    its own permission (invoiceTracker.edit).
// 2. invoiceTrackerInboundRows.stockOnReceipt: whether a line's receipt added stock (1) or not (0). Written for every
//    line received after the receiving opening (scripts/purchasing/open-receiving.js); NULL for lines received before.
//    From the opening an item added later is received without stock even on an invoice that adds stock (decision
//    R5-5), so "Add to stock" can no longer tell from the invoice alone whether a line's stock is in.

const PERMISSIONS = [["receiving", "receive", "Receiving: receive invoices in Purchasing"]];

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
    await queryInterface.sequelize.query("ALTER TABLE invoiceTrackerInboundRows ADD COLUMN stockOnReceipt TINYINT(1) NULL");
  },

  async down(queryInterface) {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });
    const [[recorded]] = await q("SELECT COUNT(*) AS n FROM invoiceTrackerInboundRows WHERE stockOnReceipt IS NOT NULL");
    if (Number(recorded.n) > 0) throw new Error("Lines were received after the receiving opening. Not dropping what their receipts recorded.");
    const keys = rows().map((r) => r.key);
    const [granted] = await q(
      `SELECT COUNT(*) AS n FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId WHERE p.\`key\` IN (${keys.map(() => "?").join(", ")})`,
      keys
    );
    if (Number(granted[0].n) > 0) throw new Error("The receiving permission is granted to users. Not removing it.");
    await q("ALTER TABLE invoiceTrackerInboundRows DROP COLUMN stockOnReceipt");
    await queryInterface.bulkDelete("Permissions", { key: keys });
  },

  PERMISSIONS,
};
