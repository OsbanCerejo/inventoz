"use strict";

// Phase 0 security: scanning, linking, unlinking and closing TikTok and Whatnot shipments now need "edit" on the
// fulfillment page instead of "view" (routes/tiktokFulfillment.js, routes/whatnotFulfillment.js). So that nobody loses
// anything on the day, everyone who has "view" today also gets "edit". The owner can then untick "edit" for anyone who
// should only look. Admins are not touched (they pass every check).
//
// Exactly which people got "edit" is written to Logs (type "Security migration"; nothing is written when nobody needed
// it), and down() removes only those rows.

const PAIRS = [
  ["tiktokFulfillment.view", "tiktokFulfillment.edit"],
  ["whatnotFulfillment.view", "whatnotFulfillment.edit"],
];
const LOG_TYPE = "Security migration";
const LOG_ENTITY = "20261213_security_010_fulfillment_edit";

module.exports = {
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    const transaction = await q.transaction();
    try {
      const granted = {};
      for (const [viewKey, editKey] of PAIRS) {
        // eslint-disable-next-line no-await-in-loop
        const [rows] = await q.query(
          `SELECT DISTINCT up.userId AS userId, pe.id AS editId
             FROM UserPermissions up
             JOIN Permissions pv ON pv.id = up.permissionId AND pv.\`key\` = :viewKey
             JOIN Permissions pe ON pe.\`key\` = :editKey
             JOIN Users u ON u.id = up.userId
            WHERE up.allowed = 1
              AND u.role <> 'admin'
              AND NOT EXISTS (SELECT 1 FROM UserPermissions x WHERE x.userId = up.userId AND x.permissionId = pe.id)`,
          { replacements: { viewKey, editKey }, transaction }
        );
        const now = new Date();
        if (rows.length > 0) {
          // eslint-disable-next-line no-await-in-loop
          await queryInterface.bulkInsert(
            "UserPermissions",
            rows.map((r) => ({ userId: r.userId, permissionId: r.editId, allowed: true, createdAt: now, updatedAt: now })),
            { transaction }
          );
        }
        granted[editKey] = rows.map((r) => Number(r.userId)).sort((a, b) => a - b);
      }
      const anyone = Object.values(granted).some((ids) => ids.length > 0);
      if (anyone) {
        await queryInterface.bulkInsert(
          "Logs",
          [
            {
              timestamp: new Date(),
              type: LOG_TYPE,
              action: "grant",
              entityType: "migration",
              entityId: LOG_ENTITY,
              userId: null,
              metaData: JSON.stringify({ reason: "Fulfillment scanning now needs edit; everyone with view got edit", granted }),
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
          { transaction }
        );
      }
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },

  async down(queryInterface) {
    const q = queryInterface.sequelize;
    const [logs] = await q.query(
      "SELECT metaData FROM Logs WHERE type = :type AND entityId = :entity ORDER BY id DESC LIMIT 1",
      { replacements: { type: LOG_TYPE, entity: LOG_ENTITY } }
    );
    if (!logs.length) return;
    const meta = typeof logs[0].metaData === "string" ? JSON.parse(logs[0].metaData) : logs[0].metaData;
    for (const [editKey, userIds] of Object.entries((meta && meta.granted) || {})) {
      if (!Array.isArray(userIds) || userIds.length === 0) continue;
      // eslint-disable-next-line no-await-in-loop
      await q.query(
        `DELETE up FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId
          WHERE p.\`key\` = :editKey AND up.userId IN (:userIds)`,
        { replacements: { editKey, userIds } }
      );
    }
  },
};
