"use strict";

// Every scenario of the approved reference seed (Finance Prototype), replayed command by command through the
// database services and compared with the reference engine: dashboard, vendors, invoices, schedule lines,
// transactions, applications, statements, aging and the control checks.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const E = require("./reference/engine");
const Seed = require("./reference/seed");
const { makeLedger, rid, ADMIN, rowsOf, one, ledgerSnapshot } = require("./support/fixtures");
const { createMirror, recordSeed, dateOf } = require("./support/mirror");

let db;
let sequelize;
let ledger;
let mirror;
let S;

const step = async (name, args) => {
  ledger.clock.today = dateOf(name, args, S) || Seed.TODAY;
  await mirror.apply(S, name, args);
  S = E.run(S, name, args).state;
  await mirror.syncNew(S);
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  ledger = makeLedger(sequelize);
  mirror = createMirror({ sequelize, ledger });
  const { commands } = recordSeed(Seed);
  S = E.create(Seed.TODAY);
  for (const [name, args] of commands) {
    // eslint-disable-next-line no-await-in-loop
    await step(name, args);
  }
  S.today = Seed.TODAY;
  ledger.clock.today = Seed.TODAY;
});

after(() => sequelize.close());

const dbId = (kind, engineId) => mirror.ids[kind].get(engineId);
const summaryOf = (engineInvoiceId) => ledger.query.invoiceSummary(dbId("invoice", engineInvoiceId), { asOf: Seed.TODAY });

test("the seed replays through the database and the dashboard shows the approved figures", async () => {
  const d = await ledger.query.dashboard({ today: Seed.TODAY, paidDays: 30 });
  // Approved Dec 4 as 92,865.65 outstanding, 22,935.40 overdue, 86,115.65 net. Decision R2-3 (owner, Dec 7) leaves the
  // archived invoice C-5490 (1,120.00 open, overdue) out of what is owed, so each is 1,120.00 lower; nothing else changed.
  assert.equal(d.outstandingCents, 9286565 - 112000);
  assert.deepEqual(d.buckets, { overdue: 2293540 - 112000, today: 327550, d7: 2478000, d30: 2084475, later: 980000, nodate: 1123000 });
  assert.equal(d.heldCents, 245000);
  assert.equal(d.creditsCents, 175000);
  assert.equal(d.advancesCents, 500000);
  assert.equal(d.netCents, 8611565 - 112000);
  assert.equal(d.paidCents, 2500000);
});

test("every vendor, invoice, line, transaction, application, statement and aging figure equals the reference engine", async () => {
  assert.deepEqual(await mirror.compare(S), []);
});

test("the 10 control checks pass (and the as-of replay check)", async () => {
  const c = await ledger.query.controls({ today: Seed.TODAY });
  assert.deepEqual(
    c.checks.filter((x) => !x.ok),
    []
  );
  // 10 reference checks, the as-of replay, and (Release 2) the two payment-move checks, not applicable here.
  assert.equal(c.checks.length, 13);
  assert.deepEqual(
    c.checks.filter((x) => x.key >= 12).map((x) => x.detail),
    ["not applicable until the payment move", "not applicable until the payment move"]
  );
  assert.deepEqual(c.needsResync, []);
});

test("scenario O: installments rescheduled after payments; the paid $6,000 stays where it was, applications never move", async () => {
  const id = dbId("invoice", "H-3302");
  const rows = await rowsOf(
    sequelize,
    "SELECT id, scheduleVersion AS v, seq, status, amount, appliedAmount, originalAmount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate, DATE_FORMAT(splitOn, '%Y-%m-%d') AS splitOn FROM invoiceObligations WHERE invoiceId = :id ORDER BY scheduleVersion, seq",
    { id }
  );
  assert.deepEqual(
    rows.map((r) => [r.v, r.seq, r.status, r.amount, r.originalAmount, r.splitOn]),
    [
      [1, 1, "active", "10000.00", "10000.00", null],
      [1, 2, "active", "6000.00", "10000.00", "2026-11-05"],
      [1, 3, "superseded", "10000.00", "10000.00", null],
      [2, 1, "active", "7000.00", "7000.00", null],
      [2, 2, "active", "7000.00", "7000.00", null],
    ]
  );
  const apps = await rowsOf(sequelize, "SELECT obligationId, amount, status FROM vendorApplications WHERE invoiceId = :id ORDER BY id", { id });
  assert.deepEqual(apps.map((a) => [a.obligationId, a.amount]), [
    [rows[0].id, "10000.00"],
    [rows[1].id, "6000.00"],
    [rows[3].id, "1000.00"],
  ]);
});

