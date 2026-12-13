"use strict";

// Two-step sign-in (design section 6). Three kinds of second step, all from established libraries:
// - security keys and passkeys (WebAuthn): @simplewebauthn/server checks every signature, origin and challenge;
// - authenticator apps (TOTP, 6-digit codes): otpauth; the secret is stored encrypted (core/crypto/fieldCipher), and
//   each 30-second code works once;
// - 10 one-time backup codes, bcrypt-hashed, shown once; the owner's console recovery code works the same way.
//
// A session confirms its second step once (UserSessions.mfaAt). Sensitive actions need a confirmation from the last 10
// minutes (requireRecentMfa in middleware/auth.js). Five wrong attempts in 15 minutes pause a person's second step for
// the rest of those 15 minutes, counted in the security history so every server sees it.

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const OTPAuth = require("otpauth");
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require("@simplewebauthn/server");
const fieldCipher = require("../crypto/fieldCipher");
const policy = require("./mfaPolicy");
const { securityStore } = require("./store");
const { securityAudit } = require("./audit");

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const TOTP_SETUP_TTL_MS = 10 * 60 * 1000;
const TOTP = { issuer: "Inventoz", algorithm: "SHA1", digits: 6, period: 30 };
const TOTP_CONTEXT = "mfaCredentials.secret";
const BACKUP_CODE_COUNT = 10;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const OPEX_CACHE_MS = 60 * 1000;

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

