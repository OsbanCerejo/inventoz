"use strict";

// Operating Expenses (new module, built beside the old Operations Cost tables, which are not touched).
// Docs: docs/opex/RULES.md and docs/opex/GO-LIVE.md.
// - Occurrences are not stored: they are worked out from expenses, their dated versions and per-date entries.
// - opexHistory is append-only (triggers refuse UPDATE and DELETE).
// - opexAccess allows one owner (unique generated column). With no owner row the module stays closed to everyone,
//   admins included: the owner row is added by one SQL statement at go-live, with the owner's verified user id.
// - Money is DECIMAL(13,2); the code works in integer cents.

const TABLES = [
  "opexRequests",
  "opexAlertDismissals",
  "opexHistory",
  "opexBudgets",
  "opexOccurrenceEntries",
  "opexExpenseVersions",
  "opexExpenses",
  "opexSettings",
  "opexAccess",
  "opexCategories",
];

const DEFAULT_CATEGORIES = ["Wages", "Bonuses", "Rent", "Utilities", "Subscriptions & software", "Snacks & supplies", "Equipment", "Repairs & maintenance", "Damages & losses", "Other"];

const statements = [
  `CREATE TABLE opexCategories (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     name VARCHAR(80) NOT NULL,
     sortOrder INT NOT NULL DEFAULT 0,
     archivedAt DATETIME NULL,
     rowVersion INT NOT NULL DEFAULT 1,
     createdBy INT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY opex_category_name (name)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexAccess (
     userId INT NOT NULL PRIMARY KEY,
     level ENUM('owner','edit','view') NOT NULL,
     ownerSlot TINYINT GENERATED ALWAYS AS (IF(level = 'owner', 1, NULL)) STORED,
     grantedBy INT NULL,
     grantedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY opex_access_one_owner (ownerSlot),
     CONSTRAINT opex_access_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexSettings (
     id TINYINT NOT NULL PRIMARY KEY,
     recordsStartMonth CHAR(7) NOT NULL,
     alertsJson JSON NULL,
     rowVersion INT NOT NULL DEFAULT 1,
     updatedBy INT NULL,
     updatedAt DATETIME(3) NULL,
     CONSTRAINT opex_settings_single CHECK (id = 1)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexExpenses (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     kind ENUM('one_time','recurring','allocated') NOT NULL,
     name VARCHAR(120) NOT NULL,
     vendor VARCHAR(120) NULL,
     notes TEXT NULL,
     excludeFromTypical TINYINT(1) NOT NULL DEFAULT 0,
     deletedAt DATETIME(3) NULL,
     deletedBy INT NULL,
     deleteReason VARCHAR(500) NULL,
     rowVersion INT NOT NULL DEFAULT 1,
     createdBy INT NOT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     updatedBy INT NULL,
     updatedAt DATETIME(3) NULL,
     KEY opex_expense_name (name)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexExpenseVersions (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     expenseId INT NOT NULL,
     effectiveFrom DATE NOT NULL,
     active TINYINT(1) NOT NULL DEFAULT 1,
     categoryId INT NULL,
     amount DECIMAL(13,2) NULL,
     date DATE NULL,
     frequency ENUM('weekly','biweekly','monthly','quarterly','yearly') NULL,
     firstDate DATE NULL,
     isVariable TINYINT(1) NOT NULL DEFAULT 0,
     estimateMethod ENUM('average3','latest','manual') NULL,
     allocationMonths SMALLINT NULL,
     allocationStartMonth CHAR(7) NULL,
     UNIQUE KEY opex_version_date (expenseId, effectiveFrom),
     KEY opex_version_category (categoryId),
     CONSTRAINT opex_version_expense_fk FOREIGN KEY (expenseId) REFERENCES opexExpenses (id),
     CONSTRAINT opex_version_category_fk FOREIGN KEY (categoryId) REFERENCES opexCategories (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexOccurrenceEntries (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     expenseId INT NOT NULL,
     scheduledDate DATE NOT NULL,
     amount DECIMAL(13,2) NULL,
     movedToDate DATE NULL,
     skipped TINYINT(1) NOT NULL DEFAULT 0,
     note VARCHAR(500) NULL,
     updatedBy INT NOT NULL,
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY opex_entry_date (expenseId, scheduledDate),
     CONSTRAINT opex_entry_expense_fk FOREIGN KEY (expenseId) REFERENCES opexExpenses (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexBudgets (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     categoryId INT NULL,
     categoryKey INT GENERATED ALWAYS AS (IFNULL(categoryId, 0)) STORED,
     fromMonth CHAR(7) NOT NULL,
     thisMonthOnly TINYINT(1) NOT NULL DEFAULT 0,
     amount DECIMAL(13,2) NULL,
     updatedBy INT NOT NULL,
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY opex_budget_slot (categoryKey, fromMonth, thisMonthOnly),
     CONSTRAINT opex_budget_category_fk FOREIGN KEY (categoryId) REFERENCES opexCategories (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexHistory (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     occurredAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     userId INT NOT NULL,
     action VARCHAR(40) NOT NULL,
     entityType ENUM('expense','category','budget','settings','access') NOT NULL,
     entityId INT NULL,
     changeKind ENUM('normal','late_entry','correction') NOT NULL DEFAULT 'normal',
     reason VARCHAR(500) NULL,
     affectedMonths JSON NULL,
     earliestAffectedDate DATE NULL,
     effectJson JSON NULL,
     beforeJson JSON NULL,
     afterJson JSON NULL,
     requestId VARCHAR(64) NULL,
     KEY opex_history_entity (entityType, entityId, id),
     KEY opex_history_kind (changeKind, id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TRIGGER opexHistory_no_update BEFORE UPDATE ON opexHistory FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'opexHistory is append-only'`,
  `CREATE TRIGGER opexHistory_no_delete BEFORE DELETE ON opexHistory FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'opexHistory is append-only'`,
  `CREATE TABLE opexAlertDismissals (
     userId INT NOT NULL,
     alertKey VARCHAR(120) NOT NULL,
     fingerprint CHAR(64) NOT NULL,
     dismissedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     PRIMARY KEY (userId, alertKey)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE opexRequests (
     requestId VARCHAR(64) NOT NULL PRIMARY KEY,
     command VARCHAR(40) NOT NULL,
     payloadSha256 CHAR(64) NOT NULL,
     status ENUM('in_progress','succeeded') NOT NULL,
     resultJson JSON NULL,
     userId INT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     completedAt DATETIME(3) NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

module.exports = {
  TABLES,
  DEFAULT_CATEGORIES,

  async up(queryInterface) {
    for (const sql of statements) {
      // eslint-disable-next-line no-await-in-loop
      await queryInterface.sequelize.query(sql);
    }
    for (const [i, name] of DEFAULT_CATEGORIES.entries()) {
      // eslint-disable-next-line no-await-in-loop
      await queryInterface.sequelize.query("INSERT INTO opexCategories (name, sortOrder) VALUES (?, ?)", { replacements: [name, (i + 1) * 10] });
    }
  },

  // Refuses to drop anything once expenses or budgets have been entered: rolling back the code never needs this
  // (the tables are unused by older builds); it exists for a deploy that never went live.
  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    for (const table of ["opexExpenses", "opexBudgets", "opexHistory"]) {
      // eslint-disable-next-line no-await-in-loop
      const [[row]] = await q(`SELECT COUNT(*) AS n FROM \`${table}\``);
      if (Number(row.n) > 0) throw new Error(`${table} has rows. Not dropping Operating Expenses data.`);
    }
    await q("DROP TRIGGER IF EXISTS opexHistory_no_update");
    await q("DROP TRIGGER IF EXISTS opexHistory_no_delete");
    for (const table of TABLES) {
      // eslint-disable-next-line no-await-in-loop
      await q(`DROP TABLE IF EXISTS \`${table}\``);
    }
  },
};
