"use strict";

// Settings, schedule and S3 upload of the backup job, without Docker. node --test ops/db-backup/test/units.test.js

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { readConfig, describe, redact } = require("../lib/config");
const { createSchedule, zoned } = require("../lib/schedule");
const { putObject, withRetries } = require("../lib/s3");
const { tailKeeper } = require("../lib/dump");
const { stampOf } = require("../backup");
const { createFakeS3 } = require("./support/fake-s3");

const FAKE_KEY = "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nmQENBGfakefakefake\n-----END PGP PUBLIC KEY BLOCK-----\n";
const goodEnv = () => ({
  BACKUP_DB_HOST: "db.example.invalid",
  BACKUP_DB_USER: "inventoz_backup",
  BACKUP_DB_PASSWORD: "p@ss \"quoted\" \\ word",
  BACKUP_DATABASES: "inventory, lm_app",
  BACKUP_PUBLIC_KEY_B64: Buffer.from(FAKE_KEY).toString("base64"),
  BACKUP_KEY_FINGERPRINT: "ABCD EF01 2345 6789 ABCD  EF01 2345 6789 ABCD EF01",
  BACKUP_S3_BUCKET: "inventoz-db-backups-test",
  BACKUP_S3_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE00",
  AWS_SECRET_ACCESS_KEY: "secret/EXAMPLE/key+value",
});

test("settings: a complete environment is read, with safe defaults", () => {
  const c = readConfig(goodEnv());
  assert.deepEqual(c.databases, ["inventory", "lm_app"]);
  assert.equal(c.db.port, 3306);
  assert.equal(c.db.sslMode, "REQUIRED");
  assert.equal(c.db.password, "p@ss \"quoted\" \\ word"); // not trimmed or altered
  assert.equal(c.keyFingerprint, "ABCDEF0123456789ABCDEF0123456789ABCDEF01");
  assert.equal(c.s3.prefix, "inventoz-db/");
  assert.equal(c.time, "03:15");
  assert.equal(c.timeZone, "America/New_York");
  assert.match(c.publicKey, /BEGIN PGP PUBLIC KEY BLOCK/);
});

