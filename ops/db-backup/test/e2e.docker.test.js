"use strict";

// End to end, in Docker, with nothing from production:
//   a MySQL 8.4.8 source (lower_case_table_names=1, like production) holding the baseline schema, 100,000
//   fixture rows with awkward values, a trigger, a view, a generated column and a second database;
//   a backup user with ONLY the grants the runbook gives; the real backup image; a strict stand-in S3;
//   then decryption with the private key, the restore kit's row count, and a restore compared table by table.
// Also: a wrong password, a wrong key fingerprint, S3 errors (retried and refused) and an unknown host.
//
//   node --test ops/db-backup/test/e2e.docker.test.js     (Docker Desktop must be running; ~3–5 minutes)

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const KIT = path.resolve(__dirname, "..");
const BASELINE = path.resolve(KIT, "../../backend/db/baseline/schema.sql");
const { main: countDumpRows } = require("../../restore/proof/count-dump-rows");

const tag = `invzbk${process.pid}`;
const NET = `${tag}-net`;
const SRC = `${tag}-db`;
const S3 = `${tag}-s3`;
const IMAGE = "inventoz-db-backup:e2e";
const BUCKET = "inventoz-e2e";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "invz-backup-e2e-"));
const dirs = { keys: path.join(work, "keys"), s3: path.join(work, "s3data"), out: path.join(work, "out"), jobtmp: path.join(work, "jobtmp") };
Object.values(dirs).forEach((d) => fs.mkdirSync(d, { recursive: true }));

const rootPassword = crypto.randomBytes(18).toString("base64url");
// Quotes, a backslash, # and ; exercise the option-file quoting (a # would otherwise start a comment).
const backupPassword = `${crypto.randomBytes(12).toString("base64url")}"#;\\$`;
const s3Creds = { id: "AKIAE2ETESTTEST00000", secret: `e2e/${crypto.randomBytes(15).toString("base64url")}` };
let fingerprint;
let publicKeyB64;

const docker = (args, { input, allowFail = false, timeout = 10 * 60 * 1000 } = {}) => {
  const r = spawnSync("docker", args, { input, encoding: input && Buffer.isBuffer(input) ? undefined : "utf8", maxBuffer: 256 * 1024 * 1024, timeout });
  const out = { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") };
  if (!allowFail && r.status !== 0) throw new Error(`docker ${args.slice(0, 3).join(" ")} failed (${r.status}): ${out.stderr.slice(0, 800)}`);
  return out;
};
const mount = (src, dst, ro = false) => ["--mount", `type=bind,source=${src},target=${dst}${ro ? ",readonly" : ""}`];
const sql = (statements, db = "") =>
  docker(["exec", "-i", SRC, "sh", "-c", `exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --default-character-set=utf8mb4 --batch --skip-column-names ${db}`], {
    input: statements,
  }).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const startS3 = async (failPlan = "") => {
  docker(["rm", "-f", S3], { allowFail: true });
  docker([
    "run", "-d", "--name", S3, "--network", NET,
    ...mount(KIT, "/app", true), ...mount(dirs.s3, "/data"),
    "-e", `FAKE_S3_KEY_ID=${s3Creds.id}`, "-e", `FAKE_S3_SECRET=${s3Creds.secret}`, "-e", `FAKE_S3_FAIL_PLAN=${failPlan}`,
    "node:24-bookworm-slim", "node", "/app/test/support/fake-s3.js",
  ]);
  for (let i = 0; i < 50; i += 1) {
    if (docker(["logs", S3], { allowFail: true }).stdout.includes("listening")) return;
    // eslint-disable-next-line no-await-in-loop
    await sleep(200);
  }
  throw new Error("the stand-in S3 did not start");
};

const jobEnv = (overrides = {}) => {
  const env = {
    BACKUP_DB_HOST: SRC,
    BACKUP_DB_USER: "inventoz_backup",
    BACKUP_DB_PASSWORD: backupPassword,
    BACKUP_DATABASES: "inventory,listing_mgmt",
    BACKUP_PUBLIC_KEY_B64: publicKeyB64,
    BACKUP_KEY_FINGERPRINT: fingerprint,
    BACKUP_S3_BUCKET: BUCKET,
    BACKUP_S3_REGION: "us-east-1",
    BACKUP_S3_ENDPOINT: `http://${S3}:9000`,
    AWS_ACCESS_KEY_ID: s3Creds.id,
    AWS_SECRET_ACCESS_KEY: s3Creds.secret,
    BACKUP_TMP_DIR: "/jobtmp",
    ...overrides,
  };
  return Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
};
const runJob = (args, overrides) => docker(["run", "--rm", "--network", NET, ...mount(dirs.jobtmp, "/jobtmp"), ...jobEnv(overrides), IMAGE, ...args], { allowFail: true });

const listObjects = () => {
  const root = path.join(dirs.s3, BUCKET);
  const out = [];
  const walk = (d) => fs.existsSync(d) && fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : out.push(path.relative(root, path.join(d, e.name)).split(path.sep).join("/"))));
  walk(root);
  return out.sort();
};
const readObject = (key) => fs.readFileSync(path.join(dirs.s3, BUCKET, ...key.split("/")));
const status = () => JSON.parse(readObject("inventoz-db/status/latest.json").toString("utf8"));
const dumpObjects = () => listObjects().filter((k) => k.endsWith(".sql.gz.gpg"));