test("scenario P and S: a partly applied rebate keeps $500 free; a deposit partly refunded and partly applied", async () => {
  const cr = (await ledger.query.listTransactions({ vendorId: dbId("vendor", "V4"), type: "credit_memo" })).items[0];
  assert.equal(cr.appliedCents, 100000);
  assert.equal(cr.unappliedCents, 50000);
  const dep = (await ledger.query.listTransactions({ vendorId: dbId("vendor", "V5"), type: "payment" })).items.find((t) => t.id === dbId("txn", "PAY-099"));
  assert.deepEqual([dep.amountCents, dep.appliedCents, dep.refundedCents, dep.unappliedCents], [300000, 120000, 180000, 0]);
});

test("scenario T and U: two holds on one invoice; a hold and a credit for the same damage, nothing applied automatically", async () => {
  const h = await summaryOf("H-3310");
  assert.equal(h.holds.length, 2);
  assert.equal(h.heldCents, 120000);
  assert.equal(h.payableNowCents, h.openCents - 120000);
  const e = E.invoiceSummary(S, "H-3310");
  assert.deepEqual(h.obligations.map((o) => o.heldCents), e.obls.map((o) => e.holdByObl[o.id] || 0));
  const n = await summaryOf("N-1057");
  assert.equal(n.heldCents, 125000);
  assert.equal(n.appliedByType.creditCents, 0);
  const v1 = await ledger.query.vendorBalance(dbId("vendor", "V1"), { asOf: Seed.TODAY });
  assert.equal(v1.creditsCents, 125000);
  assert.deepEqual(v1.lastConfirmedCredit, { availableCreditCents: 2400000, confirmedOn: "2026-11-20", ageDays: 13, source: "Vendor rep email" });
});

test("scenario V: an advance waits to be applied; a gross-basis vendor is over its credit limit", async () => {
  const v2 = await ledger.query.vendorBalance(dbId("vendor", "V2"), { asOf: Seed.TODAY });
  const ev = E.vendorSummary(S, "V2");
  assert.equal(v2.advancesCents, 500000);
  assert.equal(v2.exposureBasis, "gross");
  assert.equal(v2.exposureCents, v2.outstandingCents);
  assert.equal(v2.over, ev.over);
  assert.equal(v2.over, true);
});

test("failed ACH and payment recorded in error: balances restored, history and reasons kept", async () => {
  const c = await summaryOf("C-5520");
  assert.equal(c.status, "unpaid");
  assert.equal(c.overdueCents, 781540);
  const failed = await one(sequelize, "SELECT status, DATE_FORMAT(failedOn, '%Y-%m-%d') AS failedOn, statusReason FROM vendorTransactions WHERE id = :id", {
    id: dbId("txn", "PAY-105"),
  });
  assert.deepEqual(failed, { status: "failed", failedOn: "2026-11-24", statusReason: "ACH returned (R01, insufficient funds)" });
  const apps = await rowsOf(sequelize, "SELECT status, DATE_FORMAT(reversedOn, '%Y-%m-%d') AS reversedOn, reversalReason FROM vendorApplications WHERE transactionId = :id", {
    id: dbId("txn", "PAY-110"),
  });
  assert.deepEqual(apps, [{ status: "reversed", reversedOn: "2026-11-29", reversalReason: "Recorded in error; the payment was never sent" }]);
});

test("legacy settlement, an archived invoice out of what is owed (R2-3), and no due date invented while waiting for the received date", async () => {
  const m = await summaryOf("M-760");
  assert.equal(m.status, "paid");
  assert.equal(m.appliedByType.legacySettlementCents, 1240000);
  assert.equal(m.appliedByType.paymentCents, 0);
  const ls = await one(sequelize, "SELECT type, isLegacy, number FROM vendorTransactions WHERE id = :id", { id: dbId("txn", "LS-0337") });
  assert.equal(ls.type, "legacy_settlement");
  assert.equal(ls.isLegacy, 1);
  // Its own figures stay (it can still be opened); the vendor's balance, aging and statement leave it out.
  const c = await summaryOf("C-5490");
  assert.equal(c.isArchived, true);
  assert.equal(c.openCents, 112000);
  const v2 = dbId("vendor", "V2");
  assert.equal((await ledger.query.vendorBalance(v2, { asOf: Seed.TODAY })).outstandingCents, E.vendorSummary(S, "V2").outstanding);
  assert.ok(!(await ledger.query.aging({ asOf: Seed.TODAY, vendorId: v2 })).rows.some((r) => r.invoiceId === c.invoiceId));
  assert.ok(!(await ledger.query.statement(v2)).lines.some((l) => l.reference === "C-5490"));
  const w = await summaryOf("C-5541");
  assert.equal(w.nextDue.dueDate, null);
  assert.equal(w.nextDue.dueNote, "Waiting for received date");
  assert.equal(w.obligations[0].bucket, "nodate");
});

