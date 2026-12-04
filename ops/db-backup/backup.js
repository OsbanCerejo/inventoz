#!/usr/bin/env node
"use strict";

// Nightly encrypted database backup (owner decision I-2, Dec 4 2026). Runbook: ops/db-backup/README.md.
//
//   node backup.js --check    settings, key, database login and an S3 test write; dumps nothing
//   node backup.js --once     one backup now
//   node backup.js            runs every day at BACKUP_TIME (BACKUP_TIMEZONE)
//
// Per database: mysqldump (single transaction, no locks on InnoDB) → gzip → OpenPGP encryption to the
// owner's PUBLIC key → one S3 object, plus a small manifest next to it and status/latest.json. The server
// can write backups but can't read them back or decrypt them; the bucket's versioning keeps every copy.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { readConfig, describe, redact } = require("./lib/config");
const { optionFile, checkPublicKey, checkPrivileges, dumpEncrypted, toolVersion } = require("./lib/dump");
const { putObject, withRetries } = require("./lib/s3");
const { createSchedule } = require("./lib/schedule");

const log = (message) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

/** 2026-12-04T08:15:02.123Z → { stamp: "20261204-081502Z", year: "2026", month: "12" } (UTC, sortable). */
const stampOf = (date) => {
  const iso = date.toISOString();
  return { stamp: `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}Z`, year: iso.slice(0, 4), month: iso.slice(5, 7) };
};

