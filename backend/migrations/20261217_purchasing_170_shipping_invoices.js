"use strict";

// Dec 17 (docs/purchasing/build/SHIPPING-PAYMENTS.md, "The Shipping section"): shippers' invoices are kept apart from the
// vendors' invoices, and linking one to the invoices it shipped is optional. Until now an invoice counted as a
// shipper's because it was linked (invoiceShippingShares); this table says it on its own, linked or not.
// Every shipper's invoice there is now is put in it. Nothing else changes.

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(
      `CREATE TABLE invoiceShippingBills (
         invoiceId INT NOT NULL PRIMARY KEY,
         createdBy INT NULL,
         createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         CONSTRAINT isb_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTrackerInvoices (id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    await q(
      `INSERT INTO invoiceShippingBills (invoiceId, createdBy, createdAt)
       SELECT shippingInvoiceId, MIN(createdBy), MIN(createdAt) FROM invoiceShippingShares GROUP BY shippingInvoiceId`
    );
  },

  // Refuses once a shipper's invoice isn't linked to anything: without this table it would look like an ordinary one.
  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[unlinked]] = await q(
      "SELECT COUNT(*) AS n FROM invoiceShippingBills b WHERE NOT EXISTS (SELECT 1 FROM invoiceShippingShares s WHERE s.shippingInvoiceId = b.invoiceId)"
    );
    if (Number(unlinked.n) > 0) throw new Error("Some shipping invoices are not linked to any invoice. Not removing the list of shipping invoices.");
    await q("DROP TABLE invoiceShippingBills");
  },
};
