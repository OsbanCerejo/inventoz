"use strict";

// Release 5.2 (the bill's total on every new invoice, decisions TT-1 to TT-8, docs/purchasing/build/RELEASE-5.2.md).
// 1. invoiceBillTotals: the total typed from the vendor's bill, one row per invoice. When there is one it is what the
//    invoice is for (what is owed); without one (every invoice before this release, and any entered in the Invoice
//    Tracker) the total is what the items add up to, as before. The Invoice Tracker's tables don't change, so the
//    Invoice Tracker, and the code before this release, keep working without seeing it.
// 2. invoiceTotalChecks: "Checked, with a reason" for a difference between the bill and the items (TT-5), for the exact
//    pair of amounts it was made on; a later change to either opens the alert again.

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(
      `CREATE TABLE invoiceBillTotals (
         invoiceId INT NOT NULL PRIMARY KEY,
         billTotal DECIMAL(13,2) NOT NULL,
         createdBy INT NULL,
         createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updatedBy INT NULL,
         updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         CONSTRAINT ibt_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTrackerInvoices (id),
         CONSTRAINT ibt_amount CHECK (billTotal >= 0)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    await q(
      `CREATE TABLE invoiceTotalChecks (
         id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         invoiceId INT NOT NULL,
         billTotal DECIMAL(13,2) NOT NULL,
         itemsTotal DECIMAL(13,2) NOT NULL,
         reason VARCHAR(500) NOT NULL,
         checkedBy INT NULL,
         checkedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         KEY itc_invoice (invoiceId, billTotal, itemsTotal),
         CONSTRAINT itc_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTrackerInvoices (id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[typed]] = await q("SELECT COUNT(*) AS n FROM invoiceBillTotals");
    const [[checked]] = await q("SELECT COUNT(*) AS n FROM invoiceTotalChecks");
    if (Number(typed.n) > 0 || Number(checked.n) > 0) {
      throw new Error("Bill totals were typed or checked (they are what those invoices are for). Not removing them.");
    }
    await q("DROP TABLE invoiceTotalChecks");
    await q("DROP TABLE invoiceBillTotals");
  },
};