test("the reference's refused commands are refused by the database too, and change nothing", async () => {
  const before = await ledgerSnapshot(sequelize);
  const v1 = dbId("vendor", "V1");
  const n1057 = dbId("invoice", "N-1057");
  const attempts = [
    () => ledger.recordPayment({ requestId: rid("f"), vendorId: v1, amountCents: 100, date: Seed.TODAY, allocations: [{ invoiceId: n1057, amountCents: 200 }] }, ADMIN),
    () => ledger.recordPayment({ requestId: rid("f"), vendorId: v1, amountCents: 99999999, date: Seed.TODAY, allocations: [{ invoiceId: n1057, amountCents: 99999999 }] }, ADMIN),
    () => ledger.allocate({ requestId: rid("f"), transactionId: dbId("txn", "PAY-107"), date: Seed.TODAY, allocations: [{ invoiceId: dbId("invoice", "N-1063"), amountCents: 100 }] }, ADMIN),
    () => ledger.allocate({ requestId: rid("f"), transactionId: dbId("txn", "CR-202"), date: Seed.TODAY, allocations: [{ invoiceId: dbId("invoice", "H-3310"), amountCents: 60000 }] }, ADMIN),
    () => ledger.recordRefund({ requestId: rid("f"), refundOfId: dbId("txn", "PAY-099"), amountCents: 1, date: Seed.TODAY }, ADMIN),
    () => ledger.reversePayment({ requestId: rid("f"), transactionId: dbId("txn", "PAY-099"), mode: "reversed", reason: "trying", date: Seed.TODAY }, ADMIN),
    () => ledger.recordPayment({ requestId: rid("f"), vendorId: v1, amountCents: 10.5, date: Seed.TODAY }, ADMIN),
    () => ledger.reschedule({ requestId: rid("f"), invoiceId: dbId("invoice", "N-1063"), reason: "bad sum", date: Seed.TODAY, rows: [{ amountCents: 1, dueDate: "2027-01-01" }] }, ADMIN),
  ];
  const codes = [];
  for (const a of attempts) {
    // eslint-disable-next-line no-await-in-loop
    const r = await a().then(
      () => null,
      (e) => e
    );
    assert.ok(r, "expected a refusal");
    assert.ok(r.status >= 400 && r.status < 500, `${r.code}: ${r.message}`);
    codes.push(r.code);
  }
  assert.deepEqual(codes, ["exceeds_unapplied", "exceeds_open", "cross_vendor", "exceeds_unapplied", "exceeds_unapplied", "has_refunds", "bad_amount", "schedule_mismatch"]);
  assert.equal(await ledgerSnapshot(sequelize), before);
});

test("the reference's follow-up operations give the same balances: multi-invoice payment, reversal, received date, release then credit", async () => {
  const today = Seed.TODAY;
  // The approved follow-up paid three invoices, one of them the archived C-5490. Since decision R2-3 (Dec 7) nothing new
  // goes on an archived invoice: the reference and the database both refuse it, and nothing is written.
  const withArchived = {
    id: "PAY-201",
    type: "payment",
    vendorId: "V2",
    date: today,
    amount: 2000000,
    allocations: [
      { invoiceId: "C-5490", amount: 112000 },
      { invoiceId: "C-5520", amount: 781540 },
      { invoiceId: "C-5534", amount: 1000000 },
    ],
  };
  assert.throws(() => E.run(S, "postTxn", withArchived), /C-5490 is archived/);
  const before = await ledgerSnapshot(sequelize);
  await assert.rejects(() => mirror.apply(S, "postTxn", withArchived), (e) => e.status === 409 && e.code === "invoice_archived");
  assert.deepEqual(await ledgerSnapshot(sequelize), before);
  // The same payment on the two invoices that aren't archived; the rest stays as an advance.
  await step("postTxn", { ...withArchived, allocations: withArchived.allocations.slice(1) });
  S.today = today;
  assert.deepEqual(await mirror.compare(S), []);
  assert.equal((await ledger.query.vendorBalance(dbId("vendor", "V2"), { asOf: today })).advancesCents, 500000 + 106460 + 112000);
  await step("reverseTxn", { txnId: "PAY-201", kind: "reversed", date: today, reason: "test" });
  await step("setDate", { invoiceId: "C-5541", field: "receivedDate", date: today });
  assert.equal((await summaryOf("C-5541")).nextDue.dueDate, "2026-12-18");
  await step("releaseHold", { holdId: 1, date: today, reason: "Credit CR-201 confirmed" });
  await step("allocate", { txnId: "CR-201", date: today, allocations: [{ invoiceId: "N-1057", amount: 125000 }] });
  S.today = today;
  assert.deepEqual(await mirror.compare(S), []);
  const n = await summaryOf("N-1057");
  assert.equal(n.openCents, E.invoiceSummary(S, "N-1057").open);
  assert.equal(n.appliedByType.creditCents, 125000);
});