before(async () => {
  const v = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  if (v.status !== 0) throw new Error("Docker is not running. Start Docker Desktop and run this test again.");

  docker(["network", "create", NET]);
  docker(["run", "-d", "--name", SRC, "--network", NET, "-e", `MYSQL_ROOT_PASSWORD=${rootPassword}`, "mysql:8.4.8", "--lower-case-table-names=1"]);

  // Key pair for the test, made inside a container; only the public half goes to the job.
  const keyScript = [
    "set -e; mkdir -p /tmp/gh; chmod 700 /tmp/gh",
    "gpg --homedir /tmp/gh --batch --pinentry-mode loopback --passphrase '' --quick-gen-key 'Inventoz backup e2e <e2e@example.invalid>' default default never 2>/dev/null",
    "gpg --homedir /tmp/gh --armor --export > /keys/public.asc",
    "gpg --homedir /tmp/gh --batch --pinentry-mode loopback --passphrase '' --armor --export-secret-keys > /keys/secret.asc",
    "gpg --homedir /tmp/gh --with-colons --list-keys | awk -F: '$1==\"fpr\"{print $10; exit}'",
  ].join(" && ");
  fingerprint = docker(["run", "--rm", "--entrypoint", "sh", ...mount(dirs.keys, "/keys"), "mysql:8.4.8", "-c", keyScript]).stdout.trim();
  assert.match(fingerprint, /^[0-9A-F]{40}$/);
  publicKeyB64 = fs.readFileSync(path.join(dirs.keys, "public.asc")).toString("base64");

  docker(["build", "-q", "-t", IMAGE, KIT]);

  for (let i = 0; i < 120; i += 1) {
    const ping = docker(["exec", SRC, "sh", "-c", 'mysqladmin -uroot -p"$MYSQL_ROOT_PASSWORD" --protocol=tcp ping'], { allowFail: true });
    if (ping.status === 0) break;
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
  }

  // Source data: the real schema (68 tables, permission catalog) plus awkward fixture rows.
  sql("CREATE DATABASE inventory CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE DATABASE listing_mgmt;");
  sql(fs.readFileSync(BASELINE, "utf8"), "inventory");
  sql(
    [
      "SET SESSION cte_max_recursion_depth = 200000;",
      `CREATE TABLE backupFixture (
         id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(200) NOT NULL, price DECIMAL(13,2) NOT NULL, payload JSON NULL,
         raw VARBINARY(64) NULL, at DATETIME(3) NOT NULL, note TEXT NULL, doubled DECIMAL(14,2) AS (price * 2) STORED
       ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;`,
      `INSERT INTO backupFixture (name, price, payload, raw, at, note) VALUES
         ('Rose \u{1F339} Eau de Parfum — "quoted" \\\\ back; slash', 12.34, '{"a":[1,2,{"b":"c"}]}', 0x00FF27005C0A, '2026-12-04 03:15:02.123', 'line1\\nline2\\ttab'),
         ('NULLs', 0.00, NULL, NULL, '1970-01-01 00:00:01.000', NULL),
         ('-- Dump completed on 2026-12-04', -99999999999.99, '[]', X'', '2038-01-19 03:14:07.999', '/*!40101 not a comment */');`,
      `INSERT INTO backupFixture (name, price, payload, raw, at, note)
         WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100000)
         SELECT CONCAT('Item ', n), n / 100, JSON_OBJECT('n', n, 's', CONCAT('v', n)), UNHEX(LPAD(HEX(n), 8, '0')), '2026-01-01' + INTERVAL n SECOND, REPEAT('x', n % 50) FROM seq;`,
      "CREATE TABLE fixtureEvents (id INT AUTO_INCREMENT PRIMARY KEY, what VARCHAR(50) NOT NULL);",
      "INSERT INTO fixtureEvents (what) VALUES ('created'), ('approved');",
      "CREATE TRIGGER fixtureEvents_no_update BEFORE UPDATE ON fixtureEvents FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'append-only';",
      "CREATE VIEW fixtureView AS SELECT id, price FROM backupFixture WHERE id <= 10;",
      "INSERT INTO Brands (brand, abbreviation, nextNumber) VALUES ('Test Brand', 'TB', '0001');",
    ].join("\n"),
    "inventory"
  );
  // Like LM's own schema: a guarded table, a stored procedure, and a definer view that reads inventory.
  sql(
    [
      "CREATE TABLE listing_mappings (id INT PRIMARY KEY, title VARCHAR(100), state VARCHAR(20) NOT NULL);",
      "INSERT INTO listing_mappings VALUES (1, 'LM fixture', 'ACTIVE'), (2, 'Second é', 'RETIRED');",
      "CREATE TRIGGER trg_listing_mappings_guard_delete BEFORE DELETE ON listing_mappings FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'listing mappings are never deleted';",
      "CREATE PROCEDURE capture_trigger_status() SELECT COUNT(*) AS mappings FROM listing_mappings;",
      "CREATE SQL SECURITY DEFINER VIEW v_brands AS SELECT brand FROM inventory.Brands;",
    ].join("\n"),
    "listing_mgmt"
  );

  // The backup user gets exactly the grants the runbook gives, nothing more.
  const pw = backupPassword.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  sql(
    [
      `CREATE USER 'inventoz_backup'@'%' IDENTIFIED BY '${pw}';`,
      "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON inventory.* TO 'inventoz_backup'@'%';",
      "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON listing_mgmt.* TO 'inventoz_backup'@'%';",
      "GRANT SHOW_ROUTINE ON *.* TO 'inventoz_backup'@'%';",
      // The same grants without SHOW_ROUTINE: mysqldump would silently drop the procedure.
      `CREATE USER 'backup_no_routines'@'%' IDENTIFIED BY '${pw}';`,
      "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON inventory.* TO 'backup_no_routines'@'%';",
      "GRANT SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES ON listing_mgmt.* TO 'backup_no_routines'@'%';",
    ].join("\n")
  );
});

