"use strict";

// Dec 16 (docs/purchasing/build/SHIPPING-PAYMENTS.md): paying for the shipping of an invoice.
// 1. invoiceShippingShares: a shipping charge by someone other than the invoice's vendor (a driver, FedEx) is a small
//    bill of its own under that shipper (a row of invoiceTrackerInvoices with no items). Each row here says how much of
//    it is for which invoice, so one trip can cover several invoices. The shares of a bill add up to its total.
// 2. invoiceShippingPayments: which payments applied to an invoice were for the shipping on that invoice's own bill
//    ("Pay shipping"). Only a mark: what is owed and paid is worked out exactly as before.
// Nothing existing changes, and the Invoice Tracker keeps working without seeing either table.

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(
      `CREATE TABLE invoiceShippingShares (
         id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
         shippingInvoiceId INT NOT NULL,
         invoiceId INT NOT NULL,
         amount DECIMAL(13,2) NOT NULL,
         createdBy INT NULL,
         createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         UNIQUE KEY iss_pair (shippingInvoiceId, invoiceId),
         KEY iss_invoice (invoiceId),
         CONSTRAINT iss_shipping_fk FOREIGN KEY (shippingInvoiceId) REFERENCES invoiceTrackerInvoices (id),
         CONSTRAINT iss_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTrackerInvoices (id),
         CONSTRAINT iss_amount CHECK (amount > 0)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    await q(
      `CREATE TABLE invoiceShippingPayments (
         applicationId INT NOT NULL PRIMARY KEY,
         createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         CONSTRAINT isp_application_fk FOREIGN KEY (applicationId) REFERENCES vendorApplications (id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[shares]] = await q("SELECT COUNT(*) AS n FROM invoiceShippingShares");
    const [[marks]] = await q("SELECT COUNT(*) AS n FROM invoiceShippingPayments");
    if (Number(shares.n) > 0 || Number(marks.n) > 0) {
      throw new Error("Shipping was recorded (which invoices it is for, or which payments were for it). Not removing it.");
    }
    await q("DROP TABLE invoiceShippingPayments");
    await q("DROP TABLE invoiceShippingShares");
  },
};
