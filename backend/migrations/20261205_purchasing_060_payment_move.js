"use strict";

// Release 2, the payment move (bundle B1; addendum §24.4 rows 7–8, §24.5, §24.7). Additive and dormant:
// nothing changes for the Invoice Tracker until the move transfers the payment write types to Purchasing.
//
// 1. invoiceTrackerInvoices.updatedAt becomes DATETIME(3). The Invoice Tracker's optimistic lock compares it
//    exactly; at one-second resolution a ledger write in the same second as a dialog opened was not detected
//    (pinned by test/invoiceTracker/invoices.test.js). Widening is lossless.
// 2. invoiceTrackerInvoices.paymentProjectionSeq: the ledger's projection increments it whenever it writes the
//    legacy payment fields. The guard below lets those fields change only together with it.
// 3. Guard triggers (active only once invoice.payment_status_fields / payments.record are owned by the
//    service): any other change to paymentStatus, paymentDate, paymentDueBy or partialPaymentAmount is refused,
//    a new invoice can't start as paid or partly paid, and the old partial-payment table takes no new rows or
//    changes. That stops an older build, a script or manual SQL from bypassing the ledger. A column, not a
//    session variable, marks the projection's writes, so a pooled connection can never carry the permission
//    over to another request.

const MOVED = (writeType) =>
  `EXISTS (SELECT 1 FROM purchasingAuthority WHERE writeType = '${writeType}' AND owner = 'service')`;

const PAYMENT_FIELDS_CHANGED = `NOT (OLD.paymentStatus <=> NEW.paymentStatus)
       OR NOT (OLD.paymentDate <=> NEW.paymentDate)
       OR NOT (OLD.paymentDueBy <=> NEW.paymentDueBy)
       OR NOT (OLD.partialPaymentAmount <=> NEW.partialPaymentAmount)`;

const TRIGGERS = [
  [
    "invoiceTrackerInvoices_payment_guard_update",
    `CREATE TRIGGER invoiceTrackerInvoices_payment_guard_update BEFORE UPDATE ON invoiceTrackerInvoices FOR EACH ROW
     BEGIN
       IF (${PAYMENT_FIELDS_CHANGED}) AND NEW.paymentProjectionSeq <=> OLD.paymentProjectionSeq
          AND ${MOVED("invoice.payment_status_fields")} THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payment fields are recorded in Purchasing now; change them through the ledger';
       END IF;
     END`,
  ],
  [
    "invoiceTrackerInvoices_payment_guard_insert",
    `CREATE TRIGGER invoiceTrackerInvoices_payment_guard_insert BEFORE INSERT ON invoiceTrackerInvoices FOR EACH ROW
     BEGIN
       IF (NEW.paymentStatus IN ('paid', 'partial') OR NEW.paymentDate IS NOT NULL
           OR COALESCE(NEW.partialPaymentAmount, 0) <> 0)
          AND ${MOVED("invoice.payment_status_fields")} THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payments are recorded in Purchasing now; a new invoice starts unpaid and its payments go through the ledger';
       END IF;
     END`,
  ],
  [
    "invoiceTrackerPartialPayments_guard_insert",
    `CREATE TRIGGER invoiceTrackerPartialPayments_guard_insert BEFORE INSERT ON invoiceTrackerPartialPayments FOR EACH ROW
     BEGIN
       IF ${MOVED("payments.record")} THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payments are recorded in Purchasing now; the old partial-payment log is read-only';
       END IF;
     END`,
  ],
  [
    "invoiceTrackerPartialPayments_guard_update",
    `CREATE TRIGGER invoiceTrackerPartialPayments_guard_update BEFORE UPDATE ON invoiceTrackerPartialPayments FOR EACH ROW
     BEGIN
       IF ${MOVED("payments.record")} THEN
         SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Payments are recorded in Purchasing now; the old partial-payment log is read-only';
       END IF;
     END`,
  ],
];

module.exports = {
  async up(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`ALTER TABLE invoiceTrackerInvoices
               MODIFY updatedAt DATETIME(3) NOT NULL,
               ADD COLUMN paymentProjectionSeq INT NOT NULL DEFAULT 0,
               ADD COLUMN paymentProjectedAt DATETIME(3) NULL`);
    for (const [, sql] of TRIGGERS) {
      // eslint-disable-next-line no-await-in-loop
      await q(sql);
    }
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[row]] = await q(
      "SELECT COUNT(*) AS n FROM purchasingAuthority WHERE writeType IN ('payments.record', 'invoice.payment_status_fields') AND owner = 'service'"
    );
    if (Number(row.n) > 0) {
      throw new Error("The payment move has run: the payment guard stays. Undoing it needs the reverse-cutover procedure.");
    }
    for (const [name] of TRIGGERS) {
      // eslint-disable-next-line no-await-in-loop
      await q(`DROP TRIGGER IF EXISTS ${name}`);
    }
    await q(`ALTER TABLE invoiceTrackerInvoices
               DROP COLUMN paymentProjectedAt,
               DROP COLUMN paymentProjectionSeq,
               MODIFY updatedAt DATETIME NOT NULL`);
  },
};
