"use strict";

// Field-level encryption for sensitive identifiers (bank details, tax ids): AES-256-GCM, a fresh random 12-byte
// IV for every value, the key version stored with the value, and the field name bound in as associated data so a
// ciphertext copied into another column does not decrypt.
//
// Keys come only from the environment, never from the database:
//   PURCHASING_ENCRYPTION_KEY           base64 of 32 random bytes: the current key
//   PURCHASING_ENCRYPTION_KEY_VERSION   its version number (default 1)
//   PURCHASING_ENCRYPTION_PREVIOUS_KEYS older keys still needed to read old values: "1:<base64>,2:<base64>"
// With no usable current key, every operation throws a 503 `encryption_unavailable` error.
//
// Nothing here ever puts a plaintext value or a key into an error message or a log line.
//
// Stored layout: [format=1 (1 byte)][key version (uint16 BE)][iv (12)][auth tag (16)][ciphertext].

const crypto = require("crypto");

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + 2 + IV_BYTES + TAG_BYTES;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const unavailable = (message) =>
  Object.assign(new Error(message || "Encryption is not configured on this server. Sensitive details can't be read or saved."), {
    status: 503,
    code: "encryption_unavailable",
  });

const damaged = () =>
  Object.assign(new Error("An encrypted value could not be read (wrong key or damaged data)."), {
    status: 500,
    code: "decryption_failed",
  });

const parseKey = (text, label) => {
  const value = String(text || "").trim();
  if (!value) return null;
  if (!BASE64.test(value)) throw unavailable(`${label} is not valid base64.`);
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) throw unavailable(`${label} must decode to exactly 32 bytes.`);
  return key;
};

const parseVersion = (text, label) => {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw unavailable(`${label} must be a whole number from 1 to 65535.`);
  return n;
};

/** Reads the keys from `env` on every call, so a missing or rotated key takes effect without a restart. */
const loadKeyring = (env = process.env) => {
  const current = parseKey(env.PURCHASING_ENCRYPTION_KEY, "PURCHASING_ENCRYPTION_KEY");
  if (!current) return null;
  const version = env.PURCHASING_ENCRYPTION_KEY_VERSION ? parseVersion(env.PURCHASING_ENCRYPTION_KEY_VERSION, "PURCHASING_ENCRYPTION_KEY_VERSION") : 1;
  const byVersion = new Map([[version, current]]);
  String(env.PURCHASING_ENCRYPTION_PREVIOUS_KEYS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((entry, i) => {
      const at = entry.indexOf(":");
      if (at < 1) throw unavailable(`PURCHASING_ENCRYPTION_PREVIOUS_KEYS entry ${i + 1} must look like "<version>:<base64>".`);
      const v = parseVersion(entry.slice(0, at), `PURCHASING_ENCRYPTION_PREVIOUS_KEYS entry ${i + 1}`);
      const key = parseKey(entry.slice(at + 1), `PURCHASING_ENCRYPTION_PREVIOUS_KEYS entry ${i + 1}`);
      if (!key) throw unavailable(`PURCHASING_ENCRYPTION_PREVIOUS_KEYS entry ${i + 1} has no key.`);
      if (!byVersion.has(v)) byVersion.set(v, key);
    });
  return { version, key: current, byVersion };
};

/** True when a usable current key is configured. Never throws. */
const isAvailable = (env = process.env) => {
  try {
    return Boolean(loadKeyring(env));
  } catch (error) {
    return false;
  }
};

/** Throws the 503 `encryption_unavailable` error unless a usable key is configured. */
const assertAvailable = (env = process.env) => {
  let ring;
  try {
    ring = loadKeyring(env);
  } catch (error) {
    throw unavailable();
  }
  if (!ring) throw unavailable();
  return ring;
};

const aadFor = (context) => {
  if (!context || typeof context !== "string") throw new Error("An encryption context (the field name) is required.");
  return Buffer.from(`inventoz:${context}:f${FORMAT}`, "utf8");
};

/**
 * Encrypts one value. `context` names the field (for example "vendorBankAccounts.accountNumber").
 * Returns { blob, keyVersion }. null/undefined/"" → { blob: null, keyVersion }.
 */
const encrypt = (plaintext, { context, env = process.env } = {}) => {
  const ring = assertAvailable(env);
  if (plaintext === null || plaintext === undefined || plaintext === "") return { blob: null, keyVersion: ring.version };
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", ring.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadFor(context));
  const body = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const header = Buffer.alloc(3);
  header.writeUInt8(FORMAT, 0);
  header.writeUInt16BE(ring.version, 1);
  return { blob: Buffer.concat([header, iv, cipher.getAuthTag(), body]), keyVersion: ring.version };
};

/** Key version recorded inside a stored value (no key needed). */
const keyVersionOf = (blob) => {
  if (!Buffer.isBuffer(blob) || blob.length < HEADER_BYTES) return null;
  return blob.readUInt16BE(1);
};

/** Decrypts a value written by `encrypt` with the same context. null → null. */
const decrypt = (blob, { context, env = process.env } = {}) => {
  const ring = assertAvailable(env);
  if (blob === null || blob === undefined) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (buf.length < HEADER_BYTES || buf.readUInt8(0) !== FORMAT) throw damaged();
  const key = ring.byVersion.get(buf.readUInt16BE(1));
  if (!key) {
    throw Object.assign(new Error("The key that encrypted this value is not configured on this server."), {
      status: 503,
      code: "encryption_unavailable",
    });
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(3, 3 + IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(aadFor(context));
    decipher.setAuthTag(buf.subarray(3 + IV_BYTES, HEADER_BYTES));
    return Buffer.concat([decipher.update(buf.subarray(HEADER_BYTES)), decipher.final()]).toString("utf8");
  } catch (error) {
    throw damaged();
  }
};

/** The last four characters (or fewer for a shorter value). */
const last4 = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.slice(-4);
};

/** Masked display form: "****6789". */
const mask = (lastFour) => (lastFour ? `****${lastFour}` : null);

module.exports = { encrypt, decrypt, isAvailable, assertAvailable, keyVersionOf, last4, mask, loadKeyring, FORMAT };
