"use strict";

// Database access for checkpoint 1: userSecurity (owner marker, two-step sign-in on/off), mfaCredentials,
// mfaBackupCodes, mfaChallenges, UserSessions.mfaAt. Plain SQL; every caller checks securityTablesReady() first or runs
// after the migration.

const { QueryTypes } = require("sequelize");
const { securityTablesReady } = require("./ready");

const NONE = Object.freeze({ isOwner: false, mfaEnabled: false, mfaEnabledAt: null });

const createSecurityStore = ({ sequelize } = {}) => {
  const db = () => sequelize || require("../../models").sequelize;
  const q = async (sql, replacements = {}, transaction = undefined) => {
    const [rows] = await db().query(sql, { replacements, transaction });
    return rows;
  };

  const ready = () => securityTablesReady(db());

  /** { isOwner, mfaEnabled, mfaEnabledAt } for one user; all false before the migration. */
  const securityOf = async (userId, { transaction } = {}) => {
    if (!(await ready())) return NONE;
    const rows = await q(
      `SELECT ownerSlot, mfaEnabled, mfaEnabledAt FROM userSecurity WHERE userId = :userId${transaction ? " FOR UPDATE" : ""}`,
      { userId: Number(userId) },
      transaction
    );
    if (!rows.length) return NONE;
    return { isOwner: Number(rows[0].ownerSlot) === 1, mfaEnabled: Number(rows[0].mfaEnabled) === 1, mfaEnabledAt: rows[0].mfaEnabledAt };
  };

  /** The same for many users at once (the Users page). Map userId → { isOwner, mfaEnabled }. */
  const securityOfMany = async (userIds) => {
    const out = new Map();
    const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
    if (!ids.length || !(await ready())) return out;
    const rows = await q("SELECT userId, ownerSlot, mfaEnabled FROM userSecurity WHERE userId IN (:ids)", { ids });
    for (const r of rows) out.set(Number(r.userId), { isOwner: Number(r.ownerSlot) === 1, mfaEnabled: Number(r.mfaEnabled) === 1 });
    return out;
  };

  const ownerId = async () => {
    if (!(await ready())) return null;
    const rows = await q("SELECT userId FROM userSecurity WHERE ownerSlot = 1");
    return rows.length ? Number(rows[0].userId) : null;
  };

  const setMfaEnabled = async (userId, enabled, transaction) => {
    await q(
      `INSERT INTO userSecurity (userId, mfaEnabled, mfaEnabledAt) VALUES (:userId, :on, IF(:on = 1, NOW(3), NULL))
       ON DUPLICATE KEY UPDATE mfaEnabled = VALUES(mfaEnabled),
         mfaEnabledAt = IF(VALUES(mfaEnabled) = 1, COALESCE(mfaEnabledAt, NOW(3)), NULL)`,
      { userId: Number(userId), on: enabled ? 1 : 0 },
      transaction
    );
  };

  const setOwner = async (userId, transaction) => {
    await q("UPDATE userSecurity SET ownerSlot = NULL WHERE ownerSlot = 1", {}, transaction);
    await q(
      `INSERT INTO userSecurity (userId, ownerSlot) VALUES (:userId, 1) ON DUPLICATE KEY UPDATE ownerSlot = 1`,
      { userId: Number(userId) },
      transaction
    );
  };

  // Credentials

  const activeCredentials = async (userId, { transaction } = {}) =>
    q(
      `SELECT id, type, name, credentialId, publicKey, counter, transports, secret, lastStep, createdAt, lastUsedAt
         FROM mfaCredentials WHERE userId = :userId AND revokedAt IS NULL ORDER BY id`,
      { userId: Number(userId) },
      transaction
    );

  const addCredential = async (row, transaction) => {
    const [id] = await db().query(
      `INSERT INTO mfaCredentials (userId, type, name, credentialId, publicKey, counter, transports, secret, lastStep)
       VALUES (:userId, :type, :name, :credentialId, :publicKey, :counter, :transports, :secret, :lastStep)`,
      {
        replacements: {
          userId: Number(row.userId),
          type: row.type,
          name: String(row.name || "").slice(0, 100) || (row.type === "totp" ? "Authenticator app" : "Security key"),
          credentialId: row.credentialId || null,
          publicKey: row.publicKey || null,
          counter: Number(row.counter || 0),
          transports: row.transports && row.transports.length ? row.transports.join(",").slice(0, 255) : null,
          secret: row.secret || null,
          lastStep: row.lastStep === undefined ? null : row.lastStep,
        },
        transaction,
        type: QueryTypes.INSERT,
      }
    );
    return Number(id);
  };

  const credentialIdTaken = async (credentialId) =>
    (await q("SELECT id FROM mfaCredentials WHERE credentialId = :credentialId", { credentialId })).length > 0;

  /** Saves a security key's new signature counter; false if another sign-in already moved it on (a replay). */
  const advanceCounter = async (id, oldCounter, newCounter) => {
    const [, meta] = await db().query(
      "UPDATE mfaCredentials SET counter = :newCounter, lastUsedAt = NOW(3) WHERE id = :id AND counter = :oldCounter AND revokedAt IS NULL",
      { replacements: { id, oldCounter: Number(oldCounter), newCounter: Number(newCounter) } }
    );
    return affected(meta) === 1;
  };

  /** Uses a TOTP time step once: false if this step (or a later one) was already used with this app. */
  const useTotpStep = async (id, step) => {
    const [, meta] = await db().query(
      "UPDATE mfaCredentials SET lastStep = :step, lastUsedAt = NOW(3) WHERE id = :id AND revokedAt IS NULL AND (lastStep IS NULL OR lastStep < :step)",
      { replacements: { id, step } }
    );
    return affected(meta) === 1;
  };

  const revokeCredential = async (userId, id, transaction) => {
    const [, meta] = await db().query(
      "UPDATE mfaCredentials SET revokedAt = NOW(3) WHERE id = :id AND userId = :userId AND revokedAt IS NULL",
      { replacements: { id: Number(id), userId: Number(userId) }, transaction }
    );
    return affected(meta) === 1;
  };

  const revokeAllCredentials = async (userId, transaction) => {
    const [, meta] = await db().query("UPDATE mfaCredentials SET revokedAt = NOW(3) WHERE userId = :userId AND revokedAt IS NULL", {
      replacements: { userId: Number(userId) },
      transaction,
    });
    return affected(meta);
  };

  // Backup codes

  const replaceBackupCodes = async (userId, hashes, transaction) => {
    await q("DELETE FROM mfaBackupCodes WHERE userId = :userId", { userId: Number(userId) }, transaction);
    for (const codeHash of hashes) {
      // eslint-disable-next-line no-await-in-loop
      await q("INSERT INTO mfaBackupCodes (userId, codeHash) VALUES (:userId, :codeHash)", { userId: Number(userId), codeHash }, transaction);
    }
  };

  const unusedBackupCodes = async (userId) =>
    q("SELECT id, codeHash FROM mfaBackupCodes WHERE userId = :userId AND usedAt IS NULL ORDER BY id", { userId: Number(userId) });

  const useBackupCode = async (id) => {
    const [, meta] = await db().query("UPDATE mfaBackupCodes SET usedAt = NOW(3) WHERE id = :id AND usedAt IS NULL", {
      replacements: { id },
    });
    return affected(meta) === 1;
  };

  const backupCodesLeft = async (userId) =>
    Number((await q("SELECT COUNT(*) AS n FROM mfaBackupCodes WHERE userId = :userId AND usedAt IS NULL", { userId: Number(userId) }))[0].n);

  // Challenges (single use, short-lived)

  const addChallenge = async ({ userId, sessionId, purpose, value, ttlMs }, transaction) => {
    // Only the newest challenge of a kind counts: older unused ones of this person and session are retired.
    await q(
      `UPDATE mfaChallenges SET usedAt = NOW(3)
        WHERE userId = :userId AND purpose = :purpose AND usedAt IS NULL AND (sessionId <=> :sessionId)`,
      { userId: Number(userId), purpose, sessionId: sessionId || null },
      transaction
    );
    await q(
      `INSERT INTO mfaChallenges (userId, sessionId, purpose, value, expiresAt)
       VALUES (:userId, :sessionId, :purpose, :value, DATE_ADD(NOW(3), INTERVAL :ms * 1000 MICROSECOND))`,
      { userId: Number(userId), sessionId: sessionId || null, purpose, value, ms: Number(ttlMs) },
      transaction
    );
  };

  /** Takes the newest live challenge of this kind and marks it used, so it can't be used twice. Null if none. */
  const takeChallenge = async ({ userId, sessionId, purpose }) => {
    const rows = await q(
      `SELECT id, value FROM mfaChallenges
        WHERE userId = :userId AND purpose = :purpose AND usedAt IS NULL AND expiresAt > NOW(3) AND (sessionId <=> :sessionId)
        ORDER BY id DESC LIMIT 1`,
      { userId: Number(userId), purpose, sessionId: sessionId || null }
    );
    if (!rows.length) return null;
    const [, meta] = await db().query("UPDATE mfaChallenges SET usedAt = NOW(3) WHERE id = :id AND usedAt IS NULL", {
      replacements: { id: rows[0].id },
    });
    return affected(meta) === 1 ? rows[0].value : null;
  };

  /** Live challenges of one kind for a person, any session (the owner's console recovery codes). */
  const liveChallenges = async ({ userId, purpose }) =>
    q(
      `SELECT id, value FROM mfaChallenges WHERE userId = :userId AND purpose = :purpose AND usedAt IS NULL AND expiresAt > NOW(3)
        ORDER BY id DESC`,
      { userId: Number(userId), purpose }
    );

  const useChallenge = async (id) => {
    const [, meta] = await db().query("UPDATE mfaChallenges SET usedAt = NOW(3) WHERE id = :id AND usedAt IS NULL", {
      replacements: { id },
    });
    return affected(meta) === 1;
  };

  // Sessions

  // The database clock writes it and the database clock measures its age (UserSessionService.findSession: mfaAgeMs),
  // so a time-zone setting can never make a confirmation look older or newer than it is.
  const markSessionMfa = async (sessionId) => {
    await q("UPDATE UserSessions SET mfaAt = NOW(3) WHERE sessionId = :sessionId AND isActive = 1", { sessionId: String(sessionId) });
  };

  /** Wrong codes or keys for a person in the last `minutes` (from the security history). */
  const recentFailures = async (userId, minutes) =>
    Number(
      (
        await q(
          `SELECT COUNT(*) AS n FROM securityAudit
            WHERE event = 'mfa_failed' AND targetType = 'user' AND targetId = :id AND at > DATE_SUB(UTC_TIMESTAMP(3), INTERVAL :minutes MINUTE)`,
          { id: String(Number(userId)), minutes: Number(minutes) }
        )
      )[0].n
    );

  return {
    ready,
    securityOf,
    securityOfMany,
    ownerId,
    setMfaEnabled,
    setOwner,
    activeCredentials,
    addCredential,
    credentialIdTaken,
    advanceCounter,
    useTotpStep,
    revokeCredential,
    revokeAllCredentials,
    replaceBackupCodes,
    unusedBackupCodes,
    useBackupCode,
    backupCodesLeft,
    addChallenge,
    takeChallenge,
    liveChallenges,
    useChallenge,
    markSessionMfa,
    recentFailures,
  };
};

/** affectedRows from a mysql2 UPDATE result, whichever shape Sequelize hands back. */
function affected(meta) {
  if (meta === null || meta === undefined) return 0;
  if (typeof meta === "number") return meta;
  if (typeof meta.affectedRows === "number") return meta.affectedRows;
  return 0;
}

let shared = null;
const securityStore = () => {
  if (!shared) shared = createSecurityStore();
  return shared;
};

module.exports = { createSecurityStore, securityStore, NONE };
