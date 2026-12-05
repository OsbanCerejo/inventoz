"use strict";

// Release 2, owner decision R2-5 (Dec 4): items added later to an old invoice (the Invoice Tracker's retroactive
// items button) don't change what is owed by themselves. Purchasing flags the invoice as "total changed" and asks
// what to do; the answer "keep it as it is" is recorded here. The items' stock can be added once they are received.
// Additive: nothing changes for the Invoice Tracker.
//
// 1. invoiceKeptDifferences: a difference between the invoice total and its schedule that someone decided is not
//    owed (or, for a lower total, still owed), with the reason. The schedule follows total − kept differences.
//    Cancelling one (with a reason) puts the question back; nothing is deleted.
// 2. invoiceTrackerInboundRows.addedRetroactively marks the inbound rows the retroactive button creates. Those rows
//    are always received without adding stock (the invoice is record-only from then on). stockAdded* records
//    stock added for them afterwards, once, by someone who confirmed the items were never counted.
//    Existing rows are marked by matching them to their retroactive items (same invoice, SKU and price, created
//    in the same minute right after the item, and not received before the item was added): on the Nov 30 copy
//    that is exactly the 131 rows of the one invoice with retroactive items. The last condition keeps out an
//    original row with the same SKU and price (it was received before the invoice could be reopened); without it
//    an original row made in the same second as the item would match, and its stock could be added twice.

const BACKFILL_ADDED_LATER = `UPDATE invoiceTrackerInboundRows r SET r.addedRetroactively = 1
  WHERE r.addedRetroactively = 0 AND EXISTS (
    SELECT 1 FROM invoiceTrackerInvoiceItems it
     WHERE it.invoiceId = r.invoiceId AND it.addedRetroactively = 1 AND it.sku = r.sku AND it.unitPrice = r.unitPrice
       AND r.createdAt >= it.retroactivelyAddedAt AND r.createdAt < it.retroactivelyAddedAt + INTERVAL 1 MINUTE
       AND (r.inboundedAt IS NULL OR r.inboundedAt > it.retroactivelyAddedAt))`;

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`CREATE TABLE invoiceKeptDifferences (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       invoiceId INT NOT NULL,
       amount DECIMAL(13,2) NOT NULL,
       invoiceTotal DECIMAL(13,2) NOT NULL,
       scheduledTotal DECIMAL(13,2) NOT NULL,
       reason VARCHAR(500) NOT NULL,
       status ENUM('active','cancelled') NOT NULL DEFAULT 'active',
       createdBy INT NULL,
       createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
       cancelledBy INT NULL,
       cancelledAt DATETIME(3) NULL,
       cancelReason VARCHAR(500) NULL,
       KEY ikd_invoice (invoiceId, status),
       CONSTRAINT ikd_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTerms (invoiceId),
       CONSTRAINT ikd_amount CHECK (amount <> 0),
       CONSTRAINT ikd_cancelled CHECK ((status = 'cancelled') = (cancelledAt IS NOT NULL))
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await q(`ALTER TABLE invoiceTrackerInboundRows
               ADD COLUMN addedRetroactively TINYINT(1) NOT NULL DEFAULT 0,
               ADD COLUMN stockAddedQty INT NULL,
               ADD COLUMN stockAddedAt DATETIME(3) NULL,
               ADD COLUMN stockAddedBy INT NULL`);
    await q(BACKFILL_ADDED_LATER);
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[kept]] = await q("SELECT COUNT(*) AS n FROM invoiceKeptDifferences");
    if (Number(kept.n) > 0) throw new Error("invoiceKeptDifferences has rows. Not dropping these decisions.");
    const [[stock]] = await q("SELECT COUNT(*) AS n FROM invoiceTrackerInboundRows WHERE stockAddedAt IS NOT NULL");
    if (Number(stock.n) > 0) throw new Error("Stock was added for items added later. Not dropping that record.");
    await q("DROP TABLE invoiceKeptDifferences");
    await q(`ALTER TABLE invoiceTrackerInboundRows
               DROP COLUMN stockAddedBy, DROP COLUMN stockAddedAt, DROP COLUMN stockAddedQty, DROP COLUMN addedRetroactively`);
  },

  BACKFILL_ADDED_LATER,
};
