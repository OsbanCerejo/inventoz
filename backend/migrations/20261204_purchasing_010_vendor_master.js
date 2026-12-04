"use strict";

// Vendor Master (owner requirement of Dec 4, §4–§9). Additive only.
// invoiceTrackerVendors stays the one canonical vendor table: same ids, same name/normalizedName, so the
// Invoice Tracker keeps working unchanged. Everything here extends it; nothing duplicates it.
// Sensitive identifiers (tax id, bank details) are stored encrypted by the application (AES-256-GCM, key
// outside the database); the database only ever sees ciphertext plus the last four characters.

const statements = [
  // 1. Lookup lists (ADR 007: business lists are tables, not fixed codes).
  `CREATE TABLE vendorCategories (
     code VARCHAR(40) NOT NULL PRIMARY KEY,
     label VARCHAR(100) NOT NULL,
     isActive TINYINT(1) NOT NULL DEFAULT 1,
     sortOrder INT NOT NULL DEFAULT 0,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `INSERT INTO vendorCategories (code, label, sortOrder) VALUES
     ('distributor','Distributor',10),('wholesaler','Wholesaler',20),('manufacturer','Manufacturer',30),
     ('brand_direct','Brand direct',40),('liquidator','Liquidator / closeout',50),('marketplace_seller','Marketplace seller',60),
     ('service_provider','Service provider',70),('other','Other',99)`,
  `CREATE TABLE contactRoles (
     code VARCHAR(40) NOT NULL PRIMARY KEY,
     label VARCHAR(100) NOT NULL,
     isActive TINYINT(1) NOT NULL DEFAULT 1,
     sortOrder INT NOT NULL DEFAULT 0
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `INSERT INTO contactRoles (code, label, sortOrder) VALUES
     ('sales_rep','Sales representative',10),('purchasing','Purchasing',20),('accounts_receivable','Accounts receivable',30),
     ('credit','Credit department',40),('shipping','Shipping',50),('customer_service','Customer service',60),
     ('management','Management',70),('other','Other',99)`,

  // 2. The canonical vendor record grows. Existing columns (id, name, normalizedName, ...) are untouched.
  `ALTER TABLE invoiceTrackerVendors
     ADD COLUMN vendorCode VARCHAR(32) NULL AFTER id,
     ADD COLUMN legalName VARCHAR(255) NULL AFTER name,
     ADD COLUMN status ENUM('prospective','active','inactive','merged') NOT NULL DEFAULT 'active',
     ADD COLUMN mergedIntoVendorId INT NULL,
     ADD COLUMN categoryCode VARCHAR(40) NULL,
     ADD COLUMN businessType VARCHAR(64) NULL,
     ADD COLUMN website VARCHAR(255) NULL,
     ADD COLUMN ourAccountNumber VARCHAR(64) NULL,
     ADD COLUMN relationshipStartDate DATE NULL,
     ADD COLUMN notes TEXT NULL,
     ADD COLUMN registrationInfo VARCHAR(255) NULL,
     ADD COLUMN taxClassification VARCHAR(64) NULL,
     ADD COLUMN taxIdEncrypted VARBINARY(512) NULL,
     ADD COLUMN taxIdLast4 CHAR(4) NULL,
     ADD COLUMN invoiceEmail VARCHAR(255) NULL,
     ADD COLUMN remittanceEmail VARCHAR(255) NULL,
     ADD COLUMN billingContactId INT NULL,
     ADD COLUMN remittanceContactId INT NULL,
     ADD COLUMN preferredPaymentMethod VARCHAR(32) NULL,
     ADD COLUMN currency CHAR(3) NOT NULL DEFAULT 'USD',
     ADD COLUMN billingInstructions TEXT NULL,
     ADD COLUMN deactivatedAt DATETIME NULL,
     ADD COLUMN deactivatedBy INT NULL,
     ADD COLUMN deactivationReason VARCHAR(500) NULL,
     ADD UNIQUE KEY itv_vendor_code (vendorCode),
     ADD KEY itv_status (status),
     ADD KEY itv_category (categoryCode),
     ADD CONSTRAINT itv_merged_into_fk FOREIGN KEY (mergedIntoVendorId) REFERENCES invoiceTrackerVendors (id),
     ADD CONSTRAINT itv_category_fk FOREIGN KEY (categoryCode) REFERENCES vendorCategories (code)`,
  // Stable human code for every existing vendor, derived from its permanent id.
  `UPDATE invoiceTrackerVendors SET vendorCode = CONCAT('V', LPAD(id, 5, '0')) WHERE vendorCode IS NULL`,

  // 3. Aliases: an alias belongs to exactly one vendor.
  `CREATE TABLE vendorAliases (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     alias VARCHAR(255) NOT NULL,
     normalizedAlias VARCHAR(255) NOT NULL,
     createdBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY va_normalized (normalizedAlias),
     KEY va_vendor (vendorId),
     CONSTRAINT va_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 4. Contacts, with several roles each, and per-topic channel routing with consent (future WhatsApp, SMS).
  `CREATE TABLE vendorContacts (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     name VARCHAR(160) NOT NULL,
     jobTitle VARCHAR(120) NULL,
     department VARCHAR(120) NULL,
     email VARCHAR(255) NULL,
     officePhone VARCHAR(40) NULL,
     officePhoneExt VARCHAR(10) NULL,
     mobileE164 VARCHAR(20) NULL,
     whatsappE164 VARCHAR(20) NULL,
     preferredChannel VARCHAR(16) NULL,
     isPrimary TINYINT(1) NOT NULL DEFAULT 0,
     status ENUM('active','inactive') NOT NULL DEFAULT 'active',
     notes TEXT NULL,
     createdBy INT NULL,
     lastUpdatedBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vc_vendor (vendorId),
     CONSTRAINT vc_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vc_mobile_e164 CHECK (mobileE164 IS NULL OR mobileE164 REGEXP '^[+][1-9][0-9]{6,14}$'),
     CONSTRAINT vc_whatsapp_e164 CHECK (whatsappE164 IS NULL OR whatsappE164 REGEXP '^[+][1-9][0-9]{6,14}$'),
     CONSTRAINT vc_channel CHECK (preferredChannel IS NULL OR preferredChannel IN ('email','phone','whatsapp','sms'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE vendorContactRoles (
     contactId INT NOT NULL,
     roleCode VARCHAR(40) NOT NULL,
     PRIMARY KEY (contactId, roleCode),
     CONSTRAINT vcr_contact_fk FOREIGN KEY (contactId) REFERENCES vendorContacts (id) ON DELETE CASCADE,
     CONSTRAINT vcr_role_fk FOREIGN KEY (roleCode) REFERENCES contactRoles (code)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE vendorContactSubscriptions (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     contactId INT NOT NULL,
     topic VARCHAR(64) NOT NULL,
     channel VARCHAR(16) NOT NULL,
     status ENUM('subscribed','opted_out') NOT NULL DEFAULT 'subscribed',
     consentSource VARCHAR(160) NULL,
     consentAt DATETIME NULL,
     optedOutAt DATETIME NULL,
     createdBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     UNIQUE KEY vcs_contact_topic_channel (contactId, topic, channel),
     CONSTRAINT vcs_contact_fk FOREIGN KEY (contactId) REFERENCES vendorContacts (id) ON DELETE CASCADE,
     CONSTRAINT vcs_channel CHECK (channel IN ('email','whatsapp','sms'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `ALTER TABLE invoiceTrackerVendors
     ADD CONSTRAINT itv_billing_contact_fk FOREIGN KEY (billingContactId) REFERENCES vendorContacts (id) ON DELETE SET NULL,
     ADD CONSTRAINT itv_remittance_contact_fk FOREIGN KEY (remittanceContactId) REFERENCES vendorContacts (id) ON DELETE SET NULL`,

  // 5. Addresses: any number per vendor; at most one active default per type (enforced by the database).
  `CREATE TABLE vendorAddresses (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     addressType VARCHAR(32) NOT NULL,
     label VARCHAR(120) NULL,
     line1 VARCHAR(255) NOT NULL,
     line2 VARCHAR(255) NULL,
     city VARCHAR(120) NULL,
     region VARCHAR(120) NULL,
     postalCode VARCHAR(32) NULL,
     countryCode CHAR(2) NOT NULL DEFAULT 'US',
     contactId INT NULL,
     isDefault TINYINT(1) NOT NULL DEFAULT 0,
     status ENUM('active','inactive') NOT NULL DEFAULT 'active',
     defaultKey VARCHAR(80) GENERATED ALWAYS AS (IF(isDefault = 1 AND status = 'active', CONCAT(vendorId, ':', addressType), NULL)) STORED,
     createdBy INT NULL,
     lastUpdatedBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vaddr_vendor (vendorId),
     UNIQUE KEY vaddr_default (defaultKey),
     CONSTRAINT vaddr_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vaddr_contact_fk FOREIGN KEY (contactId) REFERENCES vendorContacts (id) ON DELETE SET NULL,
     CONSTRAINT vaddr_type CHECK (addressType IN ('corporate','billing','remit_to','warehouse','shipping','returns','other'))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 6. Optional purchasing information, one row per vendor (no workflows built on it yet).
  `CREATE TABLE vendorPurchasingProfiles (
     vendorId INT NOT NULL PRIMARY KEY,
     minOrderValue DECIMAL(13,2) NULL,
     minOrderQty INT NULL,
     leadTimeDays INT NULL,
     casePackNotes VARCHAR(255) NULL,
     shippingTerms VARCHAR(255) NULL,
     freightArrangement VARCHAR(255) NULL,
     returnPolicy TEXT NULL,
     brandsSupplied TEXT NULL,
     categoriesSupplied TEXT NULL,
     priceListNotes TEXT NULL,
     purchasingNotes TEXT NULL,
     lastUpdatedBy INT NULL,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT vpp_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vpp_nonneg CHECK ((minOrderValue IS NULL OR minOrderValue >= 0) AND (minOrderQty IS NULL OR minOrderQty >= 0) AND (leadTimeDays IS NULL OR leadTimeDays >= 0))
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 7. Effective-dated agreements: terms and credit facilities. A change is a new row; history is kept and
  //    never applied retroactively (each invoice keeps its own terms snapshot, migration 020).
  `CREATE TABLE vendorAgreements (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     kind VARCHAR(32) NOT NULL,
     effectiveFrom DATE NOT NULL,
     effectiveTo DATE NULL,
     termsJson JSON NULL,
     creditLimit DECIMAL(13,2) NULL,
     exposureBasis ENUM('net','gross') NULL,
     creditLimitAction ENUM('warn','require_reason') NULL,
     reviewOn DATE NULL,
     expiresOn DATE NULL,
     conditions TEXT NULL,
     documentId INT NULL,
     supersedesId INT NULL,
     status ENUM('active','superseded','cancelled') NOT NULL DEFAULT 'active',
     createdBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vag_vendor_kind (vendorId, kind, effectiveFrom),
     CONSTRAINT vag_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vag_supersedes_fk FOREIGN KEY (supersedesId) REFERENCES vendorAgreements (id),
     CONSTRAINT vag_kind CHECK (kind IN ('terms','credit_facility','rebate','pricing','other')),
     CONSTRAINT vag_dates CHECK (effectiveTo IS NULL OR effectiveTo >= effectiveFrom),
     CONSTRAINT vag_limit CHECK (creditLimit IS NULL OR creditLimit >= 0)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE vendorCreditConfirmations (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     availableCredit DECIMAL(13,2) NOT NULL,
     confirmedOn DATE NOT NULL,
     source VARCHAR(160) NULL,
     notes TEXT NULL,
     documentId INT NULL,
     createdBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vcc_vendor (vendorId, confirmedOn),
     CONSTRAINT vcc_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // 8. Banking: encrypted identifiers, maker-checker approval, verification, history. Off by default (flag).
  `CREATE TABLE vendorBankAccounts (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     label VARCHAR(120) NULL,
     bankName VARCHAR(160) NOT NULL,
     beneficiaryName VARCHAR(160) NOT NULL,
     bankAddress TEXT NULL,
     accountNumberEnc VARBINARY(512) NULL,
     accountNumberLast4 CHAR(4) NULL,
     routingNumberEnc VARBINARY(512) NULL,
     routingNumberLast4 CHAR(4) NULL,
     ibanEnc VARBINARY(512) NULL,
     ibanLast4 CHAR(4) NULL,
     swiftBic VARCHAR(11) NULL,
     accountType VARCHAR(32) NULL,
     currency CHAR(3) NOT NULL DEFAULT 'USD',
     paymentMethods JSON NULL,
     intermediaryEnc VARBINARY(4096) NULL,
     instructionsEnc VARBINARY(8192) NULL,
     keyVersion SMALLINT NOT NULL DEFAULT 1,
     isDefault TINYINT(1) NOT NULL DEFAULT 0,
     status ENUM('pending_approval','active','inactive','rejected','superseded') NOT NULL DEFAULT 'pending_approval',
     verificationStatus ENUM('unverified','verified','failed') NOT NULL DEFAULT 'unverified',
     verifiedOn DATE NULL,
     verifiedBy INT NULL,
     verificationMethod VARCHAR(160) NULL,
     effectiveFrom DATE NULL,
     effectiveTo DATE NULL,
     supersedesId INT NULL,
     requestedBy INT NULL,
     requestedAt DATETIME(3) NULL,
     approvedBy INT NULL,
     approvedAt DATETIME(3) NULL,
     rejectedBy INT NULL,
     rejectedAt DATETIME(3) NULL,
     rejectionReason VARCHAR(500) NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY vba_vendor (vendorId, status),
     CONSTRAINT vba_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT vba_supersedes_fk FOREIGN KEY (supersedesId) REFERENCES vendorBankAccounts (id),
     CONSTRAINT vba_maker_checker CHECK (approvedBy IS NULL OR requestedBy IS NULL OR approvedBy <> requestedBy)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE vendorBankingAudit (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     bankAccountId INT NULL,
     action VARCHAR(32) NOT NULL,
     userId INT NULL,
     reason VARCHAR(500) NULL,
     occurredAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     KEY vbau_vendor (vendorId, occurredAt)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TRIGGER vendorBankingAudit_no_update BEFORE UPDATE ON vendorBankingAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'vendorBankingAudit is append-only'`,
  `CREATE TRIGGER vendorBankingAudit_no_delete BEFORE DELETE ON vendorBankingAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'vendorBankingAudit is append-only'`,

  // 9. Notes, protected documents (any owner: vendor, invoice, payment, agreement) and the audit trail.
  `CREATE TABLE vendorNotes (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     vendorId INT NOT NULL,
     body TEXT NOT NULL,
     pinned TINYINT(1) NOT NULL DEFAULT 0,
     createdBy INT NULL,
     createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     deletedAt DATETIME NULL,
     deletedBy INT NULL,
     KEY vn_vendor (vendorId, createdAt),
     CONSTRAINT vn_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE purchasingDocuments (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     ownerType VARCHAR(32) NOT NULL,
     ownerId INT NOT NULL,
     vendorId INT NULL,
     kind VARCHAR(40) NOT NULL,
     sensitivity ENUM('normal','financial','banking','tax') NOT NULL DEFAULT 'normal',
     storageKey VARCHAR(255) NOT NULL,
     originalName VARCHAR(255) NOT NULL,
     mimeType VARCHAR(127) NULL,
     sizeBytes BIGINT NOT NULL,
     sha256 CHAR(64) NOT NULL,
     legacyRef VARCHAR(255) NULL,
     uploadedBy INT NULL,
     uploadedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     deletedAt DATETIME NULL,
     deletedBy INT NULL,
     deletedReason VARCHAR(500) NULL,
     UNIQUE KEY pd_storage_key (storageKey),
     KEY pd_owner (ownerType, ownerId),
     KEY pd_vendor (vendorId),
     CONSTRAINT pd_vendor_fk FOREIGN KEY (vendorId) REFERENCES invoiceTrackerVendors (id),
     CONSTRAINT pd_size CHECK (sizeBytes >= 0)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE purchasingEvents (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     occurredAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     userId INT NULL,
     action VARCHAR(64) NOT NULL,
     entityType VARCHAR(40) NOT NULL,
     entityId VARCHAR(64) NOT NULL,
     vendorId INT NULL,
     invoiceId INT NULL,
     beforeJson JSON NULL,
     afterJson JSON NULL,
     reason VARCHAR(500) NULL,
     requestId VARCHAR(64) NULL,
     KEY pe_entity (entityType, entityId),
     KEY pe_vendor (vendorId, occurredAt),
     KEY pe_invoice (invoiceId)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TRIGGER purchasingEvents_no_update BEFORE UPDATE ON purchasingEvents FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'purchasingEvents is append-only'`,
  `CREATE TRIGGER purchasingEvents_no_delete BEFORE DELETE ON purchasingEvents FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'purchasingEvents is append-only'`,
];

const NEW_TABLES = [
  "purchasingEvents",
  "purchasingDocuments",
  "vendorNotes",
  "vendorBankingAudit",
  "vendorBankAccounts",
  "vendorCreditConfirmations",
  "vendorAgreements",
  "vendorPurchasingProfiles",
  "vendorAddresses",
  "vendorContactSubscriptions",
  "vendorContactRoles",
  "vendorContacts",
  "vendorAliases",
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
    for (const table of NEW_TABLES) {
      // eslint-disable-next-line no-await-in-loop
      const [[row]] = await q(`SELECT COUNT(*) AS n FROM \`${table}\``);
      if (Number(row.n) > 0) throw new Error(`${table} has rows. Not dropping vendor master data.`);
    }
    const [[changed]] = await q(
      "SELECT COUNT(*) AS n FROM invoiceTrackerVendors WHERE status <> 'active' OR legalName IS NOT NULL OR taxIdEncrypted IS NOT NULL OR categoryCode IS NOT NULL OR invoiceEmail IS NOT NULL OR notes IS NOT NULL"
    );
    if (Number(changed.n) > 0) throw new Error("Vendors carry vendor-master data. Not dropping the new columns.");
    await q("DROP TRIGGER IF EXISTS purchasingEvents_no_update");
    await q("DROP TRIGGER IF EXISTS purchasingEvents_no_delete");
    await q("DROP TRIGGER IF EXISTS vendorBankingAudit_no_update");
    await q("DROP TRIGGER IF EXISTS vendorBankingAudit_no_delete");
    await q(`ALTER TABLE invoiceTrackerVendors
      DROP FOREIGN KEY itv_billing_contact_fk, DROP FOREIGN KEY itv_remittance_contact_fk,
      DROP FOREIGN KEY itv_merged_into_fk, DROP FOREIGN KEY itv_category_fk`);
    for (const table of NEW_TABLES) {
      // eslint-disable-next-line no-await-in-loop
      await q(`DROP TABLE \`${table}\``);
    }
    await q(`ALTER TABLE invoiceTrackerVendors
      DROP INDEX itv_vendor_code, DROP INDEX itv_status, DROP INDEX itv_category,
      DROP COLUMN vendorCode, DROP COLUMN legalName, DROP COLUMN status, DROP COLUMN mergedIntoVendorId,
      DROP COLUMN categoryCode, DROP COLUMN businessType, DROP COLUMN website, DROP COLUMN ourAccountNumber,
      DROP COLUMN relationshipStartDate, DROP COLUMN notes, DROP COLUMN registrationInfo, DROP COLUMN taxClassification,
      DROP COLUMN taxIdEncrypted, DROP COLUMN taxIdLast4, DROP COLUMN invoiceEmail, DROP COLUMN remittanceEmail,
      DROP COLUMN billingContactId, DROP COLUMN remittanceContactId, DROP COLUMN preferredPaymentMethod,
      DROP COLUMN currency, DROP COLUMN billingInstructions, DROP COLUMN deactivatedAt, DROP COLUMN deactivatedBy,
      DROP COLUMN deactivationReason`);
    await q("DROP TABLE contactRoles");
    await q("DROP TABLE vendorCategories");
  },
};
