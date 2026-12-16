"use strict";

// The payment move (Release 2): scripts/purchasing/payment-move.js and ledger/paymentMove.js on invented Invoice
// Tracker data, written through the real Invoice Tracker routes and in SQL. Covers the dry run (writes
// nothing, predicts every invoice), blockers, a failure part-way (nothing left behind), the move itself, a
// second run (changes nothing), the database guard afterwards, the projection after a new ledger payment, the
// control checks and the migration's refusal to be undone.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { mountInvoiceTracker, setupWorld } = require("../../invoiceTracker/helpers");
const { run } = require("../../../scripts/purchasing/payment-move");
const paymentMove = require("../../../modules/purchasing/ledger/paymentMove");
const { createLedger } = require("../../../modules/purchasing/ledger/public");
const { nyDateOfStored, todayNY } = require("../../../modules/purchasing/ledger/dates");
const { createAuthorityRegistry } = require("../../../modules/purchasing/flags/authorityRegistry");
const { createVendor, createInvoice, addTermsAgreement, rowsOf, one, count, rid, ADMIN } = require("./support/fixtures");

// The real New York date. It was fixed at 2026-12-04, but MV-PARTIAL is entered through the real route, so its first
// payment is dated with the day the test runs: from Dec 5 on the move rightly refused it as "dated after today".
const TODAY = todayNY();
// MV-PARTIAL's due date: always ahead, so its first payment (entered today) is never dated after it.
const PARTIAL_DUE = new Date(Date.parse(`${TODAY}T00:00:00Z`) + 30 * 86400000).toISOString().slice(0, 10);
let db;
let sequelize;
let app;
let world;
const ids = {};

const TABLES = [
  "invoiceTrackerInvoices",
  "invoiceTrackerInvoiceItems",
  "invoiceTrackerPartialPayments",
  "invoiceTrackerVendors",
  "invoiceTerms",
  "invoiceObligations",
  "vendorTransactions",
  "vendorApplications",
  "purchasingAuthority",
  "purchasingRequests",
  "purchasingEvents",
  "purchasingSettingsAudit",
];
const checksums = async () => (await rowsOf(sequelize, `CHECKSUM TABLE ${TABLES.join(", ")}`)).map((r) => `${r.Table}:${r.Checksum}`).join("|");
const fields = (id) =>
  one(
    sequelize,
    `SELECT paymentStatus, DATE_FORMAT(paymentDate, '%Y-%m-%d') AS paymentDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy,
            partialPaymentAmount, paymentProjectionSeq FROM invoiceTrackerInvoices WHERE id = :id`,
    { id }
  );
