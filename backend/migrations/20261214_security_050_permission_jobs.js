"use strict";

// Permissions become jobs (docs/permissions/SCREENS-AND-PERMISSIONS.md, step 2). In the everyday areas the 77
// permissions of the first list were merged into 40 jobs (core/access/catalog.js); this moves what the database says
// to the new names:
// - accessRolePermissions: each role's old permissions are replaced by the jobs they belong to. A role that had any
//   part of a job now has the whole job (with the starter roles that only ever adds "See brands" to three of them).
// - accessExceptions: open "also allow" / "never allow" exceptions (not taken back) point at the job instead. An
//   allow on a part now allows the whole job; a deny on a part now denies the whole job.
// - accessRoles.version goes up for each role that changed, and the configuration counter goes up, so open pages
//   reload and every server process recomputes access. Users.accessVersion goes up for people switched over.
// - accessReviewDecisions are only ever added to and are not changed: a decision about an old permission no longer
//   matches any row, so the review asks again for the jobs it concerned.
// - The security history keeps the old names (catalog.js RETIRED gives their plain words).
// Every row moved is recorded in accessPermissionJobsMove with its old and new name, and each changed role's full
// permission list before the change, so `down` puts roles and exceptions back exactly. Role edits made after this
// change are undone for the roles it changed; exceptions added after it keep their job names (which the old code
// doesn't know, so they grant nothing there).
// Today's tables (Users.role, Permissions, UserPermissions) are not touched.

// Old key -> job, frozen on Dec 14 (catalog.js may change later; this change must not).
const MOVE = Object.freeze({
  "products.catalog.create": "products.catalog.edit",
  "products.listings.syncQuantities": "listings.bulk.run",
  "products.skus.merge": "products.catalog.delete",
  "products.brands.view": "products.catalog.view",
  "products.brands.create": "products.catalog.edit",
  "products.brands.edit": "products.catalog.edit",
  "products.vendorPrices.create": "products.vendorPrices.edit",
  "products.vendorPrices.delete": "products.catalog.delete",
  "products.priceList.upload": "products.priceList.edit",
  "products.priceList.deleteUpload": "products.catalog.delete",
  "products.priceList.export": "products.priceList.edit",
  "inbound.shipments.view": "inbound.shipments.receive",
  "inbound.shipments.create": "inbound.shipments.receive",
  "inbound.shipments.edit": "inbound.shipments.receive",
  "sales.records.create": "sales.records.edit",
  "sales.records.delete": "sales.records.edit",
  "packing.scans.view": "packing.scans.record",
  "packing.analytics.view": "reports.packing.view",
  "tiktok.shows.view": "shows.live.run",
  "tiktok.shows.create": "shows.live.run",
  "tiktok.shipments.view": "fulfillment.shipments.scan",
  "tiktok.shipments.import": "fulfillment.shipments.fix",
  "tiktok.shipments.scan": "fulfillment.shipments.scan",
  "tiktok.shipments.close": "fulfillment.shipments.close",
  "tiktok.shipments.removeLink": "fulfillment.shipments.fix",
  "tiktok.shipments.reset": "fulfillment.shipments.fix",
  "tiktok.analytics.view": "reports.sales.view",
  "tiktok.sortingAnalytics.view": "reports.sorting.view",
  "whatnot.shows.view": "shows.live.run",
  "whatnot.shows.create": "shows.live.run",
  "whatnot.shipments.view": "fulfillment.shipments.scan",
  "whatnot.shipments.import": "fulfillment.shipments.fix",
  "whatnot.shipments.scan": "fulfillment.shipments.scan",
  "whatnot.shipments.close": "fulfillment.shipments.close",
  "whatnot.shipments.removeLink": "fulfillment.shipments.fix",
  "whatnot.shipments.reset": "fulfillment.shipments.fix",
  "whatnot.analytics.view": "reports.sales.view",
  "whatnot.sortingAnalytics.view": "reports.sorting.view",
  "ebay.listings.view": "listings.ebay.manage",
  "ebay.listings.quantity": "listings.ebay.manage",
  "ebay.listings.price": "listings.ebay.manage",
  "ebay.listings.migrate": "listings.bulk.run",
  "ebay.orders.sync": "listings.bulk.run",
  "hba.analytics.view": "reports.hba.view",
  "customerService.tickets.view": "customerService.tickets.work",
  "customerService.tickets.create": "customerService.tickets.work",
  "customerService.tickets.edit": "customerService.tickets.work",
  "customerService.tickets.assign": "customerService.tickets.supervise",
  "customerService.tickets.resolve": "customerService.tickets.work",
  "customerService.tickets.archive": "customerService.tickets.supervise",
});