test("settings: every problem is listed by variable name, never with a value", () => {
  const env = goodEnv();
  delete env.BACKUP_DB_PASSWORD;
  env.BACKUP_DATABASES = "inventory;drop table";
  env.BACKUP_S3_REGION = "useast";
  env.BACKUP_TIME = "3:15";
  env.BACKUP_KEY_FINGERPRINT = "1234";
  const err = (() => {
    try {
      readConfig(env);
      return null;
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err);
  assert.deepEqual(err.problems, [
    "BACKUP_DB_PASSWORD is not set",
    "BACKUP_DATABASES must be database names separated by commas (letters, digits, _)",
    "BACKUP_KEY_FINGERPRINT must be the key's 40-character fingerprint",
    "BACKUP_S3_REGION must look like us-east-1",
    "BACKUP_TIME must be HH:MM, 24-hour",
  ]);
  assert.ok(!err.message.includes("secret/EXAMPLE"));
});

test("settings: a private key pasted by mistake is refused", () => {
  const env = goodEnv();
  env.BACKUP_PUBLIC_KEY_B64 = Buffer.from(`${FAKE_KEY}-----BEGIN PGP PRIVATE KEY BLOCK-----\nxx\n-----END PGP PRIVATE KEY BLOCK-----\n`).toString("base64");
  assert.throws(() => readConfig(env), /PRIVATE key/);
});

test("settings: the printable description and redaction never carry the password or secret key", () => {
  const c = readConfig(goodEnv());
  const text = JSON.stringify(describe(c));
  assert.ok(!text.includes(c.db.password));
  assert.ok(!text.includes(c.s3.credentials.secretAccessKey));
  assert.ok(!text.includes("AKIAEXAMPLEEXAMPLE00"));
  assert.equal(redact(c, `Access denied for 'x' using password ${c.db.password} and secret/EXAMPLE/key+value`), "Access denied for 'x' using password *** and ***");
});

test("object names are UTC, sortable and per month", () => {
  assert.deepEqual(stampOf(new Date("2026-12-04T08:15:02.123Z")), { stamp: "20261204-081502Z", year: "2026", month: "12" });
});

test("schedule: started before today's time, the first run is today at that time in New York", () => {
  const s = createSchedule({ time: "03:15", timeZone: "America/New_York", startedAt: new Date("2026-12-04T07:00:00Z") }); // 02:00 EST
  assert.equal(s.due(new Date("2026-12-04T08:14:00Z")), false); // 03:14 EST
  assert.equal(s.due(new Date("2026-12-04T08:15:00Z")), true); // 03:15 EST
  assert.equal(s.finished(new Date("2026-12-04T08:20:00Z"), true), null);
  assert.equal(s.due(new Date("2026-12-04T20:00:00Z")), false); // later the same day
  assert.equal(s.due(new Date("2026-12-05T08:15:00Z")), true); // next day
});

test("schedule: a redeploy at noon does not dump during the working day; the first run is tomorrow", () => {
  const s = createSchedule({ time: "03:15", timeZone: "America/New_York", startedAt: new Date("2026-12-04T17:00:00Z") }); // 12:00 EST
  assert.equal(s.due(new Date("2026-12-04T17:01:00Z")), false);
  assert.equal(s.due(new Date("2026-12-05T08:15:00Z")), true);
});

test("schedule: daylight saving time — 03:15 local is 07:15 UTC in summer and 08:15 UTC in winter", () => {
  assert.equal(zoned(new Date("2026-07-01T07:15:00Z"), "America/New_York").hhmm, "03:15");
  assert.equal(zoned(new Date("2026-12-01T08:15:00Z"), "America/New_York").hhmm, "03:15");
  // The night the clocks go back (Nov 1 2026): runs once.
  const s = createSchedule({ time: "03:15", timeZone: "America/New_York", startedAt: new Date("2026-11-01T04:00:00Z") });
  assert.equal(s.due(new Date("2026-11-01T08:15:00Z")), true);
  s.finished(new Date("2026-11-01T08:20:00Z"), true);
  assert.equal(s.due(new Date("2026-11-01T09:15:00Z")), false);
});

test("schedule: a failed run is retried twice, 30 minutes apart, then waits for the next day", () => {
  const s = createSchedule({ time: "03:15", timeZone: "America/New_York", startedAt: new Date("2026-12-04T07:00:00Z") });
  const t = (iso) => new Date(iso);
  assert.equal(s.due(t("2026-12-04T08:15:00Z")), true);
  assert.equal(s.finished(t("2026-12-04T08:16:00Z"), false).toISOString(), "2026-12-04T08:46:00.000Z");
  assert.equal(s.due(t("2026-12-04T08:45:00Z")), false);
  assert.equal(s.due(t("2026-12-04T08:46:00Z")), true);
  assert.equal(s.finished(t("2026-12-04T08:47:00Z"), false).toISOString(), "2026-12-04T09:17:00.000Z");
  assert.equal(s.due(t("2026-12-04T09:17:00Z")), true);
  assert.equal(s.finished(t("2026-12-04T09:18:00Z"), false), null); // third failure: give up for today
  assert.equal(s.due(t("2026-12-04T12:00:00Z")), false);
  assert.equal(s.due(t("2026-12-05T08:15:00Z")), true);
});

test("dump completeness: only a stream ending with mysqldump's last line counts as complete", async () => {
  const run = async (text) => {
    const t = tailKeeper();
    const done = new Promise((resolve) => t.on("finish", resolve));
    t.resume();
    t.end(Buffer.from(text));
    await done;
    return t.result();
  };
  const whole = "CREATE TABLE a (id int);\n-- Dump completed on 2026-12-04  3:15:44\n";
  assert.deepEqual(await run(whole), { bytes: Buffer.byteLength(whole), completed: true });
  assert.equal((await run("CREATE TABLE a (id int);\nINSERT INTO a VALUES (1),(2")).completed, false);
  assert.equal((await run("-- Dump completed on 2026-12-04\nINSERT INTO a VALUES (1);\n")).completed, false);
});

const credentials = { accessKeyId: "AKIATESTTESTTEST0000", secretAccessKey: "test/secret/for+the+fake" };

test("S3: a file and a small JSON are uploaded, signed, with matching checksums", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-s3-"));
  const s3 = createFakeS3({ dataDir: dir, credentials });
  const endpoint = await s3.listen();
  try {
    const file = path.join(dir, "upload.bin");
    fs.writeFileSync(file, Buffer.alloc(3 * 1024 * 1024, 7));
    const r = await putObject({ bucket: "b", region: "us-east-1", key: "inventoz-db/2026/12/inventory-20261204-081502Z.sql.gz.gpg", body: file, credentials, endpoint });
    assert.equal(r.size, 3 * 1024 * 1024);
    assert.ok(fs.readFileSync(path.join(dir, "b/inventoz-db/2026/12/inventory-20261204-081502Z.sql.gz.gpg")).equals(fs.readFileSync(file)));
    await putObject({ bucket: "b", region: "us-east-1", key: "inventoz-db/status/latest.json", body: Buffer.from('{"ok":true}'), contentType: "application/json", credentials, endpoint });
    assert.deepEqual(s3.received.map((x) => x.contentType), ["application/octet-stream", "application/json"]);
  } finally {
    await s3.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S3: a wrong secret key is refused (403) and not retried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-s3-"));
  const s3 = createFakeS3({ dataDir: dir, credentials });
  const endpoint = await s3.listen();
  try {
    let attempts = 0;
    await assert.rejects(
      withRetries(
        () => {
          attempts += 1;
          return putObject({ bucket: "b", region: "us-east-1", key: "k", body: Buffer.from("x"), credentials: { ...credentials, secretAccessKey: "wrong" }, endpoint });
        },
        { delaysMs: [1] }
      ),
      (e) => e.code === "SignatureDoesNotMatch" && e.status === 403
    );
    assert.equal(attempts, 1);
    assert.equal(s3.received.length, 0);
  } finally {
    await s3.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S3: server errors are retried and the upload then succeeds; a lasting error gives up after 3 attempts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-s3-"));
  const s3 = createFakeS3({ dataDir: dir, credentials, failPlan: [500, 503] });
  const endpoint = await s3.listen();
  const notes = [];
  try {
    await withRetries(() => putObject({ bucket: "b", region: "us-east-1", key: "k1", body: Buffer.from("x"), credentials, endpoint }), { delaysMs: [1], log: (m) => notes.push(m) });
    assert.equal(s3.received.length, 1);
    assert.equal(notes.length, 2);
  } finally {
    await s3.close();
  }
  const s3b = createFakeS3({ dataDir: dir, credentials, failPlan: [500, 500, 500, 500] });
  const endpoint2 = await s3b.listen();
  try {
    let attempts = 0;
    await assert.rejects(
      withRetries(
        () => {
          attempts += 1;
          return putObject({ bucket: "b", region: "us-east-1", key: "k2", body: Buffer.from("x"), credentials, endpoint: endpoint2 });
        },
        { delaysMs: [1] }
      ),
      /InternalError/
    );
    assert.equal(attempts, 3);
  } finally {
    await s3b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S3: the destination is unreachable → a clear, retryable network error", async () => {
  await assert.rejects(
    putObject({ bucket: "b", region: "us-east-1", key: "k", body: Buffer.from("x"), credentials, endpoint: "http://127.0.0.1:1" }),
    (e) => e.retryable === true
  );
});
