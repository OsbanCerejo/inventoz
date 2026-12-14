"use strict";

// Checkpoint 3 of the permissions redesign (docs/security/CHECKPOINT3-PLAN.md section 7). Additive only, so the code
// shipped before this migration keeps working, and nothing changes for anyone after it: the switch starts at Off.
// - Users.accessVersion: goes up in the same transaction as any change that can alter a person's access (their roles,
//   their exceptions, a role's contents, being switched over or back), so every server process uses the new access on
//   the person's next request.
// - accessEnforcement: who is switched over to the new rules: person, since when, by whom, why; switching back ends
//   the row (kept for the history). At most one open row per person (openSlot = 1 while open, NULL once ended).
// - accessGrantAuthority: which roles a person other than the owner may give (empty at the start: only the owner
//   gives roles, decision 6 of Dec 14). At most one open row per person and role.
// - accessRoles.retiredAt / retiredBy: a role nobody holds can be retired; it is then no longer offered.
// - accessSettings enforceMode: off (nobody switched), some (the people with an open accessEnforcement row) or all
//   (everyone but the owner). Starts at off.
// - accessEnforcementHealth: per hour and server process, how many requests of switched people the new rules let
//   through, refused, and could not check (refused with "try again"). Kept apart from shadow mode's health so the
//   shadow page's "reporting" stays about shadow mode. Old rows are removed after 30 days.
// Today's tables (Users.role, Permissions, UserPermissions, opexAccess, Purchasing's) are not changed.

const tables = [
  `CREATE TABLE accessEnforcement (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     openSlot TINYINT NULL,
     reason VARCHAR(255) NOT NULL,
     startedBy INT NULL,
     startedAt DATETIME(3) NOT NULL,
     endedAt DATETIME(3) NULL,
     endedBy INT NULL,
     endReason VARCHAR(255) NULL,
     UNIQUE KEY access_enforcement_one_open (userId, openSlot),
     KEY access_enforcement_open (openSlot),
     CONSTRAINT access_enforcement_open_slot CHECK (openSlot IS NULL OR openSlot = 1),
     CONSTRAINT access_enforcement_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessGrantAuthority (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     roleId INT NOT NULL,
     openSlot TINYINT NULL,
     reason VARCHAR(255) NOT NULL,
     grantedBy INT NULL,
     grantedAt DATETIME(3) NOT NULL,
     revokedAt DATETIME(3) NULL,
     revokedBy INT NULL,
     revokeReason VARCHAR(255) NULL,
     UNIQUE KEY access_grant_authority_one_open (userId, roleId, openSlot),
     CONSTRAINT access_grant_authority_open_slot CHECK (openSlot IS NULL OR openSlot = 1),
     CONSTRAINT access_grant_authority_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE,
     CONSTRAINT access_grant_authority_role_fk FOREIGN KEY (roleId) REFERENCES accessRoles (id)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE accessEnforcementHealth (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     hour DATETIME NOT NULL,
     process VARCHAR(64) NOT NULL,
     allowed INT NOT NULL DEFAULT 0,
     refused INT NOT NULL DEFAULT 0,
     failures INT NOT NULL DEFAULT 0,
     lastError VARCHAR(255) NULL,
     lastSeenAt DATETIME(3) NOT NULL,
     UNIQUE KEY access_enforcement_health_hour (hour, process)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const columnExists = async (q, table, column) => {
  const [[row]] = await q.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = LOWER(:table) AND COLUMN_NAME = :column",
    { replacements: { table, column } }
  );
  return Number(row.n) === 1;
};

module.exports = {
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    await q.query("ALTER TABLE Users ADD COLUMN accessVersion INT NOT NULL DEFAULT 0");
    for (const sql of tables) {
      // eslint-disable-next-line no-await-in-loop
      await q.query(sql);
    }
    await q.query("ALTER TABLE accessRoles ADD COLUMN retiredAt DATETIME(3) NULL, ADD COLUMN retiredBy INT NULL");
    const now = new Date().toISOString().replace("T", " ").replace("Z", "");
    await q.query("INSERT INTO accessSettings (name, value, updatedBy, updatedAt) VALUES ('enforceMode', 'off', NULL, :now)", {
      replacements: { now },
    });
  },
  async down(queryInterface) {
    const q = queryInterface.sequelize;
    await q.query("DELETE FROM accessSettings WHERE name = 'enforceMode'");
    if (await columnExists(q, "accessRoles", "retiredBy")) await q.query("ALTER TABLE accessRoles DROP COLUMN retiredBy");
    if (await columnExists(q, "accessRoles", "retiredAt")) await q.query("ALTER TABLE accessRoles DROP COLUMN retiredAt");
    await q.query("DROP TABLE IF EXISTS accessEnforcementHealth");
    await q.query("DROP TABLE IF EXISTS accessGrantAuthority");
    await q.query("DROP TABLE IF EXISTS accessEnforcement");
    if (await columnExists(q, "Users", "accessVersion")) await q.query("ALTER TABLE Users DROP COLUMN accessVersion");
  },
};