/** XXXXX-XXXXX from a 32-letter alphabet: 50 random bits. */
const newCode = () => {
  let s = "";
  for (let i = 0; i < 10; i += 1) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
const normalizeCode = (raw) => String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const describe = (c) => ({
  id: Number(c.id),
  type: c.type,
  name: c.name,
  createdAt: c.createdAt,
  lastUsedAt: c.lastUsedAt,
});

const createMfaService = ({ sequelize, store = securityStore(), audit = securityAudit() } = {}) => {
  const db = () => sequelize || require("../../models").sequelize;
  const opexCache = new Map();

  const onOpexList = async (userId) => {
    const hit = opexCache.get(userId);
    if (hit && Date.now() - hit.at < OPEX_CACHE_MS) return hit.value;
    let value = false;
    try {
      const [rows] = await db().query("SELECT 1 AS yes FROM opexAccess WHERE userId = :userId", { replacements: { userId: Number(userId) } });
      value = rows.length > 0;
    } catch (error) {
      value = false; // no Operating Expenses table in this database
    }
    if (opexCache.size > 2000) opexCache.clear();
    opexCache.set(userId, { at: Date.now(), value });
    return value;
  };

  /** Whether this person is in a group that must use two-step sign-in (whether or not MFA_ENFORCEMENT is on). */
  const isRequired = async (user, security) => {
    if (security && security.isOwner) return true;
    if (user.role === "admin") return true;
    const PermissionService = require("../../Services/PermissionService");
    const resolved = await PermissionService.resolveForUser(user);
    if (policy.REQUIRED_PERMISSION_KEYS.some((key) => resolved.allowedKeys.has(key))) return true;
    return onOpexList(user.id);
  };

  /** Null when the request may go on; otherwise why not: { code: "mfa_required", enroll }. */
  const gate = async (user, security, session) => {
    if (session && session.mfaAt) return null;
    const needs = security.mfaEnabled || (policy.enforcementOn() && (await isRequired(user, security)));
    if (!needs) return null;
    return { code: "mfa_required", enroll: !security.mfaEnabled };
  };

  // mfaAgeMs is measured by the database (UserSessionService.findSession), the same clock that wrote mfaAt.
  const recent = (session) =>
    Boolean(session && session.mfaAt && session.mfaAgeMs !== null && session.mfaAgeMs !== undefined && Number(session.mfaAgeMs) <= policy.RECENT_MFA_MS);

  const ctx = (req) => ({
    user: req.user,
    sessionId: req.sessionId,
    session: req.authSession,
    security: req.security,
    ip: req.authIp || null,
  });

  const failureGuard = async (userId) => {
    const failures = await store.recentFailures(userId, policy.FAILURE_WINDOW_MINUTES);
    if (failures >= policy.MAX_FAILURES) {
      throw httpError(429, `Too many wrong attempts. Wait ${policy.FAILURE_WINDOW_MINUTES} minutes, then try again.`, "mfa_paused");
    }
  };

  const failed = async (c, method, why) => {
    await audit.note({
      event: "mfa_failed",
      actor: { userId: c.user.id, sessionId: c.sessionId },
      target: { type: "user", id: c.user.id },
      details: { method, why },
      ip: c.ip,
    });
  };

  const confirmed = async (c, method, extra = {}) => {
    await store.markSessionMfa(c.sessionId);
    await audit.note({
      event: "mfa_confirmed",
      actor: { userId: c.user.id, sessionId: c.sessionId },
      target: { type: "user", id: c.user.id },
      details: { method, ...extra },
      ip: c.ip,
    });
  };

  /** Adding a key or app: the very first one needs only the password step; later ones need a recent second step. */
  const assertMayAddFactor = (c) => {
    if (!c.security.mfaEnabled) return;
    if (!recent(c.session)) {
      throw httpError(403, "Confirm with your security key or code first.", "mfa_recent_required");
    }
  };

  const makeBackupCodes = async () => {
    const codes = Array.from({ length: BACKUP_CODE_COUNT }, newCode);
    const hashes = await Promise.all(codes.map((code) => bcrypt.hash(normalizeCode(code), 10)));
    return { codes, hashes };
  };

  /** Saves a new key or app. The first one turns two-step sign-in on and makes the backup codes (returned once). */
  const saveFactor = async (c, credential) => {
    const first = !c.security.mfaEnabled;
    const backup = first ? await makeBackupCodes() : null;
    const id = await db().transaction(async (transaction) => {
      const newId = await store.addCredential({ ...credential, userId: c.user.id }, transaction);
      if (first) {
        await store.setMfaEnabled(c.user.id, true, transaction);
        await store.replaceBackupCodes(c.user.id, backup.hashes, transaction);
      }
      await audit.record(
        {
          event: "mfa_factor_added",
          actor: { userId: c.user.id, sessionId: c.sessionId },
          target: { type: "user", id: c.user.id },
          details: { factorId: newId, type: credential.type, name: credential.name || null, turnedOn: first, backupCodesMade: first },
          ip: c.ip,
        },
        { transaction }
      );
      return newId;
    });
    await store.markSessionMfa(c.sessionId);
    return { factorId: id, firstFactor: first, backupCodes: backup ? backup.codes : null };
  };

  // Status

  const status = async (c) => {
    const factors = await store.activeCredentials(c.user.id);
    return {
      enabled: c.security.mfaEnabled,
      required: await isRequired(c.user, c.security),
      enforced: policy.enforcementOn(),
      isOwner: c.security.isOwner,
      sessionConfirmed: Boolean(c.session && c.session.mfaAt),
      recentlyConfirmed: recent(c.session),
      factors: factors.map(describe),
      backupCodesLeft: c.security.mfaEnabled ? await store.backupCodesLeft(c.user.id) : 0,
      totpAvailable: fieldCipher.isAvailable(),
    };
  };

  // Security keys and passkeys

  const registrationOptions = async (c) => {
    assertMayAddFactor(c);
    const existing = (await store.activeCredentials(c.user.id)).filter((f) => f.type === "webauthn");
    const options = await generateRegistrationOptions({
      rpName: policy.RP_NAME,
      rpID: policy.webauthnRpId(),
      userName: c.user.email || c.user.username,
      userDisplayName: c.user.name || c.user.username || c.user.email,
      userID: new TextEncoder().encode(`inventoz-user-${c.user.id}`),
      attestationType: "none",
      excludeCredentials: existing.map((f) => ({ id: f.credentialId, transports: f.transports ? f.transports.split(",") : undefined })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    });
    await store.addChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "webauthn_register", value: options.challenge, ttlMs: CHALLENGE_TTL_MS });
    return options;
  };

  const registrationVerify = async (c, { response, name }) => {
    assertMayAddFactor(c);
    const expectedChallenge = await store.takeChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "webauthn_register" });
    if (!expectedChallenge) throw httpError(400, "This request has expired. Start adding the key again.", "challenge_expired");
    let result;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: policy.webauthnOrigins(),
        expectedRPID: policy.webauthnRpId(),
        requireUserVerification: false,
      });
    } catch (error) {
      throw httpError(400, "The security key's answer could not be checked. Try again.", "webauthn_invalid");
    }
    if (!result.verified || !result.registrationInfo) throw httpError(400, "The security key could not be added. Try again.", "webauthn_invalid");
    const { credential } = result.registrationInfo;
    if (await store.credentialIdTaken(credential.id)) throw httpError(409, "This security key is already registered.", "webauthn_duplicate");
    return saveFactor(c, {
      type: "webauthn",
      name: String(name || "").trim() || "Security key",
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports || [],
    });
  };

  const authenticationOptions = async (c) => {
    const keys = (await store.activeCredentials(c.user.id)).filter((f) => f.type === "webauthn");
    if (!keys.length) throw httpError(400, "No security key or passkey is set up on this account.", "no_webauthn");
    const options = await generateAuthenticationOptions({
      rpID: policy.webauthnRpId(),
      allowCredentials: keys.map((f) => ({ id: f.credentialId, transports: f.transports ? f.transports.split(",") : undefined })),
      userVerification: "preferred",
    });
    await store.addChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "webauthn_auth", value: options.challenge, ttlMs: CHALLENGE_TTL_MS });
    return options;
  };

  const authenticationVerify = async (c, { response }) => {
    await failureGuard(c.user.id);
    const expectedChallenge = await store.takeChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "webauthn_auth" });
    if (!expectedChallenge) throw httpError(400, "This request has expired. Try again.", "challenge_expired");
    const keys = (await store.activeCredentials(c.user.id)).filter((f) => f.type === "webauthn");
    const key = keys.find((f) => response && f.credentialId === response.id);
    if (!key) {
      await failed(c, "webauthn", "unknown_key");
      throw httpError(400, "This security key isn't registered on your account.", "webauthn_unknown");
    }
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: policy.webauthnOrigins(),
        expectedRPID: policy.webauthnRpId(),
        credential: {
          id: key.credentialId,
          publicKey: new Uint8Array(key.publicKey),
          counter: Number(key.counter),
          transports: key.transports ? key.transports.split(",") : undefined,
        },
        requireUserVerification: false,
      });
    } catch (error) {
      result = null;
    }
    if (!result || !result.verified) {
      await failed(c, "webauthn", "invalid_signature");
      throw httpError(400, "The security key's answer could not be checked. Try again.", "webauthn_invalid");
    }
    if (!(await store.advanceCounter(key.id, key.counter, result.authenticationInfo.newCounter))) {
      await failed(c, "webauthn", "replayed");
      throw httpError(400, "The security key's answer could not be checked. Try again.", "webauthn_invalid");
    }
    await confirmed(c, "webauthn", { factorId: Number(key.id) });
    return { confirmed: true };
  };

  // Authenticator apps

  const totpFor = (secretBase32, label) =>
    new OTPAuth.TOTP({ ...TOTP, label: label || "Inventoz", secret: OTPAuth.Secret.fromBase32(secretBase32) });

  const totpSetup = async (c) => {
    assertMayAddFactor(c);
    fieldCipher.assertAvailable();
    const secret = new OTPAuth.Secret({ size: 20 });
    const { blob } = fieldCipher.encrypt(secret.base32, { context: TOTP_CONTEXT });
    await store.addChallenge({
      userId: c.user.id,
      sessionId: c.sessionId,
      purpose: "totp_setup",
      value: blob.toString("base64"),
      ttlMs: TOTP_SETUP_TTL_MS,
    });
    const totp = totpFor(secret.base32, c.user.email || c.user.username);
    return { secret: secret.base32, uri: totp.toString() };
  };

  /** The time step a code belongs to, or null when it isn't valid now (one step either way allowed for clock drift). */
  const stepOf = (secretBase32, code) => {
    const token = String(code || "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(token)) return null;
    const delta = totpFor(secretBase32).validate({ token, timestamp: Date.now(), window: 1 });
    if (delta === null) return null;
    return Math.floor(Date.now() / 1000 / TOTP.period) + delta;
  };

  const totpConfirm = async (c, { code, name }) => {
    assertMayAddFactor(c);
    await failureGuard(c.user.id);
    const stored = await store.takeChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "totp_setup" });
    if (!stored) throw httpError(400, "The setup has expired. Start adding the app again.", "challenge_expired");
    const secretBase32 = fieldCipher.decrypt(Buffer.from(stored, "base64"), { context: TOTP_CONTEXT });
    const step = stepOf(secretBase32, code);
    if (step === null) {
      await failed(c, "totp_setup", "wrong_code");
      // The setup stays usable for another try: put it back.
      await store.addChallenge({ userId: c.user.id, sessionId: c.sessionId, purpose: "totp_setup", value: stored, ttlMs: TOTP_SETUP_TTL_MS });
      throw httpError(400, "That code isn't right. Check the app shows Inventoz and try the newest code.", "totp_invalid");
    }
    return saveFactor(c, {
      type: "totp",
      name: String(name || "").trim() || "Authenticator app",
      secret: fieldCipher.encrypt(secretBase32, { context: TOTP_CONTEXT }).blob,
      lastStep: step,
    });
  };

  const totpVerify = async (c, { code }) => {
    await failureGuard(c.user.id);
    const apps = (await store.activeCredentials(c.user.id)).filter((f) => f.type === "totp");
    if (!apps.length) throw httpError(400, "No authenticator app is set up on this account.", "no_totp");
    for (const app of apps) {
      const secretBase32 = fieldCipher.decrypt(app.secret, { context: TOTP_CONTEXT });
      const step = stepOf(secretBase32, code);
      // eslint-disable-next-line no-await-in-loop
      if (step !== null && (await store.useTotpStep(app.id, step))) {
        // eslint-disable-next-line no-await-in-loop
        await confirmed(c, "totp", { factorId: Number(app.id) });
        return { confirmed: true };
      }
    }
    await failed(c, "totp", "wrong_or_used_code");
    throw httpError(400, "That code isn't right, or it was already used. Wait for the next code and try again.", "totp_invalid");
  };

  // Backup codes and the owner's console recovery code

  const backupVerify = async (c, { code }) => {
    await failureGuard(c.user.id);
    const wanted = normalizeCode(code);
    if (wanted.length >= 10) {
      for (const row of await store.unusedBackupCodes(c.user.id)) {
        // eslint-disable-next-line no-await-in-loop
        if ((await bcrypt.compare(wanted, row.codeHash)) && (await store.useBackupCode(row.id))) {
          // eslint-disable-next-line no-await-in-loop
          const left = await store.backupCodesLeft(c.user.id);
          // eslint-disable-next-line no-await-in-loop
          await confirmed(c, "backup_code", { usedBackupCode: true, backupCodesLeft: left });
          return { confirmed: true, backupCodesLeft: left };
        }
      }
      for (const row of await store.liveChallenges({ userId: c.user.id, purpose: "owner_recovery" })) {
        // eslint-disable-next-line no-await-in-loop
        if ((await bcrypt.compare(wanted, row.value)) && (await store.useChallenge(row.id))) {
          // eslint-disable-next-line no-await-in-loop
          await confirmed(c, "owner_recovery_code", { usedRecoveryCode: true });
          return { confirmed: true, recovery: true };
        }
      }
    }
    await failed(c, "backup_code", "wrong_or_used_code");
    throw httpError(400, "That code isn't right, or it was already used.", "backup_invalid");
  };

  const regenerateBackupCodes = async (c) => {
    if (!c.security.mfaEnabled) throw httpError(400, "Two-step sign-in isn't on for this account.", "mfa_off");
    if (!recent(c.session)) throw httpError(403, "Confirm with your security key or code first.", "mfa_recent_required");
    const backup = await makeBackupCodes();
    await db().transaction(async (transaction) => {
      await store.replaceBackupCodes(c.user.id, backup.hashes, transaction);
      await audit.record(
        {
          event: "mfa_backup_codes_replaced",
          actor: { userId: c.user.id, sessionId: c.sessionId },
          target: { type: "user", id: c.user.id },
          details: { backupCodesMade: backup.codes.length },
          ip: c.ip,
        },
        { transaction }
      );
    });
    return { backupCodes: backup.codes };
  };

  // Removing

  const removeFactor = async (c, factorId) => {
    if (!recent(c.session)) throw httpError(403, "Confirm with your security key or code first.", "mfa_recent_required");
    const factors = await store.activeCredentials(c.user.id);
    const factor = factors.find((f) => Number(f.id) === Number(factorId));
    if (!factor) throw httpError(404, "That key or app isn't on your account.", "not_found");
    const last = factors.length === 1;
    if (last && (await isRequired(c.user, c.security))) {
      throw httpError(
        409,
        "Your account must keep two-step sign-in. Add another key or app first, then remove this one.",
        "mfa_last_factor_required"
      );
    }
    await db().transaction(async (transaction) => {
      await store.revokeCredential(c.user.id, factor.id, transaction);
      if (last) {
        await store.setMfaEnabled(c.user.id, false, transaction);
        await store.replaceBackupCodes(c.user.id, [], transaction);
      }
      await audit.record(
        {
          event: "mfa_factor_removed",
          actor: { userId: c.user.id, sessionId: c.sessionId },
          target: { type: "user", id: c.user.id },
          details: { factorId: Number(factor.id), type: factor.type, name: factor.name, turnedOff: last },
          ip: c.ip,
        },
        { transaction }
      );
    });
    return { removed: true, turnedOff: last };
  };

  /**
   * The owner resets someone's two-step sign-in (lost phone and key): every key, app and backup code goes, and every
   * session of that person ends. They set it up again at their next sign-in.
   */
  const resetForUser = async ({ actor, actorSessionId, ip, target }) => {
    await db().transaction(async (transaction) => {
      await store.revokeAllCredentials(target.id, transaction);
      await store.replaceBackupCodes(target.id, [], transaction);
      await store.setMfaEnabled(target.id, false, transaction);
      await db().query("UPDATE Users SET tokenVersion = COALESCE(tokenVersion, 0) + 1 WHERE id = :id", {
        replacements: { id: target.id },
        transaction,
      });
      await db().query("UPDATE UserSessions SET isActive = 0, logoutAt = NOW(3) WHERE userId = :id AND isActive = 1", {
        replacements: { id: target.id },
        transaction,
      });
      await audit.record(
        {
          event: "mfa_reset",
          actor: { userId: actor.id, sessionId: actorSessionId },
          target: { type: "user", id: target.id },
          details: { targetUser: target.username || target.email, sessionsEnded: true },
          ip,
        },
        { transaction }
      );
    });
  };

  /** Console only (scripts/owner-recovery.js): a one-time code, valid 15 minutes, that counts as the owner's second step. */
  const issueOwnerRecoveryCode = async ({ ownerUserId }) => {
    const code = newCode();
    const hash = await bcrypt.hash(normalizeCode(code), 10);
    await db().transaction(async (transaction) => {
      await store.addChallenge({ userId: ownerUserId, sessionId: null, purpose: "owner_recovery", value: hash, ttlMs: 15 * 60 * 1000 }, transaction);
      await db().query("UPDATE Users SET tokenVersion = COALESCE(tokenVersion, 0) + 1 WHERE id = :id", {
        replacements: { id: ownerUserId },
        transaction,
      });
      await db().query("UPDATE UserSessions SET isActive = 0, logoutAt = NOW(3) WHERE userId = :id AND isActive = 1", {
        replacements: { id: ownerUserId },
        transaction,
      });
      await audit.record(
        {
          event: "owner_recovery_code_issued",
          actor: { userId: null },
          target: { type: "user", id: ownerUserId },
          details: { via: "console", validMinutes: 15, sessionsEnded: true },
        },
        { transaction }
      );
    });
    return code;
  };

  return {
    isRequired,
    gate,
    recent,
    ctx,
    status,
    registrationOptions,
    registrationVerify,
    authenticationOptions,
    authenticationVerify,
    totpSetup,
    totpConfirm,
    totpVerify,
    backupVerify,
    regenerateBackupCodes,
    removeFactor,
    resetForUser,
    issueOwnerRecoveryCode,
  };
};

let shared = null;
const mfaService = () => {
  if (!shared) shared = createMfaService();
  return shared;
};

module.exports = { createMfaService, mfaService, httpError, normalizeCode };
