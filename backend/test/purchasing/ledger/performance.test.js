"use strict";

// Performance: the dashboard answers in under 500 ms with 5,000 invoices (bulk fixtures written with SQL:
// 60 vendors, 5,000 invoices with terms and 1–3 schedule lines each, payments, applications, holds). The
// other reads are timed and reported, and the control checks must pass on the same data.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { toDecimal } = require("../../../modules/purchasing/shared/money");
const { addDays } = require("../../../modules/purchasing/ledger/dates");
const { makeLedger, one } = require("./support/fixtures");

const INVOICES = 5000;
const VENDORS = 60;
let sequelize;

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
after(() => sequelize.close());

const bulk = async (table, columns, rows, chunk = 1000) => {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const placeholders = part.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ");
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders}`, { replacements: part.flat() });
  }
};

const time = async (fn, runs = 3) => {
  await fn();
  const ms = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = process.hrtime.bigint();
    // eslint-disable-next-line no-await-in-loop
    await fn();
    ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return Math.max(...ms);
};

test(`dashboard under 500 ms with ${INVOICES} invoices`, { timeout: 10 * 60 * 1000 }, async (t) => {
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

  await bulk(
    "invoiceTrackerVendors",
    ["id", "name", "normalizedName", "createdAt", "updatedAt"],
    Array.from({ length: VENDORS }, (_, i) => [i + 1, `Perf Vendor ${i + 1}`, `perf vendor ${i + 1}`, "2026-01-01 00:00:00", "2026-01-01 00:00:00"])
  );
  const invoices = [];
  const items = [];
  const termsRows = [];
  const lines = [];
  const events = [];
  let lineId = 0;
  for (let i = 1; i <= INVOICES; i += 1) {
    const vendorId = ((i - 1) % VENDORS) + 1;
    const orderDate = addDays("2026-01-01", int(0, 330));
    const total = int(1000, 900000);
    invoices.push([i, `Perf Vendor ${vendorId}`, vendorId, `PF-${i}`, orderDate, "0.00", "0.00", "2026-01-01 00:00:00", "2026-01-01 00:00:00"]);
    items.push([i, "PERF-SKU", "Perf item", toDecimal(total), 1, "2026-01-01 00:00:00", "2026-01-01 00:00:00"]);
    termsRows.push([i, vendorId, JSON.stringify({ schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" }), orderDate, "vendor_default"]);
    const n = int(1, 3);
    const each = Math.floor(total / n);
    const created = [];
    for (let k = 0; k < n; k += 1) {
      lineId += 1;
      const amount = k === n - 1 ? total - each * (n - 1) : each;
      const due = rnd() < 0.05 ? null : addDays(orderDate, 30 * (k + 1));
      lines.push({ id: lineId, invoiceId: i, vendorId, seq: k + 1, due, amount, applied: 0 });
      created.push(lineId);
    }
    events.push(["schedule.changed", "invoice", String(i), vendorId, i, JSON.stringify({ cause: "capture", version: 1, effectiveOn: orderDate, totalCents: total, created, superseded: [], split: [] })]);
  }
  await bulk(
    "invoiceTrackerInvoices",
    ["id", "vendorName", "vendorId", "invoiceNumber", "orderDate", "shippingAmount", "miscellaneousAmount", "createdAt", "updatedAt"],
    invoices
  );
  await bulk("invoiceTrackerInvoiceItems", ["invoiceId", "sku", "itemName", "unitPrice", "quantity", "createdAt", "updatedAt"], items);
  await bulk("invoiceTerms", ["invoiceId", "vendorId", "termsJson", "basisDate", "source"], termsRows);

  // Payments: about one per two invoices, each applied to one or two lines of its vendor, some left as advances.
  const txns = [];
  const apps = [];
  const byVendor = new Map();
  lines.forEach((l) => {
    if (!byVendor.has(l.vendorId)) byVendor.set(l.vendorId, []);
    byVendor.get(l.vendorId).push(l);
  });
  for (let k = 1; k <= INVOICES / 2; k += 1) {
    const vendorId = int(1, VENDORS);
    const pool = byVendor.get(vendorId);
    let amount = 0;
    const mine = [];
    for (let j = 0; j < int(0, 2); j += 1) {
      const l = pool[int(0, pool.length - 1)];
      const open = l.amount - l.applied;
      if (open <= 0) continue;
      const take = rnd() < 0.5 ? open : int(1, open);
      l.applied += take;
      amount += take;
      mine.push([k, l.id, l.invoiceId, vendorId, toDecimal(take), "2026-11-15", "active"]);
    }
    const extra = rnd() < 0.2 ? int(100, 50000) : 0;
    amount += extra;
    if (amount === 0) amount = int(100, 5000);
    txns.push([k, `PAY-${String(k).padStart(6, "0")}`, vendorId, "payment", "posted", toDecimal(amount), "0.00", "2026-11-15"]);
    apps.push(...mine);
  }
  // Recompute each transaction's stored applied amount from its applications (the counters equal SUM).
  const appliedByTxn = new Map();
  apps.forEach((a) => appliedByTxn.set(a[0], (appliedByTxn.get(a[0]) || 0) + Math.round(Number(a[4]) * 100)));
  txns.forEach((row) => {
    row[6] = toDecimal(appliedByTxn.get(row[0]) || 0);
  });
  await bulk(
    "invoiceObligations",
    ["id", "invoiceId", "vendorId", "scheduleVersion", "seq", "kind", "dueDate", "amount", "appliedAmount", "originalAmount"],
    lines.map((l) => [l.id, l.invoiceId, l.vendorId, 1, l.seq, "installment", l.due, toDecimal(l.amount), toDecimal(l.applied), toDecimal(l.amount)])
  );
  await bulk("vendorTransactions", ["id", "number", "vendorId", "type", "status", "amount", "appliedAmount", "transactionDate"], txns);
  await bulk("vendorApplications", ["transactionId", "obligationId", "invoiceId", "vendorId", "amount", "appliedOn", "status"], apps);
  const holds = [];
  for (let h = 0; h < 200; h += 1) {
    const l = lines[int(0, lines.length - 1)];
    holds.push([l.invoiceId, l.vendorId, rnd() < 0.5 ? l.id : null, rnd() < 0.5 ? null : toDecimal(int(100, 10000)), "price", "2026-11-20"]);
  }
  await bulk("paymentHolds", ["invoiceId", "vendorId", "obligationId", "amount", "reason", "placedOn"], holds);
  await bulk("purchasingEvents", ["action", "entityType", "entityId", "vendorId", "invoiceId", "afterJson"], events);

  assert.equal(Number((await one(sequelize, "SELECT COUNT(*) AS n FROM invoiceTrackerInvoices")).n), INVOICES);
  const ledger = makeLedger(sequelize, { today: "2026-12-04" });
  const dashMs = await time(() => ledger.query.dashboard({ today: "2026-12-04" }));
  const dash = await ledger.query.dashboard({ today: "2026-12-04" });
  const listMs = await time(() => ledger.query.listInvoices({ pageSize: 50 }), 2);
  const agingMs = await time(() => ledger.query.aging({ asOf: "2026-12-04" }), 2);
  const balanceMs = await time(() => ledger.query.vendorBalance(7), 3);
  const t0 = Date.now();
  const controls = await ledger.query.controls({ today: "2026-12-04" });
  const controlsMs = Date.now() - t0;
  t.diagnostic(
    `${INVOICES} invoices, ${lines.length} lines, ${txns.length} payments, ${apps.length} applications: dashboard ${dashMs.toFixed(0)} ms (slowest of 3), ` +
      `invoice list ${listMs.toFixed(0)} ms, aging replay ${agingMs.toFixed(0)} ms, vendor balance ${balanceMs.toFixed(0)} ms, controls ${controlsMs} ms`
  );
  assert.ok(dash.outstandingCents > 0);
  assert.equal(dash.vendors.length, VENDORS);
  assert.ok(dashMs < 500, `dashboard took ${dashMs.toFixed(0)} ms`);
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
});
