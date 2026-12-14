"use strict";

// R0.5 module boundaries (addendum §6). No database needed.
// 1. Code outside backend/modules/purchasing may require only the module's index.js.
// 2. Purchasing tables are named only inside the module, its migrations, tests and docs.
// 3. The legacy model loader (models/) never defines Purchasing tables, so nothing outside the module
//    can reach them through the shared models object.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const BACKEND = path.join(__dirname, "..");
const MODULE_DIR = path.join(BACKEND, "modules", "purchasing");
const SKIP_DIRS = new Set(["node_modules", "uploads", "public", "test", "db", ".git"]);

const walk = (dir, out = []) => {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.name.endsWith(".js")) {
      out.push(full);
    }
  });
  return out;
};

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};

const files = walk(BACKEND);
const outsideModule = files.filter((f) => !inside(f, MODULE_DIR));

test("only modules/purchasing/index.js is required from outside the module", () => {
  const offenders = [];
  const requireRe = /require\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  outsideModule.forEach((file) => {
    const text = fs.readFileSync(file, "utf8");
    let m;
    // eslint-disable-next-line no-cond-assign
    while ((m = requireRe.exec(text))) {
      if (!m[1].startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), m[1]);
      if (!inside(target, MODULE_DIR) && target !== MODULE_DIR) continue;
      const allowed = target === MODULE_DIR || target === path.join(MODULE_DIR, "index") || target === path.join(MODULE_DIR, "index.js");
      if (!allowed) offenders.push(`${path.relative(BACKEND, file)} -> ${m[1]}`);
    }
  });
  assert.deepEqual(offenders, [], `Require the module's public index instead:\n${offenders.join("\n")}`);
});

test("Purchasing tables are referenced only by the module and its migrations", () => {
  const tableRe = /\bpurchasing(FeatureFlags|Authority|SettingsAudit|Requests|Events|Outbox|Documents)\b/;
  // The permission keys "purchasingDocuments.financial", ".upload" and ".view" share the table's name; the two-step
  // sign-in policy (core/security/mfaPolicy.js) and the tick map (core/access/legacyMap.js) list them. A quoted
  // permission key is not a table reference.
  const permissionKeyRe = /["'`]purchasingDocuments\.(financial|upload|view)["'`]/g;
  const offenders = outsideModule
    .filter((f) => !inside(f, path.join(BACKEND, "migrations")))
    .filter((f) => tableRe.test(fs.readFileSync(f, "utf8").replace(permissionKeyRe, "\"\"")))
    .map((f) => path.relative(BACKEND, f));
  assert.deepEqual(offenders, [], `Go through the Purchasing module instead:\n${offenders.join("\n")}`);
});

test("the legacy models folder defines no Purchasing tables", () => {
  const offenders = fs
    .readdirSync(path.join(BACKEND, "models"))
    .filter((f) => f.endsWith(".js"))
    .filter((f) => /tableName:\s*["'`](purchasing|vendorTransactions|vendorApplications|invoiceObligations)/.test(
      fs.readFileSync(path.join(BACKEND, "models", f), "utf8")
    ));
  assert.deepEqual(offenders, []);
});

test("the module does not reach into legacy routes", () => {
  const offenders = files
    .filter((f) => inside(f, MODULE_DIR))
    .filter((f) => /require\(\s*["'`][./]*routes\//.test(fs.readFileSync(f, "utf8")))
    .map((f) => path.relative(BACKEND, f));
  assert.deepEqual(offenders, []);
});