const cli = async (argv) => {
  const lines = [];
  const r = await run({ argv, sequelize, print: (l) => lines.push(l), today: () => TODAY });
  return { ...r, text: lines.join("\n") };
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  const post = (path, body) => app.request("POST", `/invoice-tracker${path}`, { token: world.admin.token, body });
  const base = { vendorName: "Move Fragrance Supply", orderDate: "2026-10-01", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 10 }], shippingAmount: 0, miscellaneousAmount: 0 };

  // Through the real routes ($100 each).
  const partial = await post("", { ...base, invoiceNumber: "MV-PARTIAL", paymentStatus: "partial", partialPaymentAmount: 30, paymentDueBy: PARTIAL_DUE });
  assert.equal(partial.status, 201, JSON.stringify(partial.body));
  ids.partial = partial.body.id;
  ids.credit = (await post("", { ...base, invoiceNumber: "MV-CREDIT", paymentStatus: "credit", paymentDueBy: "2026-12-20" })).body.id;
  ids.creditPaid = (await post("", { ...base, invoiceNumber: "MV-CREDIT-PAID", paymentStatus: "credit", paymentDueBy: "2026-11-30" })).body.id;
  assert.equal((await post(`/${ids.creditPaid}/partial-payments`, { amount: 25, paymentDate: "2026-11-02" })).status, 200);

  // In SQL, as older rows look.
  const v = await createVendor(sequelize, { name: "Move SQL Vendor" });
  const termsVendor = await createVendor(sequelize, { name: "Move Net 30 Vendor" });
  await addTermsAgreement(sequelize, termsVendor, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  ids.vendor = v;
  ids.paid = await createInvoice(sequelize, { vendorId: v, number: "MV-PAID", orderDate: "2026-09-01", totalCents: 50000, paymentStatus: "paid", paymentDate: "2026-09-20" });
  ids.paidRows = await createInvoice(sequelize, { vendorId: v, number: "MV-PAIDROWS", orderDate: "2026-09-05", totalCents: 9000, paymentStatus: "paid", paymentDate: "2026-10-30" });
  ids.unpaid = await createInvoice(sequelize, { vendorId: v, number: "MV-UNPAID", orderDate: "2026-11-03", totalCents: 2000 });
  ids.unpaidTerms = await createInvoice(sequelize, { vendorId: termsVendor, number: "MV-NET30", orderDate: "2026-11-10", totalCents: 4000 });
  ids.zeroUnpaid = await createInvoice(sequelize, { vendorId: v, number: "MV-ZERO", orderDate: "2026-11-11", totalCents: 0 });
  ids.zeroPaid = await createInvoice(sequelize, { vendorId: v, number: "MV-ZERO-PAID", orderDate: "2026-08-11", totalCents: 0, paymentStatus: "paid", paymentDate: "2026-08-12" });
  ids.archived = await createInvoice(sequelize, { vendorId: v, number: "MV-ARCHIVED", orderDate: "2026-07-01", totalCents: 700, isArchived: true });
  await sequelize.query(
    "INSERT INTO invoiceTrackerPartialPayments (invoiceId, amount, paymentDate, createdAt, updatedAt) VALUES (:id, '20.00', '2026-10-01', '2026-10-20 10:00:00', NOW())",
    { replacements: { id: ids.paidRows } }
  );
});

after(async () => {
  await app.close();
  await sequelize.close();
});

test("before the move the guard is dormant: the Invoice Tracker can change payment fields directly", async () => {
  await sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = 'credit', paymentDueBy = '2026-12-31' WHERE id = :id", { replacements: { id: ids.unpaid } });
  await sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = 'unpaid', paymentDueBy = NULL WHERE id = :id", { replacements: { id: ids.unpaid } });
  assert.equal((await fields(ids.unpaid)).paymentStatus, "unpaid");
});

