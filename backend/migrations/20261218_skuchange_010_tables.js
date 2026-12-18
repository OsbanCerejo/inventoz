"use strict";

// Change a SKU everywhere, release 1: renaming (docs/sku-change/SKU-CHANGE-PLAN.md).
//
//   skuChanges   the private record of every change (decision SK-1): old and new SKU, who, when, why. Only the owner's
//                page reads it. The nightly tidy-up uses it to move late rows of the old SKU.
//
// Purchasing's history (purchasingEvents) stays locked (decision SK-3). Its lock against updates now has one exception:
// the database connection of a SKU change that is running may change the text holding the SKU (entityId, beforeJson,
// afterJson, reason) and nothing else. A row is "running" only inside the change's own transaction, so nobody else ever
// sees it, and the lock closes by itself. Deleting stays refused always.
//
// No other table and no data is touched.

const LOCKED = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'purchasingEvents is append-only'";
// Every column of purchasingEvents except the four that may hold a SKU.
const FIXED = ["id", "occurredAt", "userId", "action", "entityType", "vendorId", "invoiceId", "requestId"];

const CLOSED_TRIGGER = `CREATE TRIGGER purchasingEvents_no_update BEFORE UPDATE ON purchasingEvents FOR EACH ROW
     ${LOCKED}`;
const SKU_CHANGE_TRIGGER = `CREATE TRIGGER purchasingEvents_no_update BEFORE UPDATE ON purchasingEvents FOR EACH ROW
     BEGIN
       IF NOT (EXISTS (SELECT 1 FROM skuChanges WHERE status = 'running' AND connectionId = CONNECTION_ID())
          AND ${FIXED.map((c) => `OLD.${c} <=> NEW.${c}`).join(" AND ")}) THEN
         ${LOCKED};
       END IF;
     END`;

module.exports = {
  FIXED,

  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`CREATE TABLE IF NOT EXISTS skuChanges (
      id INT NOT NULL AUTO_INCREMENT,
      oldSku VARCHAR(255) NOT NULL,
      newSku VARCHAR(255) NOT NULL,
      kind VARCHAR(10) NOT NULL DEFAULT 'rename',
      status VARCHAR(10) NOT NULL DEFAULT 'running',
      connectionId BIGINT UNSIGNED NULL,
      reason VARCHAR(500) NOT NULL,
      requestId VARCHAR(64) NOT NULL,
      userId INT NULL,
      product JSON NULL,
      counts JSON NULL,
      keptStickers INT NOT NULL DEFAULT 0,
      lateRows INT NOT NULL DEFAULT 0,
      followedUpAt DATETIME(3) NULL,
      createdAt DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY skuChanges_request (requestId),
      KEY skuChanges_old (oldSku),
      KEY skuChanges_new (newSku),
      KEY skuChanges_running (status, connectionId),
      CONSTRAINT skuChanges_status CHECK (status IN ('running', 'done'))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await q("DROP TRIGGER IF EXISTS purchasingEvents_no_update");
    try {
      await q(SKU_CHANGE_TRIGGER);
    } catch (error) {
      // Never leave the history without its lock.
      await q(CLOSED_TRIGGER);
      throw error;
    }
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[row]] = await q("SELECT COUNT(*) AS n FROM skuChanges");
    if (Number(row.n) > 0) throw new Error("skuChanges has rows: the only record of which SKUs were changed. Not dropping it.");
    await q("DROP TRIGGER IF EXISTS purchasingEvents_no_update");
    await q(CLOSED_TRIGGER);
    await q("DROP TABLE skuChanges");
  },
};
