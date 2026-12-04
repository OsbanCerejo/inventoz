"use strict";

// The legacy settlements dry run (scripts/purchasing/legacy-settlements.js) on invented Invoice Tracker data,
// written both through the real Invoice Tracker routes and in SQL. It must write nothing.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { mountInvoiceTracker, setupWorld } = require("../../invoiceTracker/helpers");
const { run } = require("../../../scripts/purchasing/legacy-settlements");
const { createVendor, createInvoice, rowsOf } = require("./support/fixtures");

let db;
let sequelize;
let app;
let world;
const ids = {};

const TABLES = ["invoiceTrackerInvoices", "invoiceTrackerInvoiceItems", "invoiceTrackerPartialPayments", "invoiceTrackerVendors", "vendorTransactions", "vendorApplications", "invoiceObligations", "purchasingEvents"];
const checksums = async () => (await rowsOf(sequelize, `CHECKSUM TABLE ${TABLES.join(", ")}`)).map((r) => `${r.Table}:${r.Checksum}`).join("|");

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  const post = (path, body) => app.request("POST", `/invoice-tracker${path}`, { token: world.admin.token, body });
  const base = { vendorName: "Legacy Fragrance Supply", orderDate: "2026-10-01", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 10 }], shippingAmount: 0, miscellaneousAmount: 0 };

  // Created as "partial" through the real route: the first payment row is dated with the due date.
  const partial = await post("", { ...base, invoiceNumber: "LG-PARTIAL", paymentStatus: "partial", partialPaymentAmount: 30, paymentDueBy: "2026-12-15" });
  assert.equal(partial.status, 201, JSON.stringify(partial.body));
  ids.partial = partial.body.id;
  // "credit" (bought on terms) with a later partial payment: the Invoice Tracker keeps "credit".
  const credit = await post("", { ...base, invoiceNumber: "LG-CREDIT", paymentStatus: "credit", paymentDueBy: "2026-11-30" });
  ids.credit = credit.body.id;
  assert.equal((await post(`/${ids.credit}/partial-payments`, { amount: 25, paymentDate: "2026-11-02" })).status, 200);
  // A deleted payment row is ignored.
  const del = await post(`/${ids.credit}/partial-payments`, { amount: 5, paymentDate: "2026-11-03" });
  const deletedRow = del.body.partialPayments.find((p) => p.amount === 5);
  assert.equal((await app.request("DELETE", `/invoice-tracker/${ids.credit}/partial-payments/${deletedRow.id}`, { token: world.admin.token })).status, 200);
  const termsOnly = await post("", { ...base, invoiceNumber: "LG-TERMS", paymentStatus: "credit", paymentDueBy: "2026-12-01" });
  ids.termsOnly = termsOnly.body.id;

  const v = await createVendor(sequelize, { name: "Legacy SQL Vendor" });
  ids.paid = await createInvoice(sequelize, { vendorId: v, number: "LG-PAID", orderDate: "2026-09-01", totalCents: 50000, paymentStatus: "paid", paymentDate: "2026-09-20" });
  ids.paidNoDate = await createInvoice(sequelize, { vendorId: v, number: "LG-NODATE", orderDate: "2026-09-02", totalCents: 1000, paymentStatus: "paid" });
  ids.unpaid = await createInvoice(sequelize, { vendorId: v, number: "LG-UNPAID", orderDate: "2026-09-03", totalCents: 2000 });
  ids.mismatch = await createInvoice(sequelize, { vendorId: v, number: "LG-MISMATCH", orderDate: "2026-09-04", totalCents: 10000, paymentStatus: "partial", paymentDueBy: "2026-10-04", partialPaymentCents: 4000 });
  ids.paidWithRows = await createInvoice(sequelize, { vendorId: v, number: "LG-PAIDROWS", orderDate: "2026-09-05", totalCents: 9000, paymentStatus: "paid", paymentDate: "2026-10-30" });
  ids.over = await createInvoice(sequelize, { vendorId: v, number: "LG-OVER", orderDate: "2026-09-06", totalCents: 1000, paymentStatus: "partial", paymentDueBy: "2026-10-06", partialPaymentCents: 1500 });
  const row = (invoiceId, amount, date) =>
    sequelize.query("INSERT INTO invoiceTrackerPartialPayments (invoiceId, amount, paymentDate, createdAt, updatedAt) VALUES (:invoiceId, :amount, :date, '2026-10-20 10:00:00', NOW())", {
      replacements: { invoiceId, amount, date },
    });
  await row(ids.mismatch, "30.00", "2026-09-10");
  await row(ids.paidWithRows, "20.00", "2026-10-01");
  await row(ids.over, "15.00", "2026-09-20");
});

