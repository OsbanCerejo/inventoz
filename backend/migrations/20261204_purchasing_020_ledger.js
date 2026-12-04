"use strict";

// Vendor ledger (spec §11, addendum §4–§5). Additive only. Money is DECIMAL(13,2) here and integer cents in
// JavaScript (ADR 002). Maintained totals (appliedAmount, refundedAmount) are recalculated from rows inside
// the same transaction by LedgerService, and CHECK constraints refuse impossible single-row states.
// Composite foreign keys make the database itself refuse an allocation across two vendors.

const statements = [
  // The invoice table gets a composite unique key so obligations can reference (id, vendorId), plus the
  // fields the addendum adds. All 416 invoices in the Nov 30 copy have a vendorId.
  `ALTER TABLE invoiceTrackerInvoices
     ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'USD',
     ADD COLUMN isMigrated TINYINT(1) NOT NULL DEFAULT 0,
     ADD COLUMN balanceConfirmedAt DATETIME NULL,
     ADD COLUMN balanceConfirmedBy INT NULL,
     ADD UNIQUE KEY iti_id_vendor (id, vendorId)`,

  // One idempotency mechanism for every multi-row command (addendum §4).
  `CREATE TABLE purchasingRequests (
     requestId VARCHAR(64) NOT NULL PRIMARY KEY,
     command VARCHAR(64) NOT NULL,
     payloadSha256 CHAR(64) NOT NULL,
     status ENUM('in_progress','succeeded','failed') NOT NULL DEFAULT 'in_progress',
     resultJson JSON NULL,
     userId INT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     completedAt DATETIME(3) NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE creditCategories (
     code VARCHAR(40) NOT NULL PRIMARY KEY,
     label VARCHAR(100) NOT NULL,
     isActive TINYINT(1) NOT NULL DEFAULT 1,
     sortOrder INT NOT NULL DEFAULT 0,
     note VARCHAR(255) NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `INSERT INTO creditCategories (code, label, sortOrder) VALUES
     ('rebate','Rebate',10),('allowance','Allowance',20),('damaged_goods','Damaged goods',30),('shortage','Shortage',40),
     ('pricing_error','Pricing error',50),('freight','Freight',60),('returns','Returns',70),('goodwill','Goodwill',80),('other','Other',99)`,

  // The terms an invoice was bought on, captured once. Vendor defaults changing later never alter it.
  `CREATE TABLE invoiceTerms (
     invoiceId INT NOT NULL PRIMARY KEY,
     vendorId INT NOT NULL,
     agreementId INT NULL,
     termsJson JSON NOT NULL,
     basisDate DATE NULL,
     source ENUM('vendor_default','invoice_override','legacy_due_date','none') NOT NULL,
     capturedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     capturedBy INT NULL,
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     CONSTRAINT it_invoice_fk FOREIGN KEY (invoiceId, vendorId) REFERENCES invoiceTrackerInvoices (id, vendorId) ON UPDATE CASCADE,
     CONSTRAINT it_agreement_fk FOREIGN KEY (agreementId) REFERENCES vendorAgreements (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // What is owed and when: one row per due line or installment. Paid portions never move (addendum §4).
  `CREATE TABLE invoiceObligations (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     invoiceId INT NOT NULL,
     vendorId INT NOT NULL,
     scheduleVersion INT NOT NULL DEFAULT 1,
     seq INT NOT NULL,
     kind ENUM('single','deposit','installment','balance') NOT NULL DEFAULT 'single',
     dueDate DATE NULL,
     dueDateSource ENUM('terms','manual','extension','legacy') NOT NULL DEFAULT 'terms',
     amount DECIMAL(13,2) NOT NULL,
     appliedAmount DECIMAL(13,2) NOT NULL DEFAULT 0,
     originalAmount DECIMAL(13,2) NULL,
     splitOn DATE NULL,
     splitReason VARCHAR(255) NULL,
     status ENUM('active','superseded') NOT NULL DEFAULT 'active',
     supersededAt DATETIME(3) NULL,
     supersededBy INT NULL,
     supersededReason VARCHAR(255) NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY io_invoice_version_seq (invoiceId, scheduleVersion, seq),
     UNIQUE KEY io_id_vendor (id, vendorId),
     UNIQUE KEY io_id_invoice (id, invoiceId),
     KEY io_status_due (status, dueDate),
     KEY io_vendor (vendorId, status),
     CONSTRAINT io_invoice_fk FOREIGN KEY (invoiceId, vendorId) REFERENCES invoiceTrackerInvoices (id, vendorId) ON UPDATE CASCADE,
     CONSTRAINT io_amount CHECK (amount > 0),
     CONSTRAINT io_applied CHECK (appliedAmount >= 0 AND appliedAmount <= amount)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Payments, credit memos, refunds and legacy settlements: one table (ADR 004).
  `CREATE TABLE vendorTransactions (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     number VARCHAR(20) NULL,
     vendorId INT NOT NULL,
     type ENUM('payment','credit_memo','refund','legacy_settlement') NOT NULL,
     status ENUM('posted','failed','reversed','void') NOT NULL DEFAULT 'posted',
     amount DECIMAL(13,2) NOT NULL,
     appliedAmount DECIMAL(13,2) NOT NULL DEFAULT 0,
     refundedAmount DECIMAL(13,2) NOT NULL DEFAULT 0,
     currency CHAR(3) NOT NULL DEFAULT 'USD',
     transactionDate DATE NOT NULL,
     method VARCHAR(16) NULL,
     reference VARCHAR(120) NULL,
     memoNumber VARCHAR(64) NULL,
     categoryCode VARCHAR(40) NULL,
     reason VARCHAR(500) NULL,
     refundOfId INT NULL,
     sourceInvoiceId INT NULL,
     isLegacy TINYINT(1) NOT NULL DEFAULT 0,
     clearedOn DATE NULL,
     failedOn DATE NULL,
     reversedOn DATE NULL,
     statusReason VARCHAR(500) NULL,
     requestId VARCHAR(64) NULL,
     postedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     createdBy INT NULL,
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY vt_number (number),
     UNIQUE KEY vt_request (requestId),
     UNIQUE KEY vt_id_vendor (id, vendorId),
     UNIQUE KEY vt_memo (vendorId, type, memoNumber),
     KEY vt_vendor_status (vendorId, status, transactionDate),
     CONSTRAINT vt_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vt_category_fk FOREIGN KEY (categoryCode) REFERENCES creditCategories (code),
     CONSTRAINT vt_refund_of_fk FOREIGN KEY (refundOfId) REFERENCES vendorTransactions (id),
     CONSTRAINT vt_amount CHECK (amount > 0),
     CONSTRAINT vt_applied CHECK (appliedAmount >= 0 AND refundedAmount >= 0 AND appliedAmount + refundedAmount <= amount),
     CONSTRAINT vt_method CHECK (method IS NULL OR method IN ('ach','wire','check','card','zelle','cash','other'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Where value is applied. The two composite keys make cross-vendor allocation impossible.
  `CREATE TABLE vendorApplications (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     transactionId INT NOT NULL,
     obligationId INT NOT NULL,
     invoiceId INT NOT NULL,
     vendorId INT NOT NULL,
     amount DECIMAL(13,2) NOT NULL,
     appliedOn DATE NOT NULL,
     status ENUM('active','reversed') NOT NULL DEFAULT 'active',
     reversedOn DATE NULL,
     reversalMode ENUM('effective_today','correct_history') NULL,
     reversalReason VARCHAR(500) NULL,
     replacesId INT NULL,
     requestId VARCHAR(64) NULL,
     createdBy INT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     KEY va_txn (transactionId, status),
     KEY va_obligation (obligationId, status),
     KEY va_invoice (invoiceId),
     CONSTRAINT vap_txn_fk FOREIGN KEY (transactionId, vendorId) REFERENCES vendorTransactions (id, vendorId),
     CONSTRAINT vap_obligation_fk FOREIGN KEY (obligationId, vendorId) REFERENCES invoiceObligations (id, vendorId) ON UPDATE CASCADE,
     CONSTRAINT vap_invoice_fk FOREIGN KEY (invoiceId) REFERENCES invoiceTrackerInvoices (id),
     CONSTRAINT vap_replaces_fk FOREIGN KEY (replacesId) REFERENCES vendorApplications (id),
     CONSTRAINT vap_amount CHECK (amount > 0)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Why a credit exists (invoices, receipts, SKUs, agreements), separate from where its value is applied.
  `CREATE TABLE vendorTransactionLinks (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     transactionId INT NOT NULL,
     targetType VARCHAR(32) NOT NULL,
     targetId VARCHAR(64) NOT NULL,
     amount DECIMAL(13,2) NULL,
     note VARCHAR(500) NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vtl_txn (transactionId),
     KEY vtl_target (targetType, targetId),
     CONSTRAINT vtl_txn_fk FOREIGN KEY (transactionId) REFERENCES vendorTransactions (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // Holds never change what is owed; they withhold from the earliest-due amount (ADR 012).
  // The vendor follows the invoice through ph_invoice_fk alone. A second cascade path through the installment
  // (obligationId, vendorId) made MySQL refuse an Invoice Tracker vendor correction once any line hold existed;
  // (obligationId, invoiceId) never changes and still ties a line hold to an installment of the same invoice.
  `CREATE TABLE paymentHolds (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     invoiceId INT NOT NULL,
     vendorId INT NOT NULL,
     obligationId INT NULL,
     amount DECIMAL(13,2) NULL,
     reason VARCHAR(32) NOT NULL,
     notes VARCHAR(500) NULL,
     status ENUM('active','released') NOT NULL DEFAULT 'active',
     placedOn DATE NOT NULL,
     placedBy INT NULL,
     releasedOn DATE NULL,
     releasedBy INT NULL,
     releaseReason VARCHAR(500) NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     KEY ph_invoice (invoiceId, status),
     KEY ph_vendor (vendorId, status),
     CONSTRAINT ph_invoice_fk FOREIGN KEY (invoiceId, vendorId) REFERENCES invoiceTrackerInvoices (id, vendorId) ON UPDATE CASCADE,
     CONSTRAINT ph_obligation_fk FOREIGN KEY (obligationId, invoiceId) REFERENCES invoiceObligations (id, invoiceId),
     CONSTRAINT ph_amount CHECK (amount IS NULL OR amount > 0),
     CONSTRAINT ph_reason CHECK (reason IN ('missing','damaged','price','disputed_total','pending_credit','pending_approval','other'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // External system ids (QuickBooks, banks, portals) in one place (ADR 008).
  `CREATE TABLE externalRefs (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     \`system\` VARCHAR(32) NOT NULL,
     entityType VARCHAR(40) NOT NULL,
     entityId VARCHAR(64) NOT NULL,
     externalId VARCHAR(128) NOT NULL,
     syncedAt DATETIME NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY er_entity (\`system\`, entityType, entityId),
     UNIQUE KEY er_external (\`system\`, entityType, externalId)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const NEW_TABLES = [
  "externalRefs",
  "paymentHolds",
  "vendorTransactionLinks",
  "vendorApplications",
  "vendorTransactions",
  "invoiceObligations",
  "invoiceTerms",
  "creditCategories",
  "purchasingRequests",
];

module.exports = {
  async up(queryInterface) {
    for (const sql of statements) {
      // eslint-disable-next-line no-await-in-loop
      await queryInterface.sequelize.query(sql);
    }
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    for (const table of NEW_TABLES.filter((t) => t !== "creditCategories")) {
      // eslint-disable-next-line no-await-in-loop
      const [[row]] = await q(`SELECT COUNT(*) AS n FROM \`${table}\``);
      if (Number(row.n) > 0) throw new Error(`${table} has rows. Not dropping ledger data.`);
    }
    for (const table of NEW_TABLES) {
      // eslint-disable-next-line no-await-in-loop
      await q(`DROP TABLE \`${table}\``);
    }
    await q(`ALTER TABLE invoiceTrackerInvoices DROP INDEX iti_id_vendor,
      DROP COLUMN currency, DROP COLUMN isMigrated, DROP COLUMN balanceConfirmedAt, DROP COLUMN balanceConfirmedBy`);
  },
};
