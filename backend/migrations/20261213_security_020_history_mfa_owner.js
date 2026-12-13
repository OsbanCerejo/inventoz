"use strict";

// Checkpoint 1 of the permissions redesign (docs/permissions/PERMISSIONS-DESIGN.md sections 4c, 6 and 9).
// New tables only, plus one nullable column on UserSessions, so the code shipped before this migration keeps working:
// - securityAudit / securityAuditHead: the security history. Insert-only (triggers refuse UPDATE and DELETE), each row
//   chained to the one before by a SHA-256 hash, numbered without gaps (seq).
// - userSecurity: per person, the owner marker (at most one owner: unique ownerSlot) and whether two-step sign-in is on.
// - mfaCredentials: security keys and passkeys (WebAuthn public keys) and authenticator apps (TOTP secret, encrypted).
// - mfaBackupCodes: one-time backup codes, bcrypt-hashed.
// - mfaChallenges: short-lived, single-use values of a sign-in step (WebAuthn challenges, a TOTP secret being set up,
//   the owner's console recovery code).
// - UserSessions.mfaAt: when this session last confirmed the second step.
//
// The owner: if Operating Expenses has exactly one active owner, that person becomes the Inventoz owner. Otherwise
// nobody is, and `node scripts/set-owner.js <email>` sets one.
//
// Triggers: production writes a binary log, where MySQL may refuse CREATE TRIGGER without the RDS setting
// log_bin_trust_function_creators. Then the triggers are skipped with a message, and the hash chain still shows any
// edit (scripts/verify-security-history.js, and the nightly check).

const GENESIS = "0".repeat(64);
const NO_TRIGGER_PRIVILEGE = new Set([1419, 1227, 1142]);

const tables = [
  `CREATE TABLE securityAudit (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     seq BIGINT NOT NULL,
     at DATETIME(3) NOT NULL,
     actorUserId INT NULL,
     actorSessionId VARCHAR(64) NULL,
     event VARCHAR(64) NOT NULL,
     targetType VARCHAR(32) NULL,
     targetId VARCHAR(64) NULL,
     details TEXT NULL,
     reason VARCHAR(255) NULL,
     ip VARCHAR(64) NULL,
     prevHash CHAR(64) NOT NULL,
     hash CHAR(64) NOT NULL,
     UNIQUE KEY security_audit_seq (seq),
     KEY security_audit_at (at),
     KEY security_audit_actor (actorUserId, at),
     KEY security_audit_target (targetType, targetId, at),
     KEY security_audit_event (event, at)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE securityAuditHead (
     id TINYINT NOT NULL PRIMARY KEY,
     lastSeq BIGINT NOT NULL,
     lastHash CHAR(64) NOT NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE userSecurity (
     userId INT NOT NULL PRIMARY KEY,
     ownerSlot TINYINT NULL,
     mfaEnabled TINYINT(1) NOT NULL DEFAULT 0,
     mfaEnabledAt DATETIME(3) NULL,
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
     UNIQUE KEY user_security_one_owner (ownerSlot),
     CONSTRAINT user_security_owner_slot CHECK (ownerSlot IS NULL OR ownerSlot = 1),
     CONSTRAINT user_security_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE mfaCredentials (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     type ENUM('webauthn','totp') NOT NULL,
     name VARCHAR(100) NOT NULL,
     credentialId VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NULL,
     publicKey VARBINARY(1024) NULL,
     counter BIGINT NOT NULL DEFAULT 0,
     transports VARCHAR(255) NULL,
     secret VARBINARY(255) NULL,
     lastStep BIGINT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     lastUsedAt DATETIME(3) NULL,
     revokedAt DATETIME(3) NULL,
     UNIQUE KEY mfa_credentials_credential_id (credentialId),
     KEY mfa_credentials_user (userId, revokedAt),
     CONSTRAINT mfa_credentials_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE mfaBackupCodes (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     codeHash VARCHAR(100) NOT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     usedAt DATETIME(3) NULL,
     KEY mfa_backup_codes_user (userId, usedAt),
     CONSTRAINT mfa_backup_codes_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE mfaChallenges (
     id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     userId INT NOT NULL,
     sessionId VARCHAR(64) NULL,
     purpose VARCHAR(24) NOT NULL,
     value TEXT NOT NULL,
     expiresAt DATETIME(3) NOT NULL,
     usedAt DATETIME(3) NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     KEY mfa_challenges_lookup (userId, purpose, usedAt, expiresAt),
     CONSTRAINT mfa_challenges_user_fk FOREIGN KEY (userId) REFERENCES Users (id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

const triggers = [
  `CREATE TRIGGER security_audit_no_update BEFORE UPDATE ON securityAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'securityAudit is insert-only'`,
  `CREATE TRIGGER security_audit_no_delete BEFORE DELETE ON securityAudit FOR EACH ROW
     SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'securityAudit is insert-only'`,
];

const errno = (error) => Number(error?.original?.errno || error?.parent?.errno || error?.errno || 0);

module.exports = {
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    for (const sql of tables) {
      // eslint-disable-next-line no-await-in-loop
      await q.query(sql);
    }
    await q.query("INSERT INTO securityAuditHead (id, lastSeq, lastHash) VALUES (1, 0, :genesis)", {
      replacements: { genesis: GENESIS },
    });
    await q.query("ALTER TABLE UserSessions ADD COLUMN mfaAt DATETIME(3) NULL");

    for (const sql of triggers) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await q.query(sql);
      } catch (error) {
        if (!NO_TRIGGER_PRIVILEGE.has(errno(error))) throw error;
        console.log(
          "securityAudit: triggers not created (this database user may not create triggers while binary logging is on). " +
            "The hash chain still shows any edit."
        );
        break;
      }
    }

    // The Operating Expenses owner, if there is exactly one active one, becomes the Inventoz owner.
    const [[opexTable]] = await q.query(
      "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'opexaccess'"
    );
    if (Number(opexTable.n) === 1) {
      const [owners] = await q.query(
        "SELECT o.userId AS userId FROM opexAccess o JOIN Users u ON u.id = o.userId WHERE o.level = 'owner' AND u.isActive = 1"
      );
      if (owners.length === 1) {
        await q.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:userId, 1)", {
          replacements: { userId: owners[0].userId },
        });
      }
    }
  },

  async down(queryInterface) {
    const q = queryInterface.sequelize;
    await q.query("DROP TRIGGER IF EXISTS security_audit_no_update");
    await q.query("DROP TRIGGER IF EXISTS security_audit_no_delete");
    const [[col]] = await q.query(
      "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'usersessions' AND COLUMN_NAME = 'mfaAt'"
    );
    if (Number(col.n) === 1) await q.query("ALTER TABLE UserSessions DROP COLUMN mfaAt");
    for (const table of ["mfaChallenges", "mfaBackupCodes", "mfaCredentials", "userSecurity", "securityAuditHead", "securityAudit"]) {
      // eslint-disable-next-line no-await-in-loop
      await q.query(`DROP TABLE IF EXISTS ${table}`);
    }
  },
};