test("--dry-run writes nothing and predicts every invoice", async () => {
  const before = await checksums();
  const { exitCode, plan, text } = await cli(["--dry-run"]);
  assert.equal(exitCode, 0, text);
  assert.equal(await checksums(), before, "the dry run wrote nothing");
  assert.match(text, /Nothing was written/);
  const by = new Map(plan.items.map((i) => [i.invoiceId, i]));
  const at = (id) => by.get(id);

  assert.equal(plan.moved, false);
  assert.equal(plan.invoices, 10);
  assert.equal(plan.toSchedule, 10);
  assert.equal(plan.blocked, 0);
  assert.deepEqual(at(ids.paid).expected, { paymentStatus: "paid", paymentDate: "2026-09-20", paymentDueBy: null, partialPaymentAmountCents: null });
  assert.deepEqual(at(ids.paid).changes, []);
  assert.deepEqual(at(ids.paidRows).settlements.map((s) => [s.amountCents, s.date]), [
    [2000, "2026-10-01"],
    [7000, "2026-10-30"],
  ]);
  assert.deepEqual(at(ids.paidRows).changes, []);
  assert.deepEqual(at(ids.partial).expected, { paymentStatus: "partial", paymentDate: null, paymentDueBy: PARTIAL_DUE, partialPaymentAmountCents: 3000 });
  assert.deepEqual(at(ids.partial).changes, []);
  assert.deepEqual(at(ids.credit).changes, []);
  // "credit" with a payment row becomes "partial" (the Invoice Tracker kept "credit"); amount and due date are kept.
  assert.deepEqual(at(ids.creditPaid).before.partialPaymentAmountCents, 2500);
  assert.deepEqual(at(ids.creditPaid).changes, ["paymentStatus"]);
  assert.deepEqual(at(ids.creditPaid).expected, { paymentStatus: "partial", paymentDate: null, paymentDueBy: "2026-11-30", partialPaymentAmountCents: 2500 });
  assert.deepEqual(at(ids.unpaid).changes, []);
  // No typed due date: the vendor's net 30 terms give one, so it becomes "credit" with that date.
  assert.equal(at(ids.unpaidTerms).schedule.source, "vendor_default");
  assert.deepEqual(at(ids.unpaidTerms).expected, { paymentStatus: "credit", paymentDate: null, paymentDueBy: "2026-12-10", partialPaymentAmountCents: null });
  // $0 invoices keep what they show.
  assert.equal(at(ids.zeroUnpaid).noBalance, true);
  assert.deepEqual(at(ids.zeroUnpaid).changes, []);
  assert.deepEqual(at(ids.zeroPaid).expected.paymentStatus, "paid");
  assert.deepEqual(at(ids.zeroPaid).changes, []);
  assert.deepEqual(at(ids.archived).changes, []);
  // The route dated MV-PARTIAL's first payment with its due date; the move uses the day it was entered.
  // The New York day it was entered (stored at the app's fixed -04:00 offset, so after 11 PM in winter the stored
  // date is the next day).
  const stored = (await one(sequelize, "SELECT DATE_FORMAT(createdAt, '%Y-%m-%dT%H:%i:%s') AS d FROM invoiceTrackerPartialPayments WHERE invoiceId = :id", { id: ids.partial })).d;
  const entered = nyDateOfStored(stored, sequelize.options.timezone);
  assert.deepEqual(at(ids.partial).settlements.map((x) => [x.amountCents, x.date]), [[3000, entered]]);
  assert.match(at(ids.partial).notes[0], new RegExp(`dated .*, the day it was entered, not the due date ${PARTIAL_DUE}`));
  assert.equal(plan.settlements, 5);
  assert.equal(plan.settlementCents, 50000 + 2000 + 7000 + 3000 + 2500);
  assert.equal(plan.changed, 2);
  assert.match(text, /MV-NET30.*Due date from the vendor's terms/);
});

test("--apply needs an approval reference and a reason; blockers refuse the move and nothing is written", async () => {
  assert.equal((await cli(["--apply"])).exitCode, 2);
  assert.equal((await cli(["--apply", "--approval", "OWNER-1"])).exitCode, 2);

  const over = await createInvoice(sequelize, { vendorId: ids.vendor, number: "MV-OVER", orderDate: "2026-09-06", totalCents: 1000, paymentStatus: "partial", paymentDueBy: "2026-10-06", partialPaymentCents: 1500 });
  await sequelize.query("INSERT INTO invoiceTrackerPartialPayments (invoiceId, amount, paymentDate, createdAt, updatedAt) VALUES (:id, '15.00', '2026-09-20', NOW(), NOW())", {
    replacements: { id: over },
  });
  const before = await checksums();
  const r = await cli(["--apply", "--approval", "OWNER-1", "--reason", "Release 2 payment move"]);
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /1 invoice\(s\) must be corrected before the payment move\. Nothing was changed\./);
  assert.match(r.text, /MV-OVER #\d+: The Invoice Tracker's payment record doesn't add up: partial-payment rows total 1500 cents, more than the invoice total 1000/);
  assert.equal(await checksums(), before);
  await sequelize.query("DELETE FROM invoiceTrackerPartialPayments WHERE invoiceId = :id", { replacements: { id: over } });
  await sequelize.query("DELETE FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id", { replacements: { id: over } });
  await sequelize.query("DELETE FROM invoiceTrackerInvoices WHERE id = :id", { replacements: { id: over } });
});

test("a failure part-way through the move leaves nothing behind", async () => {
  const before = await checksums();
  const authority = createAuthorityRegistry({ sequelize });
  const ledger = createLedger({ sequelize, authority, today: () => TODAY });
  let settled = 0;
  const failing = {
    ...ledger,
    within: (t) => {
      const inner = ledger.within(t);
      return {
        ...inner,
        recordLegacySettlement: async (...args) => {
          settled += 1;
          if (settled === 3) throw new Error("injected failure after two settlements");
          return inner.recordLegacySettlement(...args);
        },
      };
    },
  };
  await assert.rejects(
    paymentMove.apply(sequelize, { ledger: failing, authority, query: ledger.query, approvalRef: "OWNER-1", reason: "Release 2 payment move", today: TODAY }),
    /injected failure/
  );
  assert.equal(settled, 3);
  assert.equal(await checksums(), before, "schedules, settlements and requests were rolled back");
  assert.equal(await count(sequelize, "invoiceTerms"), 0);
});

test("--apply moves payments to Purchasing in one step, exactly as the dry run said", async () => {
  const planned = (await cli(["--dry-run"])).plan;
  const r = await cli(["--apply", "--approval", "OWNER-1", "--reason", "Release 2 payment move"]);
  assert.equal(r.exitCode, 0, r.text);
  assert.match(r.text, /Payment move done/);
  assert.equal(r.result.summary.settlements, 5);
  assert.equal(r.result.summary.fieldsChanged, 2);

  for (const item of planned.items) {
    // eslint-disable-next-line no-await-in-loop
    const f = await fields(item.invoiceId);
    const actual = {
      paymentStatus: f.paymentStatus,
      paymentDate: f.paymentDate,
      paymentDueBy: f.paymentDueBy,
      partialPaymentAmountCents: f.partialPaymentAmount === null ? null : Math.round(Number(f.partialPaymentAmount) * 100),
    };
    assert.deepEqual(actual, item.expected, item.invoiceNumber);
    assert.equal(Number(f.paymentProjectionSeq), item.changes.length ? 1 : 0, item.invoiceNumber);
  }
  const authority = await rowsOf(sequelize, "SELECT writeType, owner, stage, approvalRef, firstNewRecordAt FROM purchasingAuthority WHERE writeType IN (:t) ORDER BY writeType", {
    t: paymentMove.MOVED_TYPES,
  });
  assert.deepEqual(
    authority.map((a) => [a.writeType, a.owner, a.stage, a.approvalRef]),
    [
      ["invoice.due_dates", "service", "S3", "OWNER-1"],
      ["invoice.payment_status_fields", "service", "S3", "OWNER-1"],
      ["payments.record", "service", "S3", "OWNER-1"],
    ]
  );
  assert.ok(authority.find((a) => a.writeType === "payments.record").firstNewRecordAt, "forward only from now on");
  assert.equal(await count(sequelize, "invoiceTerms"), 10);
  assert.equal(await count(sequelize, "vendorTransactions", "type = 'legacy_settlement'"), 5);
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'invoice.payment_fields_projected'"), 2);
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'payments.moved'"), 1);
  const ledger = createLedger({ sequelize, today: () => TODAY });
  const c = await ledger.query.controls({ today: TODAY });
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
  assert.equal(c.checks.find((x) => x.key === 12).detail, "10 invoices");
  assert.deepEqual((await cli(["--verify"])).exitCode, 0);
});

test("a second --apply changes nothing", async () => {
  const before = await checksums();
  const r = await cli(["--apply", "--approval", "OWNER-1", "--reason", "Release 2 payment move"]);
  assert.equal(r.exitCode, 0, r.text);
  assert.match(r.text, /had already run\. Nothing was changed\./);
  assert.equal(await checksums(), before);
});

test("after the move the database refuses payment-field changes from anything but the ledger", async () => {
  const guard = /Payment fields are recorded in Purchasing now/;
  await assert.rejects(sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = 'paid' WHERE id = :id", { replacements: { id: ids.unpaid } }), guard);
  await assert.rejects(sequelize.query("UPDATE invoiceTrackerInvoices SET paymentDueBy = '2027-01-01' WHERE id = :id", { replacements: { id: ids.credit } }), guard);
  await assert.rejects(sequelize.query("UPDATE invoiceTrackerInvoices SET partialPaymentAmount = 1 WHERE id = :id", { replacements: { id: ids.partial } }), guard);
  // Other fields, and writing a payment field with its current value, still work.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET notes = 'checked', paymentStatus = 'credit' WHERE id = :id", { replacements: { id: ids.credit } });
  await assert.rejects(
    createInvoice(sequelize, { vendorId: ids.vendor, number: "MV-NEW-PAID", totalCents: 100, paymentStatus: "paid", paymentDate: "2026-12-01" }),
    /a new invoice starts unpaid/
  );
  await assert.rejects(
    sequelize.query("INSERT INTO invoiceTrackerPartialPayments (invoiceId, amount, paymentDate, createdAt, updatedAt) VALUES (:id, '1.00', '2026-12-01', NOW(), NOW())", {
      replacements: { id: ids.credit },
    }),
    /old partial-payment log is read-only/
  );
  await assert.rejects(sequelize.query("UPDATE invoiceTrackerPartialPayments SET amount = 1 WHERE invoiceId = :id", { replacements: { id: ids.partial } }), /read-only/);
});

test("after the move a ledger payment writes the Invoice Tracker's fields in the same transaction", async () => {
  const ledger = createLedger({ sequelize, authority: createAuthorityRegistry({ sequelize }), today: () => TODAY });
  const before = await one(sequelize, "SELECT DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s.%f') AS u FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.unpaid });
  const requestId = rid("pay");
  await ledger.recordPayment({ requestId, vendorId: ids.vendor, amountCents: 500, date: TODAY, method: "ach", allocations: [{ invoiceId: ids.unpaid, amountCents: 500 }] }, ADMIN);
  let f = await fields(ids.unpaid);
  assert.deepEqual([f.paymentStatus, Number(f.partialPaymentAmount), f.paymentDueBy], ["partial", 5, null]);
  const afterFirst = await one(sequelize, "SELECT DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s.%f') AS u FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.unpaid });
  assert.ok(afterFirst.u > before.u, "updatedAt moves, so an Invoice Tracker dialog opened before the payment is refused");
  const ev = await one(sequelize, "SELECT beforeJson, afterJson, requestId FROM purchasingEvents WHERE action = 'invoice.payment_fields_projected' AND invoiceId = :id ORDER BY id DESC LIMIT 1", {
    id: ids.unpaid,
  });
  assert.equal(ev.requestId, requestId);
  const afterJson = typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson;
  assert.equal(afterJson.paymentStatus, "partial");

  await ledger.recordPayment({ requestId: rid("pay"), vendorId: ids.vendor, amountCents: 1500, date: TODAY, method: "ach", allocations: [{ invoiceId: ids.unpaid, amountCents: 1500 }] }, ADMIN);
  f = await fields(ids.unpaid);
  assert.deepEqual([f.paymentStatus, f.paymentDate, f.partialPaymentAmount], ["paid", TODAY, null]);
  const c = await ledger.query.controls({ today: TODAY });
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
});

test("the control check catches payment fields that no longer match the ledger", async () => {
  // Simulates a bug that bypassed the projection (the guard only lets a write through with a new sequence number).
  await sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = 'unpaid', paymentProjectionSeq = paymentProjectionSeq + 1 WHERE id = :id", {
    replacements: { id: ids.credit },
  });
  const r = await cli(["--verify"]);
  assert.equal(r.exitCode, 1);
  assert.match(r.text, /control 12 failed: Invoice Tracker payment fields equal the ledger \(MV-CREDIT \(paymentStatus\)\)/);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = 'credit', paymentProjectionSeq = paymentProjectionSeq + 1 WHERE id = :id", {
    replacements: { id: ids.credit },
  });
  assert.equal((await cli(["--verify"])).exitCode, 0);
});

test("the guard migration refuses to be undone after the move", async () => {
  // eslint-disable-next-line global-require
  const migration = require("../../../migrations/20261205_purchasing_060_payment_move");
  // Only meaningful (and only safe) once the move has run: otherwise down() would really drop the guard.
  const moved = await count(sequelize, "purchasingAuthority", "writeType = 'payments.record' AND owner = 'service'");
  assert.equal(moved, 1, "the move must have run before this test");
  await assert.rejects(migration.down(sequelize.getQueryInterface()), /The payment move has run/);
  const triggers = await rowsOf(sequelize, "SHOW TRIGGERS WHERE `Trigger` LIKE '%guard%'");
  assert.ok(triggers.length >= 4);
});