/** A private scratch folder with the client options, the public key and an empty gpg home; removed after. */
const workspace = (config) => {
  const dir = fs.mkdtempSync(path.join(config.tmpDir, "inventoz-backup-"));
  fs.chmodSync(dir, 0o700);
  const homedir = path.join(dir, "gnupg");
  fs.mkdirSync(homedir, { mode: 0o700 });
  const keyFile = path.join(dir, "owner-public.asc");
  fs.writeFileSync(keyFile, config.publicKey, { mode: 0o600 });
  return { dir, homedir, keyFile, optionsFile: optionFile(dir, config.db), remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

const putJson = (config, key, value) =>
  withRetries(() => putObject({ ...config.s3, key, body: Buffer.from(`${JSON.stringify(value, null, 2)}\n`), contentType: "application/json" }), { log });

const runBackup = async (config, { now = () => new Date() } = {}) => {
  const started = now();
  const { stamp, year, month } = stampOf(started);
  const ws = workspace(config);
  const results = [];
  try {
    const key = checkPublicKey({ homedir: ws.homedir, keyFile: ws.keyFile, expectedFingerprint: config.keyFingerprint });
    checkPrivileges({ optionsFile: ws.optionsFile });
    const dumpTool = toolVersion("mysqldump");
    for (const database of config.databases) {
      const t0 = Date.now();
      const file = path.join(ws.dir, `${database}-${stamp}.sql.gz.gpg`);
      log(`dumping ${database}`);
      // eslint-disable-next-line no-await-in-loop
      const dumped = await dumpEncrypted({ database, optionsFile: ws.optionsFile, homedir: ws.homedir, keyFile: ws.keyFile, outFile: file });
      const objectKey = `${config.s3.prefix}${year}/${month}/${database}-${stamp}.sql.gz.gpg`;
      // eslint-disable-next-line no-await-in-loop
      const uploaded = await withRetries(() => putObject({ ...config.s3, key: objectKey, body: file, contentType: "application/pgp-encrypted" }), { log });
      fs.rmSync(file, { force: true });
      const manifest = {
        database,
        object: objectKey,
        createdAt: started.toISOString(),
        finishedAt: now().toISOString(),
        seconds: Math.round((Date.now() - t0) / 100) / 10,
        dumpBytes: dumped.plainBytes,
        encryptedBytes: uploaded.size,
        sha256: uploaded.sha256,
        format: "mysqldump SQL, gzip, OpenPGP",
        encryptedTo: key.fingerprint,
        dumpTool,
        dumpWarnings: dumped.warnings.map((w) => redact(config, w)).slice(0, 20),
        restore: "Decrypt with the owner's private key (Kleopatra or gpg --decrypt), then: node ops/restore/restore.js --dump <file>.sql.gz",
      };
      // eslint-disable-next-line no-await-in-loop
      await putJson(config, `${objectKey}.json`, manifest);
      results.push(manifest);
      log(`saved ${objectKey}: ${manifest.encryptedBytes} bytes encrypted (${manifest.dumpBytes} bytes of SQL) in ${manifest.seconds} s, sha256 ${manifest.sha256}`);
    }
    const status = { ok: true, startedAt: started.toISOString(), finishedAt: now().toISOString(), backups: results.map(({ database, object, encryptedBytes, sha256 }) => ({ database, object, encryptedBytes, sha256 })) };
    await putJson(config, `${config.s3.prefix}status/latest.json`, status);
    return status;
  } catch (error) {
    const message = redact(config, error.message);
    const status = { ok: false, startedAt: started.toISOString(), failedAt: now().toISOString(), error: message, saved: results.map((r) => r.object) };
    try {
      await putJson(config, `${config.s3.prefix}status/latest.json`, status);
    } catch (statusError) {
      log(`could not record the failure in S3 either: ${redact(config, statusError.message)}`);
    }
    throw Object.assign(new Error(message), { status });
  } finally {
    ws.remove();
  }
};

/** Settings, key, database login (one query), and a small S3 write. Dumps nothing. */
const runCheck = async (config) => {
  const ws = workspace(config);
  try {
    const key = checkPublicKey({ homedir: ws.homedir, keyFile: ws.keyFile, expectedFingerprint: config.keyFingerprint });
    log(`public key ok: ${key.fingerprint} ${key.uid}`);
    log(`tools: ${toolVersion("mysqldump")} | ${toolVersion("gpg")}`);
    const q = spawnSync("mysql", [`--defaults-extra-file=${ws.optionsFile}`, "--batch", "--skip-column-names", "-e", "SELECT VERSION(); SHOW DATABASES;"], { encoding: "utf8" });
    if (q.status !== 0) throw new Error(`database login failed: ${redact(config, (q.stderr || "").trim().slice(0, 400))}`);
    const [version, ...visible] = q.stdout.trim().split("\n");
    const missing = config.databases.filter((d) => !visible.map((v) => v.toLowerCase()).includes(d.toLowerCase()));
    if (missing.length) throw new Error(`the backup user cannot see: ${missing.join(", ")}`);
    log(`database ok: MySQL ${version}; can see ${config.databases.join(", ")}`);
    checkPrivileges({ optionsFile: ws.optionsFile });
    log("privileges ok: the backup user can read stored procedures");
    await putJson(config, `${config.s3.prefix}status/check.json`, { checkedAt: new Date().toISOString(), host: os.hostname(), databases: config.databases, encryptedTo: key.fingerprint });
    log(`S3 ok: wrote ${config.s3.prefix}status/check.json`);
    return { ok: true };
  } finally {
    ws.remove();
  }
};

const runDaemon = async (config) => {
  const schedule = createSchedule({ time: config.time, timeZone: config.timeZone });
  log(`waiting for ${config.time} ${config.timeZone} (first run: ${schedule.state().doneDay ? "tomorrow" : "today"})`);
  let stopping = false;
  ["SIGTERM", "SIGINT"].forEach((s) =>
    process.on(s, () => {
      stopping = true;
      log(`${s}: stopping now (a backup still running, if any, is not saved; the next one runs at the usual time)`);
      process.exit(0);
    })
  );
  // eslint-disable-next-line no-constant-condition
  while (!stopping) {
    const now = new Date();
    if (schedule.due(now)) {
      let ok = false;
      try {
        await runBackup(config);
        ok = true;
        log("backup finished");
      } catch (error) {
        log(`BACKUP FAILED: ${error.message}`);
      }
      const retryAt = schedule.finished(new Date(), ok);
      if (retryAt) log(`retrying at ${retryAt.toISOString()}`);
    }
    await new Promise((r) => setTimeout(r, 30 * 1000));
  }
};

const main = async (argv = process.argv.slice(2), env = process.env) => {
  if (argv.includes("--help")) {
    process.stdout.write("Usage: node backup.js [--check | --once]   (no option: daily at BACKUP_TIME)\n");
    return 0;
  }
  let config;
  try {
    config = readConfig(env);
  } catch (error) {
    log(error.message);
    return 2;
  }
  log(`settings: ${JSON.stringify(describe(config))}`);
  try {
    if (argv.includes("--check")) await runCheck(config);
    else if (argv.includes("--once")) await runBackup(config);
    else await runDaemon(config);
    return 0;
  } catch (error) {
    log(`FAILED: ${redact(config, error.message)}`);
    return 1;
  }
};

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, runBackup, runCheck, stampOf };