after(() => {
  [SRC, S3].forEach((c) => docker(["rm", "-f", c], { allowFail: true }));
  docker(["network", "rm", NET], { allowFail: true });
  if (!process.env.KEEP_E2E) fs.rmSync(work, { recursive: true, force: true });
});

test("--check: key, login with the runbook's grants, and an S3 write; nothing dumped", { timeout: 5 * 60 * 1000 }, async () => {
  await startS3();
  const r = runJob(["--check"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`public key ok: ${fingerprint}`));
  assert.match(r.stdout, /database ok: MySQL 8\.4\.8/);
  assert.match(r.stdout, /privileges ok/);
  assert.deepEqual(listObjects(), ["inventoz-db/status/check.json"]);
});

test("--once: both databases backed up, encrypted; decrypted they restore identically, table by table", { timeout: 10 * 60 * 1000 }, async () => {
  await startS3();
  const r = runJob(["--once"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const objects = dumpObjects();
  assert.equal(objects.length, 2);
  const inv = objects.find((k) => /\/inventory-\d{8}-\d{6}Z\.sql\.gz\.gpg$/.test(k));
  assert.ok(inv, objects.join(", "));
  assert.ok(objects.some((k) => /\/listing_mgmt-\d{8}-\d{6}Z\.sql\.gz\.gpg$/.test(k)));

  // Nothing readable is stored: no SQL text, no gzip header.
  const stored = readObject(inv);
  assert.ok(!stored.includes(Buffer.from("CREATE TABLE")) && !stored.includes(Buffer.from("Item 5000")));
  assert.notDeepEqual([...stored.subarray(0, 2)], [0x1f, 0x8b]);

  const manifest = JSON.parse(readObject(`${inv}.json`).toString("utf8"));
  assert.equal(manifest.sha256, crypto.createHash("sha256").update(stored).digest("hex"));
  assert.equal(manifest.encryptedTo, fingerprint);
  assert.match(manifest.dumpTool, /8\.4\.8/);
  assert.equal(status().ok, true);
  assert.equal(status().backups.length, 2);

  // The job leaves nothing behind in its scratch folder, and never prints a secret.
  assert.deepEqual(fs.readdirSync(dirs.jobtmp), []);
  for (const secret of [backupPassword, s3Creds.secret, rootPassword]) assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
  for (const key of listObjects()) assert.ok(!readObject(key).includes(Buffer.from(backupPassword)));

  // Decrypt with the private key (as the owner would), then count rows with the restore kit.
  const decrypt = [
    "set -e; mkdir -p /tmp/gh; chmod 700 /tmp/gh",
    "gpg --homedir /tmp/gh --batch --import /keys/secret.asc 2>/dev/null",
    `gpg --homedir /tmp/gh --batch --pinentry-mode loopback --passphrase '' --output /out/inventory.sql.gz --decrypt '/s3/${BUCKET}/${inv}' 2>/dev/null`,
  ].join(" && ");
  docker(["run", "--rm", "--entrypoint", "sh", ...mount(dirs.keys, "/keys", true), ...mount(dirs.s3, "/s3", true), ...mount(dirs.out, "/out"), "mysql:8.4.8", "-c", decrypt]);
  const gz = path.join(dirs.out, "inventory.sql.gz");
  const counted = await countDumpRows(gz, path.join(dirs.out, "counts.json"));
  assert.equal(counted.header.serverVersion, "8.4.8");
  assert.ok(counted.header.dumpCompleted);
  const tables = sql("SELECT table_name FROM information_schema.tables WHERE table_schema = 'inventory' AND table_type = 'BASE TABLE' ORDER BY 1").split("\n");
  assert.equal(tables.length, 68 + 2);
  const sourceCounts = Object.fromEntries(
    sql(tables.map((t) => `SELECT '${t}', COUNT(*) FROM inventory.\`${t}\``).join(" UNION ALL ") + ";")
      .split("\n")
      .map((l) => l.split("\t"))
      .map(([t, n]) => [t.toLowerCase(), Number(n)])
  );
  const dumpCounts = Object.fromEntries(Object.entries(counted.counts).map(([t, n]) => [t.toLowerCase(), n]));
  assert.deepEqual(dumpCounts, sourceCounts);
  assert.equal(sourceCounts.backupfixture, 100003);

  // Restore into a fresh database and compare every table's checksum, the trigger, the view and the awkward row.
  sql("CREATE DATABASE inventory_restored CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;");
  docker(["exec", "-i", SRC, "sh", "-c", 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --default-character-set=utf8mb4 inventory_restored'], { input: zlib.gunzipSync(fs.readFileSync(gz)) });
  const checksums = (db) =>
    Object.fromEntries(
      sql(`CHECKSUM TABLE ${tables.map((t) => `${db}.\`${t}\``).join(", ")};`)
        .split("\n")
        .map((l) => l.split("\t"))
        .map(([t, c]) => [t.split(".")[1].toLowerCase(), c])
    );
  assert.deepEqual(checksums("inventory_restored"), checksums("inventory"));
  assert.equal(sql("SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema = 'inventory_restored'"), "1");
  assert.equal(sql("SELECT COUNT(*) FROM inventory_restored.fixtureView"), "10");
  assert.equal(
    sql("SELECT HEX(name), price, HEX(raw), DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f'), doubled FROM inventory_restored.backupFixture WHERE id = 1"),
    sql("SELECT HEX(name), price, HEX(raw), DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f'), doubled FROM inventory.backupFixture WHERE id = 1")
  );
  const refused = docker(["exec", "-i", SRC, "sh", "-c", 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" inventory_restored'], { input: "UPDATE fixtureEvents SET what = 'x';", allowFail: true });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /append-only/);

  // LM's schema: the procedure (with its body), the guard trigger and the cross-schema view all come back.
  const lm = objects.find((k) => k.includes("/listing_mgmt-"));
  const decryptLm = decrypt.replace("/out/inventory.sql.gz", "/out/listing_mgmt.sql.gz").replace(inv, lm);
  docker(["run", "--rm", "--entrypoint", "sh", ...mount(dirs.keys, "/keys", true), ...mount(dirs.s3, "/s3", true), ...mount(dirs.out, "/out"), "mysql:8.4.8", "-c", decryptLm]);
  sql("CREATE DATABASE listing_mgmt_restored;");
  docker(["exec", "-i", SRC, "sh", "-c", 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --default-character-set=utf8mb4 listing_mgmt_restored'], {
    input: zlib.gunzipSync(fs.readFileSync(path.join(dirs.out, "listing_mgmt.sql.gz"))),
  });
  assert.equal(sql("SELECT COUNT(*) FROM information_schema.routines WHERE routine_schema = 'listing_mgmt_restored' AND routine_name = 'capture_trigger_status'"), "1");
  assert.equal(sql("CALL listing_mgmt_restored.capture_trigger_status();"), "2");
  assert.equal(sql("SELECT COUNT(*) FROM listing_mgmt_restored.v_brands"), "1");
  const guarded = docker(["exec", "-i", SRC, "sh", "-c", 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD" listing_mgmt_restored'], { input: "DELETE FROM listing_mappings;", allowFail: true });
  assert.match(guarded.stderr, /never deleted/);
});

test("a wrong database password fails, is recorded in S3, and the password appears nowhere", { timeout: 5 * 60 * 1000 }, async () => {
  await startS3();
  const before = dumpObjects().length;
  const wrong = `Wrong${crypto.randomBytes(6).toString("hex")}`;
  const r = runJob(["--once"], { BACKUP_DB_PASSWORD: wrong });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /database login failed: .*Access denied/);
  assert.equal(dumpObjects().length, before);
  assert.equal(status().ok, false);
  assert.ok(!r.stdout.includes(wrong) && !JSON.stringify(status()).includes(wrong));
  assert.deepEqual(fs.readdirSync(dirs.jobtmp), []);
});

test("a backup user that can't read stored procedures is refused, instead of saving a backup that silently lacks them", { timeout: 5 * 60 * 1000 }, async () => {
  await startS3();
  const before = dumpObjects().length;
  const r = runJob(["--once"], { BACKUP_DB_USER: "backup_no_routines" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /can't read stored procedures.*GRANT SHOW_ROUTINE ON \*\.\* TO 'inventoz_backup'@'%'/);
  assert.equal(dumpObjects().length, before);
  assert.equal(status().ok, false);
  const check = runJob(["--check"], { BACKUP_DB_USER: "backup_no_routines" });
  assert.equal(check.status, 1);
});

test("a key whose fingerprint differs from the expected one is refused before anything is dumped", { timeout: 5 * 60 * 1000 }, async () => {
  await startS3();
  const before = dumpObjects().length;
  const r = runJob(["--once"], { BACKUP_KEY_FINGERPRINT: "0".repeat(40) });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /fingerprint is [0-9A-F]{40}, not the expected/);
  assert.equal(dumpObjects().length, before);
  assert.equal(status().ok, false);
});

test("S3 errors: a 500 is retried and the backup completes; a 403 fails without retrying and is recorded", { timeout: 10 * 60 * 1000 }, async () => {
  await startS3("500");
  const before = dumpObjects().length;
  const ok = runJob(["--once"], { BACKUP_DATABASES: "listing_mgmt" });
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /upload attempt 1 failed \(S3 refused the upload: InternalError/);
  assert.equal(dumpObjects().length, before + 1);
  assert.equal(status().ok, true);

  await startS3("403");
  const denied = runJob(["--once"], { BACKUP_DATABASES: "listing_mgmt" });
  assert.equal(denied.status, 1);
  assert.match(denied.stdout, /AccessDenied/);
  assert.doesNotMatch(denied.stdout, /retrying/);
  assert.equal(status().ok, false); // the status write after the refusal went through
});

test("an unknown database host fails quickly with a clear message", { timeout: 5 * 60 * 1000 }, async () => {
  await startS3();
  const t0 = Date.now();
  const r = runJob(["--once"], { BACKUP_DB_HOST: "no-such-db-host" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Unknown MySQL server host|Can't connect/);
  assert.ok(Date.now() - t0 < 60 * 1000);
});

test("incomplete settings stop the job at once and name the variables", { timeout: 2 * 60 * 1000 }, () => {
  const r = runJob(["--once"], { BACKUP_DATABASES: "", AWS_SECRET_ACCESS_KEY: "" });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /BACKUP_DATABASES is not set; AWS_SECRET_ACCESS_KEY is not set/);
});