const MOVE_TABLE = `CREATE TABLE accessPermissionJobsMove (
   id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
   kind ENUM('roleBefore', 'exception') NOT NULL,
   roleId INT NULL,
   exceptionId INT NULL,
   oldKey VARCHAR(100) NOT NULL,
   newKey VARCHAR(100) NULL,
   addedBy INT NULL,
   addedAt DATETIME(3) NULL,
   movedAt DATETIME(3) NOT NULL,
   KEY access_permission_jobs_move_kind (kind, roleId)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const oldKeys = Object.keys(MOVE);
/** Job -> its old parts. */
const PARTS = Object.entries(MOVE).reduce((m, [old, job]) => ({ ...m, [job]: [...(m[job] || []), old] }), {});

// Rows are copied inside MySQL (INSERT ... SELECT), never read into JavaScript and written back: a date that makes the
// round trip can come back shifted by the connection's time zone.
module.exports = {
  MOVE,
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    await q.query(MOVE_TABLE);
    await q.transaction(async (transaction) => {
      const run = (sql, replacements = {}) => q.query(sql, { replacements, transaction });
      // Roles: keep each changed role's whole list as it was, then put the jobs in place of the old permissions.
      const [touched] = await run("SELECT DISTINCT roleId FROM accessRolePermissions WHERE permissionKey IN (:oldKeys)", { oldKeys });
      const roleIds = touched.map((r) => Number(r.roleId));
      if (roleIds.length) {
        await run(
          `INSERT INTO accessPermissionJobsMove (kind, roleId, oldKey, addedBy, addedAt, movedAt)
           SELECT 'roleBefore', roleId, permissionKey, addedBy, addedAt, NOW(3) FROM accessRolePermissions WHERE roleId IN (:roleIds)
           ORDER BY roleId, addedAt, permissionKey`,
          { roleIds }
        );
        for (const [job, parts] of Object.entries(PARTS)) {
          // eslint-disable-next-line no-await-in-loop
          await run("UPDATE accessPermissionJobsMove SET newKey = :job WHERE kind = 'roleBefore' AND oldKey IN (:parts)", { job, parts });
          // The earliest part's giver and time stand for the job: rows go in time order and later ones are ignored.
          // A role that already has the job keeps its own row.
          // eslint-disable-next-line no-await-in-loop
          await run(
            `INSERT IGNORE INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt)
             SELECT roleId, :job, addedBy, addedAt FROM accessRolePermissions
              WHERE roleId IN (:roleIds) AND permissionKey IN (:parts)
              ORDER BY roleId, addedAt, permissionKey`,
            { job, parts, roleIds }
          );
        }
        await run("DELETE FROM accessRolePermissions WHERE roleId IN (:roleIds) AND permissionKey IN (:oldKeys)", { roleIds, oldKeys });
        await run("UPDATE accessRoles SET version = version + 1, updatedAt = NOW(3) WHERE id IN (:roleIds)", { roleIds });
      }
      // Open exceptions: point them at the job.
      await run(
        `INSERT INTO accessPermissionJobsMove (kind, exceptionId, oldKey, movedAt)
         SELECT 'exception', id, permissionKey, NOW(3) FROM accessExceptions WHERE revokedAt IS NULL AND permissionKey IN (:oldKeys) ORDER BY id`,
        { oldKeys }
      );
      for (const [job, parts] of Object.entries(PARTS)) {
        // eslint-disable-next-line no-await-in-loop
        await run("UPDATE accessPermissionJobsMove SET newKey = :job WHERE kind = 'exception' AND oldKey IN (:parts)", { job, parts });
        // eslint-disable-next-line no-await-in-loop
        await run("UPDATE accessExceptions SET permissionKey = :job WHERE revokedAt IS NULL AND permissionKey IN (:parts)", { job, parts });
      }
      await run("UPDATE accessSettings SET value = CAST(value AS UNSIGNED) + 1, updatedAt = NOW(3) WHERE name = 'configVersion'");
      await run("UPDATE Users SET accessVersion = accessVersion + 1 WHERE id IN (SELECT userId FROM accessEnforcement WHERE openSlot = 1)");
    });
  },
  async down(queryInterface) {
    const q = queryInterface.sequelize;
    await q.transaction(async (transaction) => {
      const run = (sql, replacements = {}) => q.query(sql, { replacements, transaction });
      const [touched] = await run("SELECT DISTINCT roleId FROM accessPermissionJobsMove WHERE kind = 'roleBefore'");
      const roleIds = touched.map((r) => Number(r.roleId));
      if (roleIds.length) {
        await run("DELETE FROM accessRolePermissions WHERE roleId IN (:roleIds)", { roleIds });
        await run(
          `INSERT IGNORE INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt)
           SELECT roleId, oldKey, addedBy, addedAt FROM accessPermissionJobsMove WHERE kind = 'roleBefore' ORDER BY id`
        );
        await run("UPDATE accessRoles SET version = version + 1, updatedAt = NOW(3) WHERE id IN (:roleIds)", { roleIds });
      }
      await run(
        `UPDATE accessExceptions e JOIN accessPermissionJobsMove m ON m.kind = 'exception' AND m.exceptionId = e.id
            SET e.permissionKey = m.oldKey`
      );
      await run("UPDATE accessSettings SET value = CAST(value AS UNSIGNED) + 1, updatedAt = NOW(3) WHERE name = 'configVersion'");
      await run("UPDATE Users SET accessVersion = accessVersion + 1 WHERE id IN (SELECT userId FROM accessEnforcement WHERE openSlot = 1)");
    });
    await q.query("DROP TABLE IF EXISTS accessPermissionJobsMove");
  },
};
