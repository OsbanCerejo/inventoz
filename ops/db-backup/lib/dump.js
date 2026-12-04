"use strict";

// mysqldump → completeness check → gzip → gpg (public key only) → file. The readable dump only ever exists
// in the pipes between these programs; the only file written is the encrypted one. The job holds no key that
// can decrypt it: that one stays with the owner.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { spawn, spawnSync } = require("child_process");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");

/** MySQL option file for the client tools, so the password is never on a command line. */
const optionFile = (dir, db) => {
  const quote = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  const file = path.join(dir, "client.cnf");
  const text = ["[client]", `host=${quote(db.host)}`, `port=${db.port}`, `user=${quote(db.user)}`, `password=${quote(db.password)}`, `ssl-mode=${db.sslMode}`, ""].join("\n");
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
};

/** Checks the key file: exactly one public key, able to encrypt, with the expected fingerprint. */
const checkPublicKey = ({ gpg = "gpg", homedir, keyFile, expectedFingerprint }) => {
  const r = spawnSync(gpg, ["--homedir", homedir, "--batch", "--no-tty", "--with-colons", "--show-keys", keyFile], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`gpg could not read the public key: ${(r.stderr || "").trim().slice(0, 300)}`);
  const lines = r.stdout.split("\n").map((l) => l.split(":"));
  const pubs = lines.filter((f) => f[0] === "pub");
  if (pubs.length !== 1) throw new Error(`The key file must hold exactly one public key; it holds ${pubs.length}.`);
  if (lines.some((f) => f[0] === "sec")) throw new Error("The key file holds a private key. Use the public key only.");
  const [pub] = pubs;
  if (["e", "r", "i", "d"].includes(pub[1])) throw new Error("The public key is expired, revoked or invalid.");
  if (!/E/.test(pub[11] || "")) throw new Error("The public key cannot encrypt (no encryption subkey).");
  const fpr = (lines.find((f) => f[0] === "fpr") || [])[9];
  if (!fpr) throw new Error("gpg did not report the key's fingerprint.");
  if (expectedFingerprint && fpr.toUpperCase() !== expectedFingerprint.toUpperCase()) {
    throw new Error(`The public key's fingerprint is ${fpr}, not the expected ${expectedFingerprint}. Nothing was dumped.`);
  }
  const uid = (lines.find((f) => f[0] === "uid") || [])[9] || "";
  return { fingerprint: fpr.toUpperCase(), uid };
};

/**
 * mysqldump silently leaves out stored procedures and functions the user can't read (exit 0, no warning;
 * found Dec 4 with LM's capture_trigger_status). So the job refuses to run unless the backup user holds
 * SHOW_ROUTINE (or global SELECT), instead of saving a backup with a hidden gap.
 */
const checkPrivileges = ({ mysql = "mysql", optionsFile }) => {
  const r = spawnSync(mysql, [`--defaults-extra-file=${optionsFile}`, "--batch", "--skip-column-names", "-e", "SHOW GRANTS FOR CURRENT_USER()"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`database login failed: ${(r.stderr || "").replace(/^.*Using a password.*$/m, "").trim().slice(0, 400)}`);
  const grants = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const readsRoutines = grants.some((g) => /^GRANT (.*,\s*)?(SHOW_ROUTINE|SELECT|ALL PRIVILEGES)(\s*,.*)? ON \*\.\* TO /.test(g));
  if (!readsRoutines) {
    throw new Error(
      "the backup user can't read stored procedures, so mysqldump would silently leave them out. Run as the RDS admin: GRANT SHOW_ROUTINE ON *.* TO 'inventoz_backup'@'%';"
    );
  }
  return { grants: grants.length };
};

/** Passes bytes through, counting them and keeping the last few hundred to check the dump finished. */
const tailKeeper = () => {
  let tail = Buffer.alloc(0);
  let bytes = 0;
  const t = new Transform({
    transform(chunk, enc, cb) {
      bytes += chunk.length;
      tail = Buffer.concat([tail, chunk]).subarray(-512);
      cb(null, chunk);
    },
  });
  t.result = () => ({ bytes, completed: /-- Dump completed on [^\n]+\n?\s*$/.test(tail.toString("utf8")) });
  return t;
};

const collect = (stream, max = 4000) => {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (d) => {
    if (text.length < max) text += d;
  });
  return () => text.trim();
};
const exited = (child) => new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));

/**
 * Dumps one database into an encrypted file. Returns sizes and the mysqldump version line. Throws if
 * mysqldump or gpg fails or the dump does not end with mysqldump's "Dump completed" line.
 */
const dumpEncrypted = async ({ database, optionsFile, homedir, keyFile, outFile, mysqldump = "mysqldump", gpg = "gpg", extraDumpArgs = [] }) => {
  const dumpArgs = [
    `--defaults-extra-file=${optionsFile}`,
    "--single-transaction",
    "--quick",
    "--routines",
    "--triggers",
    "--events",
    "--hex-blob",
    "--no-tablespaces",
    "--set-gtid-purged=OFF",
    "--default-character-set=utf8mb4",
    ...extraDumpArgs,
    database,
  ];
  const gpgArgs = ["--homedir", homedir, "--batch", "--no-tty", "--quiet", "--trust-model", "always", "--compress-algo", "none", "--recipient-file", keyFile, "--output", "-", "--encrypt"];
  const dump = spawn(mysqldump, dumpArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const enc = spawn(gpg, gpgArgs, { stdio: ["pipe", "pipe", "pipe"] });
  const dumpErr = collect(dump.stderr);
  const encErr = collect(enc.stderr);
  const dumpExit = exited(dump);
  const encExit = exited(enc);
  const tail = tailKeeper();
  let encryptedBytes = 0;
  const counter = new Transform({
    transform(chunk, e, cb) {
      encryptedBytes += chunk.length;
      cb(null, chunk);
    },
  });
  const results = await Promise.allSettled([
    pipeline(dump.stdout, tail, zlib.createGzip({ level: 6 }), enc.stdin),
    pipeline(enc.stdout, counter, fs.createWriteStream(outFile, { mode: 0o600 })),
  ]);
  const [d, g] = await Promise.all([dumpExit, encExit]);
  if (d.code !== 0) throw new Error(`mysqldump failed for ${database} (exit ${d.code ?? d.signal}): ${dumpErr().slice(0, 600)}`);
  if (g.code !== 0) throw new Error(`gpg failed (exit ${g.code ?? g.signal}): ${encErr().slice(0, 600)}`);
  const broken = results.find((r) => r.status === "rejected");
  if (broken) throw new Error(`The dump pipeline broke: ${broken.reason && broken.reason.message}`);
  const { bytes, completed } = tail.result();
  if (!completed) throw new Error(`The dump of ${database} did not end with "Dump completed"; it is not saved.`);
  const warnings = dumpErr()
    .split("\n")
    .filter((l) => l.trim());
  return { plainBytes: bytes, encryptedBytes, warnings };
};

const toolVersion = (bin) => {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n")[0].trim() : null;
};

module.exports = { optionFile, checkPublicKey, checkPrivileges, dumpEncrypted, tailKeeper, toolVersion };
