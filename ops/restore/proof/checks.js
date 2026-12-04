"use strict";

// Recovery checks that run INSIDE the isolated restore network (the "tools" container).
//   node proof/checks.js outbound | clear-secrets | counts | totals | smoke <label>
// Each writes /out/<name>.json and exits 1 when its check fails.

const fs = require("fs");
const net = require("net");
const dns = require("dns").promises;
const crypto = require("crypto");
const mysql = require("/app/backend/node_modules/mysql2/promise");
const bcrypt = require("/app/backend/node_modules/bcryptjs");
const { collectTotals, compareTotals } = require("./totals");

const OUT = "/out";
const write = (name, data) => fs.writeFileSync(`${OUT}/${name}.json`, JSON.stringify(data, null, 2));
const connect = () => mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true, dateStrings: true });

const attempt = async (label, fn) => {
  try {
    await fn();
    return { label, reached: true };
  } catch (error) {
    return { label, reached: false, error: error.code || error.cause?.code || error.name || error.message };
  }
};

const tcp = (host, port) =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("timeout"), { code: "TIMEOUT" }));
    }, 6000);
    socket.on("connect", () => {
      clearTimeout(timer);
      socket.end();
      resolve();
    });
    socket.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

const commands = {
  // Proof step 6: nothing outside the restore network is reachable, by name or by address, including the
  // host computer (where the local database copies live). This runs without the app's side-effect guard.
  async outbound() {
    // The production database host comes from the backup's own header, so it never lives in the code.
    let sourceHost = null;
    try {
      sourceHost = JSON.parse(fs.readFileSync(`${OUT}/expected-from-dump.json`, "utf8")).header.sourceHost || null;
    } catch (e) {
      sourceHost = null;
    }
    const results = [
      await attempt("DNS lookup of example.com", () => dns.lookup("example.com")),
      await attempt("HTTPS to example.com", () => fetch("https://example.com/", { signal: AbortSignal.timeout(8000) })),
      await attempt("TCP to 1.1.1.1:443 (by address)", () => tcp("1.1.1.1", 443)),
      ...(sourceHost ? [await attempt("TCP to the production database host named in the backup", () => tcp(sourceHost, 3306))] : []),
      await attempt("TCP to the host computer (host.docker.internal:3417)", () => tcp("host.docker.internal", 3417)),
      await attempt("TCP to the restore database (db:3306), which must work", () => tcp("db", 3306)),
    ];
    const outside = results.slice(0, -1);
    const ok = outside.every((r) => !r.reached) && results[results.length - 1].reached;
    write("outbound", { ok, results });
    console.log(results.map((r) => `${r.reached ? "REACHED" : "blocked"}  ${r.label}${r.error ? ` (${r.error})` : ""}`).join("\n"));
    return ok;
  },

  async "clear-secrets"() {
    const c = await connect();
    try {
      await c.query(fs.readFileSync("/app/ops/restore/clear-secrets.sql", "utf8"));
      const [[s]] = await c.query("SELECT COUNT(*) AS n FROM settings WHERE whatnot_password <> 'cleared-by-restore-kit'");
      const [[u]] = await c.query("SELECT COUNT(*) AS n FROM UserSessions WHERE isActive = 1");
      const ok = Number(s.n) === 0 && Number(u.n) === 0;
      write("secrets-cleared", { ok, settingsNotCleared: Number(s.n), activeSessions: Number(u.n), at: new Date().toISOString() });
      console.log(ok ? "credentials cleared" : "credentials NOT cleared");
      return ok;
    } finally {
      await c.end();
    }
  },

  // Proof step 1: every table's row count equals the count in the backup file.
  async counts() {
    const expected = JSON.parse(fs.readFileSync(`${OUT}/expected-from-dump.json`, "utf8"));
    const c = await connect();
    try {
      const [tables] = await c.query(
        "SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
      );
      const present = new Set(tables.map((t) => t.name));
      const differences = [];
      let restoredTotal = 0;
      for (const [table, count] of Object.entries(expected.counts)) {
        if (!present.has(table)) {
          differences.push({ table, expected: count, actual: "missing" });
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const [[r]] = await c.query(`SELECT COUNT(*) AS n FROM \`${table}\``);
        restoredTotal += Number(r.n);
        if (Number(r.n) !== count) differences.push({ table, expected: count, actual: Number(r.n) });
      }
      const extra = [...present].filter((t) => !(t in expected.counts));
      const ok = differences.length === 0 && extra.length === 0;
      write("counts", { ok, tables: Object.keys(expected.counts).length, expectedTotal: expected.totalRows, restoredTotal, differences, extraTables: extra });
      console.log(`${Object.keys(expected.counts).length} tables, ${restoredTotal} of ${expected.totalRows} rows; ${differences.length} differences; ${extra.length} extra tables`);
      return ok;
    } finally {
      await c.end();
    }
  },

  // Proof step 2: business totals equal the source copy's.
  async totals() {
    const expected = JSON.parse(fs.readFileSync(`${OUT}/totals-local-copy.json`, "utf8"));
    const c = await connect();
    try {
      const actual = await collectTotals(async (sql) => (await c.query(sql))[0]);
      const differences = compareTotals(expected, actual);
      write("totals", { ok: differences.length === 0, actual, differences });
      console.log(differences.length ? `DIFFERENT: ${JSON.stringify(differences)}` : "business totals match");
      return differences.length === 0;
    } finally {
      await c.end();
    }
  },

  // Proof steps 4 and 5: the app booted against the restored data answers real requests.
  async smoke(label = "smoke") {
    const base = process.env.APP_URL;
    const c = await connect();
    const steps = [];
    const record = (name, status, expect, extra = {}) => steps.push({ name, status, ok: expect.includes(status), ...extra });
    try {
      // A throwaway admin that exists only in this restored copy. Its password is never written down.
      const password = crypto.randomBytes(18).toString("base64url");
      const email = "restore-rehearsal@example.invalid";
      await c.query("DELETE FROM Users WHERE email = ?", [email]);
      await c.query(
        "INSERT INTO Users (name, username, email, password, role, isActive, tokenVersion, createdAt, updatedAt) VALUES (?, ?, ?, ?, 'admin', 1, 0, NOW(), NOW())",
        ["Restore rehearsal", "restore_rehearsal", email, bcrypt.hashSync(password, 10)]
      );

      const health = await fetch(`${base}/health`);
      record("GET /health", health.status, [200]);
      const login = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const { token } = await login.json();
      record("POST /auth/login", login.status, [200]);
      const get = async (path) => {
        const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        let body = null;
        try {
          body = await r.json();
        } catch (e) {
          body = null;
        }
        return { status: r.status, body };
      };

      const list = await get("/invoice-tracker/?archived=all");
      const listRows = Array.isArray(list.body) ? list.body : list.body?.invoices || list.body?.rows || [];
      record("GET /invoice-tracker (all)", list.status, [200], { rows: listRows.length });

      const [withDocs] = await c.query(
        "SELECT id FROM invoiceTrackerInvoices WHERE isArchived = 0 AND invoiceAttachmentPath IS NOT NULL ORDER BY id DESC LIMIT 5"
      );
      for (const { id } of withDocs) {
        // eslint-disable-next-line no-await-in-loop
        const detail = await get(`/invoice-tracker/${id}`);
        record(`GET /invoice-tracker/${id}`, detail.status, [200], { items: detail.body?.items?.length ?? null });
        // eslint-disable-next-line no-await-in-loop
        const file = await fetch(`${base}/invoice-tracker/${id}/invoice-attachment`, { headers: { authorization: `Bearer ${token}` } });
        // Files are not part of this rehearsal's source, so 404 is the honest expected answer.
        record(`GET /invoice-tracker/${id}/invoice-attachment`, file.status, [200, 404], { note: "uploads not restored" });
      }

      const products = await get("/products/list?page=1&limit=5");
      record("GET /products/list", products.status, [200]);
      const [[p]] = await c.query("SELECT sku FROM Products WHERE quantity > 0 ORDER BY sku LIMIT 1");
      const summary = await get(`/products/salesSummary/${encodeURIComponent(p.sku)}`);
      record("GET /products/salesSummary/:sku", summary.status, [200]);

      const features = await get("/api/purchasing/features");
      record("GET /api/purchasing/features", features.status, [200, 503], { body: features.body });

      const uploads = await fetch(`${base}/uploads/`);
      record("GET /uploads/ (public folder, still open until R1.1)", uploads.status, [200, 301, 302, 403, 404]);

      const ok = steps.every((s) => s.ok);
      write(label, { ok, steps, at: new Date().toISOString() });
      console.log(steps.map((s) => `${s.ok ? "ok  " : "FAIL"} ${s.status} ${s.name}`).join("\n"));
      return ok;
    } finally {
      await c.end();
    }
  },

  // After the migration runbook: what today's Purchasing migrations did to production-shaped data.
  // Existing rows keep their ids and values; new structures exist; nothing is granted or switched on.
  async migrated() {
    const c = await connect();
    try {
      const one = async (sql) => (await c.query(sql))[0][0];
      const expected = JSON.parse(fs.readFileSync(`${OUT}/expected-from-dump.json`, "utf8")).counts;
      const vendors = await one(
        "SELECT COUNT(*) AS n, SUM(vendorCode IS NOT NULL) AS withCode, SUM(status = 'active') AS active, SUM(vendorCode = CONCAT('V', LPAD(id, 5, '0'))) AS derived FROM invoiceTrackerVendors"
      );
      const invoices = await one("SELECT COUNT(*) AS n, SUM(currency = 'USD') AS usd, SUM(isMigrated = 0) AS notMigrated FROM invoiceTrackerInvoices");
      const key = await one("SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'iti_id_vendor'");
      const grants = await one(
        "SELECT COUNT(*) AS n FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId WHERE p.`key` LIKE 'vendor%' OR p.`key` LIKE 'payments.%' OR p.`key` LIKE 'credits.%' OR p.`key` LIKE 'holds.%' OR p.`key` LIKE 'purchasing%' OR p.`key` IN ('costs.view','menu.vendors','menu.purchasing')"
      );
      const [flags] = await c.query("SELECT area, mode FROM purchasingFeatureFlags ORDER BY area");
      const [triggers] = await c.query("SELECT TRIGGER_NAME AS t FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY t");
      const ledgerRows = await one("SELECT (SELECT COUNT(*) FROM vendorTransactions) + (SELECT COUNT(*) FROM invoiceObligations) + (SELECT COUNT(*) FROM vendorBankAccounts) AS n");
      const checks = [
        ["every vendor kept its row and got its derived code", Number(vendors.n) === expected.invoicetrackervendors && Number(vendors.derived) === Number(vendors.n)],
        ["every vendor is active (nothing deactivated by the migration)", Number(vendors.active) === Number(vendors.n)],
        ["every invoice kept its row; currency USD; none marked migrated", Number(invoices.n) === expected.invoicetrackerinvoices && Number(invoices.usd) === Number(invoices.n) && Number(invoices.notMigrated) === Number(invoices.n)],
        ["composite key (id, vendorId) created on invoices", Number(key.n) === 2],
        ["no Purchasing permission granted to anyone", Number(grants.n) === 0],
        ["every Purchasing area and capability is off", flags.length >= 8 && flags.every((f) => f.mode === "off")],
        ["append-only triggers exist", triggers.length === 4],
        ["no ledger or banking rows created", Number(ledgerRows.n) === 0],
      ];
      const ok = checks.every(([, pass]) => pass);
      write("migrated", { ok, checks: checks.map(([name, pass]) => ({ name, pass })), vendors, invoices, flags, triggers: triggers.map((t) => t.t) });
      console.log(checks.map(([name, pass]) => `${pass ? "ok  " : "FAIL"} ${name}`).join("\n"));
      return ok;
    } finally {
      await c.end();
    }
  },
};

const [name, ...args] = process.argv.slice(2);
if (!commands[name]) {
  console.error(`Usage: node proof/checks.js ${Object.keys(commands).join(" | ")}`);
  process.exit(2);
}
commands[name](...args)
  .then((ok) => process.exit(ok ? 0 : 1))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