after(async () => {
  await app.close();
  await sequelize.close();
});

test("refuses to run without --dry-run", async () => {
  const lines = [];
  const r = await run({ argv: [], sequelize, print: (l) => lines.push(l) });
  assert.equal(r.exitCode, 2);
  assert.match(lines[0], /--dry-run/);
});

test("the report: original and derived status, proposed legacy settlements, differences and flags; nothing written", async () => {
  const before = await checksums();
  const lines = [];
  const { exitCode, report } = await run({ argv: ["--dry-run"], sequelize, print: (l) => lines.push(l) });
  assert.equal(exitCode, 0);
  assert.equal(await checksums(), before, "the dry run wrote nothing");
  assert.match(lines[0], /Nothing was written/);
  const by = new Map(report.items.map((i) => [i.invoiceId, i]));
  const s = (id) => by.get(id);

  assert.deepEqual(s(ids.partial).flags, ["first_payment_dated_with_due_date"]);
  assert.deepEqual(s(ids.partial).proposedSettlements.map((x) => [x.amountCents, x.date]), [[3000, "2026-12-15"]]);
  assert.equal(s(ids.partial).derivedStatus, "partial");
  assert.deepEqual(s(ids.partial).differences, []);

  assert.equal(s(ids.credit).originalStatus, "credit");
  assert.equal(s(ids.credit).derivedStatus, "partial");
  assert.deepEqual(s(ids.credit).proposedSettlements.map((x) => [x.amountCents, x.date]), [[2500, "2026-11-02"]]);
  assert.deepEqual(s(ids.credit).differences, ["status credit becomes partial"]);
  assert.deepEqual(s(ids.credit).flags, []);

  assert.equal(s(ids.termsOnly).derivedStatus, "credit");
  assert.deepEqual(s(ids.termsOnly).proposedSettlements, []);

  assert.deepEqual(s(ids.paid).proposedSettlements.map((x) => [x.amountCents, x.date, x.source]), [[50000, "2026-09-20", "paid status"]]);
  assert.equal(s(ids.paid).derivedStatus, "paid");
  assert.deepEqual(s(ids.paid).differences, []);
  assert.deepEqual(s(ids.paidNoDate).flags, ["paid_without_payment_date"]);
  assert.equal(s(ids.paidNoDate).proposedSettlements[0].date, "2026-09-02");
  assert.equal(s(ids.unpaid).derivedStatus, "unpaid");
  assert.deepEqual(s(ids.mismatch).differences, ["partialPaymentAmount 4000 cents differs from the active rows' 3000"]);
  assert.deepEqual(s(ids.paidWithRows).proposedSettlements.map((x) => [x.amountCents, x.date]), [
    [2000, "2026-10-01"],
    [7000, "2026-10-30"],
  ]);
  assert.ok(s(ids.over).differences.some((d) => /more than the invoice total/.test(d)));
  assert.equal(s(ids.over).derivedStatus, "paid");

  assert.equal(report.invoices, 9);
  assert.equal(report.flagged, 2);
  assert.equal(report.proposedSettlements, 8);
  assert.equal(report.proposedSettlementCents, 3000 + 2500 + 50000 + 1000 + 3000 + 2000 + 7000 + 1500);
  assert.ok(lines.join("\n").includes("FLAG first_payment_dated_with_due_date"));
});

test("--json prints the same report as JSON; --differences-only lists only invoices with differences or flags", async () => {
  const out = [];
  await run({ argv: ["--dry-run", "--json"], sequelize, print: (l) => out.push(l) });
  const parsed = JSON.parse(out[0]);
  assert.equal(parsed.invoices, 9);
  const short = [];
  await run({ argv: ["--dry-run", "--differences-only"], sequelize, print: (l) => short.push(l) });
  const tableRows = short[0].split("\n").slice(8);
  assert.equal(tableRows.length, 5);
});
