"use strict";

// Settings come only from environment variables (Easypanel's Environment tab). Problems are listed by
// variable name, never with their values; describe() is safe to print.

const os = require("os");

const SSL_MODES = ["DISABLED", "PREFERRED", "REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY"];

const readConfig = (env = process.env) => {
  const problems = [];
  const need = (name, { trim = true } = {}) => {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === "") {
      problems.push(`${name} is not set`);
      return "";
    }
    return trim ? String(raw).trim() : String(raw);
  };

  const host = need("BACKUP_DB_HOST");
  const port = Number(env.BACKUP_DB_PORT || 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("BACKUP_DB_PORT must be a port number");
  const user = need("BACKUP_DB_USER");
  const password = need("BACKUP_DB_PASSWORD", { trim: false });
  const databases = need("BACKUP_DATABASES")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (databases.some((d) => !/^[A-Za-z0-9_]{1,64}$/.test(d))) problems.push("BACKUP_DATABASES must be database names separated by commas (letters, digits, _)");
  if (new Set(databases).size !== databases.length) problems.push("BACKUP_DATABASES lists a database twice");
  const sslMode = String(env.BACKUP_DB_SSL_MODE || "REQUIRED").toUpperCase();
  if (!SSL_MODES.includes(sslMode)) problems.push(`BACKUP_DB_SSL_MODE must be one of ${SSL_MODES.join(", ")}`);

  let publicKey = env.BACKUP_PUBLIC_KEY || "";
  if (!publicKey && env.BACKUP_PUBLIC_KEY_B64) publicKey = Buffer.from(String(env.BACKUP_PUBLIC_KEY_B64).trim(), "base64").toString("utf8");
  if (!publicKey) problems.push("BACKUP_PUBLIC_KEY_B64 (or BACKUP_PUBLIC_KEY) is not set");
  else if (!/-----BEGIN PGP PUBLIC KEY BLOCK-----/.test(publicKey)) problems.push("BACKUP_PUBLIC_KEY_B64 is not an exported OpenPGP public key (.asc)");
  if (/-----BEGIN PGP PRIVATE KEY BLOCK-----/.test(publicKey)) problems.push("BACKUP_PUBLIC_KEY_B64 holds a PRIVATE key. Remove it from the server now and use the public key only");
  const keyFingerprint = String(env.BACKUP_KEY_FINGERPRINT || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!keyFingerprint) problems.push("BACKUP_KEY_FINGERPRINT is not set");
  else if (!/^([0-9A-F]{40}|[0-9A-F]{64})$/.test(keyFingerprint)) problems.push("BACKUP_KEY_FINGERPRINT must be the key's 40-character fingerprint");

  const bucket = need("BACKUP_S3_BUCKET");
  if (bucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) problems.push("BACKUP_S3_BUCKET is not a valid bucket name");
  const region = need("BACKUP_S3_REGION");
  if (region && !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) problems.push("BACKUP_S3_REGION must look like us-east-1");
  let prefix = env.BACKUP_S3_PREFIX === undefined ? "inventoz-db/" : String(env.BACKUP_S3_PREFIX).trim();
  prefix = prefix.replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  if (!/^[A-Za-z0-9._/-]*$/.test(prefix)) problems.push("BACKUP_S3_PREFIX may use letters, digits, . _ - and /");
  const accessKeyId = need("AWS_ACCESS_KEY_ID");
  const secretAccessKey = need("AWS_SECRET_ACCESS_KEY");
  const endpoint = env.BACKUP_S3_ENDPOINT ? String(env.BACKUP_S3_ENDPOINT).trim() : "";
  if (endpoint && !/^https?:\/\/[^/]+$/.test(endpoint)) problems.push("BACKUP_S3_ENDPOINT must be like http://host:port (tests only)");

  const time = String(env.BACKUP_TIME || "03:15").trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) problems.push("BACKUP_TIME must be HH:MM, 24-hour");
  const timeZone = String(env.BACKUP_TIMEZONE || "America/New_York").trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
  } catch {
    problems.push("BACKUP_TIMEZONE is not a known time zone");
  }

  if (problems.length) throw Object.assign(new Error(`Backup settings are incomplete: ${problems.join("; ")}.`), { problems });
  return {
    db: { host, port, user, password, sslMode },
    databases,
    publicKey,
    keyFingerprint,
    s3: { bucket, region, prefix, endpoint, credentials: { accessKeyId, secretAccessKey } },
    time,
    timeZone,
    tmpDir: env.BACKUP_TMP_DIR || os.tmpdir(),
  };
};

/** Safe to print: no password, no secret key, only the first 4 characters of the access key id. */
const describe = (c) => ({
  database: `${c.db.user}@${c.db.host}:${c.db.port} (TLS ${c.db.sslMode})`,
  databases: c.databases,
  destination: `s3://${c.s3.bucket}/${c.s3.prefix} (${c.s3.region})${c.s3.endpoint ? ` via ${c.s3.endpoint}` : ""}`,
  accessKey: `${c.s3.credentials.accessKeyId.slice(0, 4)}…`,
  encryptsTo: c.keyFingerprint,
  schedule: `daily at ${c.time} ${c.timeZone}`,
});

/** Removes the password and secret key from any text before it is logged or uploaded. */
const redact = (c, text) => {
  let s = String(text);
  [c && c.db && c.db.password, c && c.s3 && c.s3.credentials.secretAccessKey].filter((v) => v && v.length >= 4).forEach((secret) => {
    s = s.split(secret).join("***");
  });
  return s;
};

module.exports = { readConfig, describe, redact };
