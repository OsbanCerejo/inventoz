"use strict";

// LedgerService commands: payments and allocations, advances, unallocation, credits, refunds, reversals and
// failures, holds, legacy settlements, idempotency, failure injection (full rollback), audit events, and the
// rule that the Invoice Tracker's legacy payment columns are never written.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { createAuthorityRegistry } = require("../../../modules/purchasing/flags/authorityRegistry");
const { rid, ADMIN, CLERK, makeLedger, createVendor, addTermsAgreement, createInvoice, rowsOf, one, count, ledgerSnapshot } = require("./support/fixtures");

let sequelize;
let ledger;
let v;
let w;

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-04" });
  v = await createVendor(sequelize, { name: "Command Vendor One" });
  w = await createVendor(sequelize, { name: "Command Vendor Two" });
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 2, intervalDays: 30, firstDueDays: 30 } });
  await addTermsAgreement(sequelize, w, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
});
after(() => sequelize.close());

const invoice = async (vendorId, totalCents, orderDate = "2026-10-01") => {
  const id = await createInvoice(sequelize, { vendorId, orderDate, totalCents });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id }, ADMIN);
  return id;
};
const activeLines = (invoiceId) =>
  rowsOf(sequelize, "SELECT id, amount, appliedAmount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate FROM invoiceObligations WHERE invoiceId = :invoiceId AND status = 'active' ORDER BY seq", {
    invoiceId,
  });
const pay = (vendorId, amountCents, allocations = [], extra = {}) =>
  ledger.recordPayment({ requestId: rid("pay"), vendorId, amountCents, method: "ach", reference: "ACH 1", allocations, ...extra }, extra.actor || ADMIN);
const refused = async (promise, status, code) => {
  const e = await promise.then(
    () => null,
    (x) => x
  );
  assert.ok(e, `expected ${code}`);
  assert.equal(e.code, code, e.message);
  assert.equal(e.status, status);
};
const controlsOk = async () => {
  const c = await ledger.query.controls();
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
};

test("a payment allocates by line or by invoice (earliest due first); the remainder stays as an advance", async () => {
  const a = await invoice(v, 20000);
  const b = await invoice(v, 10000);
  const [b1] = await activeLines(b);
  const legacyBefore = await rowsOf(sequelize, "SELECT id, paymentStatus, partialPaymentAmount, paymentDate, paymentDueBy, updatedAt FROM invoiceTrackerInvoices ORDER BY id");
  const r = await pay(v, 25000, [
    { invoiceId: a, amountCents: 15000 },
    { obligationId: b1.id, amountCents: 3000 },
  ]);
  assert.match(r.transaction.number, /^PAY-\d{6}$/);
  assert.deepEqual(r.applications.map((x) => x.amountCents), [10000, 5000, 3000]);
  assert.deepEqual((await activeLines(a)).map((l) => l.appliedAmount), ["100.00", "50.00"]);
  assert.equal(r.transaction.appliedCents, 18000);
  assert.equal(r.transaction.unappliedCents, 7000);
  const bal = await ledger.query.vendorBalance(v);
  assert.equal(bal.advancesCents, 7000);
  assert.equal(bal.outstandingCents, 30000 - 18000);
  // The stored counters were recalculated by SUM and the event carries the details.
  const t = await one(sequelize, "SELECT appliedAmount, refundedAmount, status, requestId FROM vendorTransactions WHERE id = :id", { id: r.transaction.id });
  assert.deepEqual([t.appliedAmount, t.refundedAmount, t.status], ["180.00", "0.00", "posted"]);
  const ev = await one(sequelize, "SELECT action, entityType, vendorId, afterJson FROM purchasingEvents WHERE action = 'payment.recorded'");
  assert.equal(ev.vendorId, v);
  assert.equal((typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson).applications.length, 3);
  // The Invoice Tracker's legacy payment columns are never written.
  assert.deepEqual(await rowsOf(sequelize, "SELECT id, paymentStatus, partialPaymentAmount, paymentDate, paymentDueBy, updatedAt FROM invoiceTrackerInvoices ORDER BY id"), legacyBefore);
  await controlsOk();
});

test("allocations can't exceed the open amount or the payment, can't cross vendors, and need active lines", async () => {
  const a = await invoice(v, 10000);
  const x = await invoice(w, 10000);
  const [x1] = await activeLines(x);
  const snap = await ledgerSnapshot(sequelize);
  await refused(pay(v, 20000, [{ invoiceId: a, amountCents: 10001 }]), 409, "exceeds_open");
  await refused(pay(v, 5000, [{ invoiceId: a, amountCents: 6000 }]), 409, "exceeds_unapplied");
  await refused(pay(v, 5000, [{ invoiceId: x, amountCents: 100 }]), 409, "cross_vendor");
  await refused(pay(v, 5000, [{ obligationId: x1.id, amountCents: 100 }]), 409, "cross_vendor");
  await refused(pay(v, 5000, [{ invoiceId: 999999, amountCents: 100 }]), 404, "invoice_not_found");
  await refused(pay(v, 5000, [{ obligationId: 999999, amountCents: 100 }]), 404, "obligation_not_found");
  await refused(pay(v, 5000, [{ invoiceId: a, obligationId: x1.id, amountCents: 100 }]), 400, "bad_allocations");
  await refused(pay(v, 0), 400, "bad_amount");
  await refused(pay(v, -5), 400, "bad_amount");
  await refused(pay(v, 12.5), 400, "bad_amount");
  await refused(pay(v, 100, [], { method: "bitcoin" }), 400, "bad_method");
  await refused(pay(v, 100, [], { date: "2026-02-30" }), 400, "bad_date");
  await refused(pay(999999, 100), 404, "vendor_not_found");
  await refused(ledger.recordPayment({ vendorId: v, amountCents: 100 }, ADMIN), 400, "request_id_required");
  assert.equal(await ledgerSnapshot(sequelize), snap);

  // A superseded line can't be paid.
  await ledger.reschedule({ requestId: rid("rs"), invoiceId: a, reason: "new plan", date: "2026-12-04", rows: [{ amountCents: 10000, dueDate: "2027-01-01" }] }, ADMIN);
  const [old] = await rowsOf(sequelize, "SELECT id FROM invoiceObligations WHERE invoiceId = :a AND status = 'superseded' LIMIT 1", { a });
  await refused(pay(v, 100, [{ obligationId: old.id, amountCents: 100 }]), 409, "obligation_inactive");
  // A merged vendor takes no new money.
  await sequelize.query("UPDATE invoiceTrackerVendors SET status = 'merged', mergedIntoVendorId = :w WHERE id = :v", { replacements: { v, w } });
  await refused(pay(v, 100), 409, "vendor_merged");
});

test("allocate applies an advance or a credit later; failed payments and refunds can't be applied", async () => {
  const a = await invoice(v, 10000);
  const adv = await pay(v, 4000);
  assert.equal(adv.applications.length, 0);
  const r = await ledger.allocate({ requestId: rid("al"), transactionId: adv.transaction.id, allocations: [{ invoiceId: a, amountCents: 2500 }] }, ADMIN);
  assert.equal(r.transaction.unappliedCents, 1500);
  await refused(ledger.allocate({ requestId: rid("al"), transactionId: adv.transaction.id, allocations: [{ invoiceId: a, amountCents: 1501 }] }, ADMIN), 409, "exceeds_unapplied");
  await refused(ledger.allocate({ requestId: rid("al"), transactionId: adv.transaction.id, allocations: [] }, ADMIN), 400, "nothing_to_allocate");
  await refused(ledger.allocate({ requestId: rid("al"), transactionId: 999999, allocations: [{ invoiceId: a, amountCents: 1 }] }, ADMIN), 404, "transaction_not_found");
  await ledger.reversePayment({ requestId: rid("rv"), transactionId: adv.transaction.id, mode: "failed", reason: "returned R01" }, ADMIN);
  await refused(ledger.allocate({ requestId: rid("al"), transactionId: adv.transaction.id, allocations: [{ invoiceId: a, amountCents: 1 }] }, ADMIN), 409, "not_posted");
  const dep = await pay(v, 3000);
  const rf = await ledger.recordRefund({ requestId: rid("rf"), refundOfId: dep.transaction.id, amountCents: 1000 }, ADMIN);
  await refused(ledger.allocate({ requestId: rid("al"), transactionId: rf.transaction.id, allocations: [{ invoiceId: a, amountCents: 1 }] }, ADMIN), 409, "refund_not_applicable");
  await controlsOk();
});

test("unallocate: marked reversed with date and reason, never deleted; effective today vs correct history (owner only)", async () => {
  const a = await invoice(v, 10000, "2026-11-01");
  ledger.clock.today = "2026-11-10";
  const p = await pay(v, 6000, [{ invoiceId: a, amountCents: 5000 }], { date: "2026-11-10" });
  const appId = p.applications[0].id;
  ledger.clock.today = "2026-11-20";
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: appId }, ADMIN), 400, "reason_required");
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: appId, reason: "wrong invoice", date: "2026-11-15" }, CLERK), 403, "backdating_requires_owner");
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: appId, reason: "wrong invoice", date: "2026-11-09" }, ADMIN), 400, "bad_date");
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: appId, reason: "wrong invoice", mode: "correct_history" }, CLERK), 403, "backdating_requires_owner");
  const r = await ledger.unallocate({ requestId: rid("un"), applicationId: appId, reason: "wrong invoice" }, CLERK);
  assert.equal(r.application.reversedOn, "2026-11-20");
  assert.equal(r.transaction.unappliedCents, 6000);
  assert.equal(r.application.amountCents, 5000);
  const row = await one(sequelize, "SELECT status, DATE_FORMAT(reversedOn, '%Y-%m-%d') AS reversedOn, reversalMode, reversalReason FROM vendorApplications WHERE id = :appId", { appId });
  assert.deepEqual(row, { status: "reversed", reversedOn: "2026-11-20", reversalMode: "effective_today", reversalReason: "wrong invoice" });
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: appId, reason: "again" }, ADMIN), 409, "application_not_active");
  // As of Nov 15 the application still counted (effective today); as of Nov 20 it doesn't.
  assert.equal((await ledger.query.aging({ asOf: "2026-11-15" })).totalCents, 5000);
  assert.equal((await ledger.query.aging({ asOf: "2026-11-20" })).totalCents, 10000);

  // correct_history: the application is treated as never having counted.
  const p2 = await ledger.allocate({ requestId: rid("al"), transactionId: p.transaction.id, date: "2026-11-20", allocations: [{ invoiceId: a, amountCents: 1000 }] }, ADMIN);
  ledger.clock.today = "2026-11-25";
  await ledger.unallocate({ requestId: rid("un"), applicationId: p2.applications[0].id, reason: "typo, never happened", mode: "correct_history" }, ADMIN);
  assert.equal((await ledger.query.aging({ asOf: "2026-11-22" })).totalCents, 10000);
  await controlsOk();
});

test("a legacy settlement is fully applied and stays so; amounts above the open amount are refused", async () => {
  const a = await invoice(v, 10000);
  await refused(ledger.recordLegacySettlement({ requestId: rid("ls"), invoiceId: a, amountCents: 10001 }, ADMIN), 409, "exceeds_open");
  const r = await ledger.recordLegacySettlement({ requestId: rid("ls"), invoiceId: a, date: "2026-05-10", originalStatus: "paid", note: "marked paid in the old tracker" }, ADMIN);
  assert.equal(r.transaction.type, "legacy_settlement");
  assert.equal(r.transaction.isLegacy, true);
  assert.equal(r.transaction.appliedCents, 10000);
  assert.match(r.transaction.number, /^LS-/);
  assert.match(r.transaction.reason, /status paid/);
  const s = await ledger.query.invoiceSummary(a);
  assert.equal(s.status, "paid");
  assert.equal(s.appliedByType.legacySettlementCents, 10000);
  assert.equal(s.appliedByType.paymentCents, 0);
  await refused(ledger.unallocate({ requestId: rid("un"), applicationId: r.applications[0].id, reason: "try" }, ADMIN), 409, "legacy_settlement_fixed");
  await refused(ledger.recordLegacySettlement({ requestId: rid("ls"), invoiceId: a }, ADMIN), 409, "nothing_open");
  await refused(ledger.recordRefund({ requestId: rid("rf"), refundOfId: r.transaction.id, amountCents: 1 }, ADMIN), 409, "not_refundable");
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: r.transaction.id, reason: "try" }, ADMIN), 409, "wrong_type");
  await controlsOk();
});

test("credits: category, memo number unique per vendor, links for why, allocations for where; reversal", async () => {
  const a = await invoice(v, 10000);
  await refused(ledger.recordCredit({ requestId: rid("cr"), vendorId: v, amountCents: 100 }, ADMIN), 400, "category_required");
  await refused(ledger.recordCredit({ requestId: rid("cr"), vendorId: v, amountCents: 100, categoryCode: "bogus" }, ADMIN), 400, "bad_category");
  const c = await ledger.recordCredit(
    {
      requestId: rid("cr"),
      vendorId: v,
      amountCents: 3000,
      categoryCode: "damaged_goods",
      memoNumber: "CM-77",
      links: [
        { targetType: "invoice", targetId: String(a) },
        { targetType: "product", targetId: "TST-ROSE-100", amountCents: 3000, note: "6 units" },
      ],
      allocations: [{ invoiceId: a, amountCents: 1000 }],
    },
    ADMIN
  );
  assert.match(c.transaction.number, /^CR-/);
  assert.equal(c.transaction.unappliedCents, 2000);
  assert.equal(await count(sequelize, "vendorTransactionLinks", "transactionId = :id", { id: c.transaction.id }), 2);
  await refused(ledger.recordCredit({ requestId: rid("cr"), vendorId: v, amountCents: 100, categoryCode: "rebate", memoNumber: "CM-77" }, ADMIN), 409, "duplicate_memo");
  await ledger.recordCredit({ requestId: rid("cr"), vendorId: w, amountCents: 100, categoryCode: "rebate", memoNumber: "CM-77" }, ADMIN);
  assert.equal((await ledger.query.invoiceSummary(a)).appliedByType.creditCents, 1000);
  assert.equal((await ledger.query.vendorBalance(v)).creditsCents, 2000);

  await refused(ledger.reverseCredit({ requestId: rid("rc"), transactionId: c.transaction.id, mode: "failed", reason: "x" }, ADMIN), 400, "bad_mode");
  const pay1 = await pay(v, 100);
  await refused(ledger.reverseCredit({ requestId: rid("rc"), transactionId: pay1.transaction.id, reason: "wrong type" }, ADMIN), 409, "wrong_type");
  const r = await ledger.reverseCredit({ requestId: rid("rc"), transactionId: c.transaction.id, reason: "vendor withdrew the credit" }, ADMIN);
  assert.equal(r.transaction.status, "reversed");
  assert.equal((await ledger.query.invoiceSummary(a)).appliedByType.creditCents, 0);
  assert.equal((await ledger.query.vendorBalance(v)).creditsCents, 0);
  await controlsOk();
});

test("refunds: of an advance or a credit, up to the free amount; a refunded credit can't be reversed", async () => {
  const a = await invoice(v, 10000);
  const dep = await pay(v, 30000, [{ invoiceId: a, amountCents: 10000 }]);
  await refused(ledger.recordRefund({ requestId: rid("rf"), refundOfId: dep.transaction.id, amountCents: 20001 }, ADMIN), 409, "exceeds_unapplied");
  await refused(ledger.recordRefund({ requestId: rid("rf"), refundOfId: dep.transaction.id, amountCents: 100, vendorId: w }, ADMIN), 409, "cross_vendor");
  const r = await ledger.recordRefund({ requestId: rid("rf"), refundOfId: dep.transaction.id, amountCents: 15000, method: "wire", reference: "WIRE-IN-1" }, ADMIN);
  assert.equal(r.source.refundedCents, 15000);
  assert.equal(r.source.unappliedCents, 5000);
  assert.match(r.transaction.number, /^RF-/);
  await refused(ledger.recordRefund({ requestId: rid("rf"), refundOfId: r.transaction.id, amountCents: 1 }, ADMIN), 409, "not_refundable");
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: dep.transaction.id, reason: "x reason" }, ADMIN), 409, "has_refunds");
  const cr = await ledger.recordCredit({ requestId: rid("cr"), vendorId: v, amountCents: 500, categoryCode: "rebate" }, ADMIN);
  await ledger.recordRefund({ requestId: rid("rf"), refundOfId: cr.transaction.id, amountCents: 500 }, ADMIN);
  await refused(ledger.reverseCredit({ requestId: rid("rc"), transactionId: cr.transaction.id, reason: "x reason" }, ADMIN), 409, "has_refunds");
  const st = await ledger.query.statement(v);
  assert.equal(st.closingBalanceCents, (await ledger.query.vendorBalance(v)).netCents);
  await controlsOk();
});

test("payment failure and reversal: applications reversed on the date, the reason kept, balances restored", async () => {
  const a = await invoice(v, 10000, "2026-10-01");
  ledger.clock.today = "2026-11-01";
  const p = await pay(v, 8000, [{ invoiceId: a, amountCents: 8000 }], { date: "2026-11-01" });
  ledger.clock.today = "2026-11-05";
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "failed" }, ADMIN), 400, "reason_required");
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "lost", reason: "x reason" }, ADMIN), 400, "bad_mode");
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "failed", reason: "returned", date: "2026-11-03" }, CLERK), 403, "backdating_requires_owner");
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "failed", reason: "returned", date: "2026-10-30" }, ADMIN), 400, "bad_date");
  const r = await ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "failed", reason: "ACH returned R01" }, CLERK);
  assert.equal(r.transaction.status, "failed");
  assert.equal(r.transaction.failedOn, "2026-11-05");
  assert.equal(r.transaction.statusReason, "ACH returned R01");
  assert.equal(r.reversedApplications.length, 2);
  assert.equal((await ledger.query.invoiceSummary(a)).openCents, 10000);
  assert.equal(await count(sequelize, "vendorApplications", "status = 'reversed' AND reversalReason = 'ACH returned R01' AND reversedOn = '2026-11-05'"), 2);
  await refused(ledger.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "reversed", reason: "again" }, ADMIN), 409, "not_posted");
  // The as-of replay counts the failed payment until the date it failed.
  assert.equal((await ledger.query.aging({ asOf: "2026-11-04" })).totalCents, 2000);
  assert.equal((await ledger.query.aging({ asOf: "2026-11-05" })).totalCents, 10000);
  const st = await ledger.query.statement(v);
  assert.deepEqual(st.lines.map((l) => [l.kind, l.amountCents]), [
    ["invoice", 10000],
    ["payment", -8000],
    ["payment_failed", 8000],
  ]);
  await controlsOk();
});

test("holds: invoice-level on the earliest due amount, line-level on one line; never change what is owed", async () => {
  const a = await invoice(v, 20000, "2026-10-01");
  const [l1, l2] = await activeLines(a);
  await refused(ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "because" }, ADMIN), 400, "bad_reason");
  await refused(ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "price", amountCents: 0 }, ADMIN), 400, "bad_amount");
  const h1 = await ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "pending_credit", amountCents: 12000, notes: "damaged cartons" }, ADMIN);
  let s = await ledger.query.invoiceSummary(a);
  assert.equal(s.openCents, 20000);
  assert.equal(s.heldCents, 12000);
  assert.equal(s.payableNowCents, 8000);
  assert.deepEqual(s.obligations.map((o) => o.heldCents), [10000, 2000]);
  const h2 = await ledger.placeHold({ requestId: rid("h"), invoiceId: a, obligationId: l2.id, reason: "price" }, ADMIN);
  s = await ledger.query.invoiceSummary(a);
  assert.deepEqual(s.obligations.map((o) => o.heldCents), [10000, 10000]);
  assert.equal(s.payableNowCents, 0);
  // A payment by invoice uses amounts not on hold first, then held amounts.
  await ledger.releaseHold({ requestId: rid("rl"), holdId: h2.hold.id, reason: "price confirmed" }, ADMIN);
  const p = await pay(v, 9000, [{ invoiceId: a, amountCents: 9000 }]);
  assert.deepEqual(p.applications.map((x) => [x.obligationId, x.amountCents]), [
    [l2.id, 8000],
    [l1.id, 1000],
  ]);
  await refused(ledger.releaseHold({ requestId: rid("rl"), holdId: h2.hold.id, reason: "again" }, ADMIN), 409, "hold_not_active");
  await refused(ledger.releaseHold({ requestId: rid("rl"), holdId: h1.hold.id }, ADMIN), 400, "reason_required");
  await ledger.releaseHold({ requestId: rid("rl"), holdId: h1.hold.id, reason: "credit received" }, ADMIN);
  await pay(v, 11000, [{ invoiceId: a, amountCents: 11000 }]);
  await refused(ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "missing" }, ADMIN), 409, "nothing_open");
  const unscheduled = await createInvoice(sequelize, { vendorId: v, totalCents: 100 });
  await refused(ledger.placeHold({ requestId: rid("h"), invoiceId: unscheduled, reason: "missing" }, ADMIN), 409, "not_scheduled");
  await controlsOk();
});

test("idempotency: a replay returns the stored result and writes nothing; the same id for another payload is refused", async () => {
  const a = await invoice(v, 10000);
  const requestId = rid("idem");
  const input = { requestId, vendorId: v, amountCents: 5000, method: "ach", allocations: [{ invoiceId: a, amountCents: 5000 }] };
  const first = await ledger.recordPayment(input, ADMIN);
  const snap = await ledgerSnapshot(sequelize);
  const again = await ledger.recordPayment(input, ADMIN);
  assert.equal(again.replayed, true);
  assert.deepEqual({ ...again, replayed: false }, JSON.parse(JSON.stringify(first)));
  assert.equal(await ledgerSnapshot(sequelize), snap);
  await refused(ledger.recordPayment({ ...input, amountCents: 5001 }, ADMIN), 409, "request_id_reused");
  await refused(ledger.recordCredit({ ...input, categoryCode: "rebate" }, ADMIN), 409, "request_id_reused");
  assert.equal(await count(sequelize, "vendorTransactions"), 1);
});

test("failure injection: an error at any step rolls everything back, then a retry with the same id succeeds", async () => {
  const a = await invoice(v, 10000);
  const stages = ["recordPayment.afterTransaction", "recordPayment.afterApplications", "recordPayment.afterRecalc", "recordPayment.beforeCommit"];
  for (const stage of stages) {
    const failing = makeLedger(sequelize, {
      faults: {
        [stage]: async () => {
          throw new Error(`injected at ${stage}`);
        },
      },
    });
    const snap = await ledgerSnapshot(sequelize);
    const requestId = rid("fi");
    const input = { requestId, vendorId: v, amountCents: 1000, allocations: [{ invoiceId: a, amountCents: 1000 }] };
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(failing.recordPayment(input, ADMIN), new RegExp(`injected at ${stage}`));
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await ledgerSnapshot(sequelize), snap, stage);
    // eslint-disable-next-line no-await-in-loop
    const ok = await ledger.recordPayment(input, ADMIN);
    assert.equal(ok.replayed, false);
  }
  const rv = makeLedger(sequelize, { faults: { "reversePayment.afterApplications": async () => { throw new Error("injected in reversal"); } } });
  const p = (await rowsOf(sequelize, "SELECT id FROM vendorTransactions ORDER BY id LIMIT 1"))[0];
  const snap = await ledgerSnapshot(sequelize);
  await assert.rejects(rv.reversePayment({ requestId: rid("rv"), transactionId: p.id, reason: "test reversal" }, ADMIN), /injected in reversal/);
  assert.equal(await ledgerSnapshot(sequelize), snap);
  const cap = makeLedger(sequelize, { faults: { "captureTerms.afterTerms": async () => { throw new Error("injected in capture"); } } });
  const b = await createInvoice(sequelize, { vendorId: v, totalCents: 500 });
  await assert.rejects(cap.captureTerms({ requestId: rid("cap"), invoiceId: b }, ADMIN), /injected in capture/);
  assert.equal(await count(sequelize, "invoiceTerms", "invoiceId = :b", { b }), 0);
  await controlsOk();
});

test("the first new payment record is noted for the write-authority registry (no return to legacy writes)", async () => {
  const authority = createAuthorityRegistry({ sequelize });
  const withAuthority = makeLedger(sequelize, { authority });
  const before = await one(sequelize, "SELECT firstNewRecordAt FROM purchasingAuthority WHERE writeType = 'payments.record'");
  assert.equal(before.firstNewRecordAt, null);
  await withAuthority.recordPayment({ requestId: rid("p"), vendorId: v, amountCents: 100 }, ADMIN);
  const after = await one(sequelize, "SELECT firstNewRecordAt FROM purchasingAuthority WHERE writeType = 'payments.record'");
  assert.ok(after.firstNewRecordAt);
  await withAuthority.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 100, categoryCode: "other" }, ADMIN);
  assert.ok((await one(sequelize, "SELECT firstNewRecordAt FROM purchasingAuthority WHERE writeType = 'credits.refunds_holds'")).firstNewRecordAt);
});

test("every command writes its audit event in the same transaction", async () => {
  const a = await invoice(v, 10000);
  const p = await pay(v, 3000, [{ invoiceId: a, amountCents: 1000 }]);
  await ledger.allocate({ requestId: rid("al"), transactionId: p.transaction.id, allocations: [{ invoiceId: a, amountCents: 1000 }] }, ADMIN);
  const h = await ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "missing" }, ADMIN);
  await ledger.releaseHold({ requestId: rid("r"), holdId: h.hold.id, reason: "found" }, ADMIN);
  await ledger.unallocate({ requestId: rid("u"), applicationId: p.applications[0].id, reason: "moved" }, ADMIN);
  await ledger.recordRefund({ requestId: rid("rf"), refundOfId: p.transaction.id, amountCents: 500 }, ADMIN);
  const c = await ledger.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 100, categoryCode: "other" }, ADMIN);
  await ledger.reverseCredit({ requestId: rid("rc"), transactionId: c.transaction.id, reason: "withdrawn" }, ADMIN);
  const actions = (await rowsOf(sequelize, "SELECT action, requestId FROM purchasingEvents ORDER BY id")).map((e) => e.action);
  assert.deepEqual(actions, [
    "schedule.changed",
    "payment.recorded",
    "transaction.allocated",
    "hold.placed",
    "hold.released",
    "application.reversed",
    "refund.recorded",
    "credit.recorded",
    "credit_memo.reversed",
  ]);
  assert.equal(await count(sequelize, "purchasingEvents", "requestId IS NULL"), 0);
});

test("business dates are written and read back unchanged (DST edges); system times come from the database clock", async () => {
  const { todayNY, addDays, nyDateOfStored } = require("../../../modules/purchasing/ledger/dates");
  // New York's date, not the machine's: 03:30 UTC on Dec 5 is still Dec 4 in New York.
  assert.equal(todayNY(new Date("2026-12-05T03:30:00Z")), "2026-12-04");
  // A time the app stored at its fixed -04:00 offset: 00:07 on Dec 5 there is 11:07 PM on Dec 4 in New York (winter,
  // -05:00); in summer the offsets agree. Found by the Release 2 tests on Dec 4 at 11:07 PM.
  assert.equal(nyDateOfStored("2026-12-05T00:07:43", "-04:00"), "2026-12-04");
  assert.equal(nyDateOfStored("2026-12-05T01:00:00", "-04:00"), "2026-12-05");
  assert.equal(nyDateOfStored("2026-07-05T00:30:00", "-04:00"), "2026-07-05");
  assert.equal(nyDateOfStored("2026-12-05 04:07:43", "+00:00"), "2026-12-04");
  assert.equal(nyDateOfStored("not a date", "-04:00"), null);
  assert.equal(todayNY(new Date("2026-03-08T07:30:00Z")), "2026-03-08");
  assert.equal(addDays("2026-03-07", 1), "2026-03-08");
  assert.equal(addDays("2026-10-31", 1), "2026-11-01");
  const a = await invoice(v, 10000, "2026-03-08");
  for (const date of ["2026-03-08", "2026-11-01", "2026-12-31"]) {
    ledger.clock.today = date;
    // eslint-disable-next-line no-await-in-loop
    const p = await pay(v, 100, [{ invoiceId: a, amountCents: 100 }], { date });
    // eslint-disable-next-line no-await-in-loop
    const raw = await one(
      sequelize,
      `SELECT DATE_FORMAT(t.transactionDate, '%Y-%m-%d') AS t, DATE_FORMAT(a.appliedOn, '%Y-%m-%d') AS a, t.transactionDate AS driver,
              ABS(TIMESTAMPDIFF(SECOND, t.postedAt, CURRENT_TIMESTAMP(3))) AS drift
         FROM vendorTransactions t JOIN vendorApplications a ON a.transactionId = t.id WHERE t.id = :id`,
      { id: p.transaction.id }
    );
    assert.deepEqual([raw.t, raw.a, raw.driver, p.transaction.date, p.applications[0].appliedOn], [date, date, date, date, date]);
    assert.ok(Number(raw.drift) < 60, "postedAt is the database's own clock");
  }
  const h = await ledger.placeHold({ requestId: rid("h"), invoiceId: a, reason: "other", date: "2026-03-08" }, ADMIN);
  assert.equal(h.hold.placedOn, "2026-03-08");
  assert.equal((await ledger.query.invoiceSummary(a, { asOf: "2026-03-08" })).obligations[0].dueDate, "2026-04-07");
});

test("new payments and credits need a usable vendor (Package V): inactive and merged are refused, prospective is fine", async () => {
  const p = await pay(v, 5000);
  await sequelize.query("UPDATE invoiceTrackerVendors SET status = 'inactive' WHERE id = :v", { replacements: { v } });
  await refused(pay(v, 100), 409, "vendor_inactive");
  await refused(ledger.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 100, categoryCode: "other" }, ADMIN), 409, "vendor_inactive");
  // Money already recorded can still come back or be corrected.
  await ledger.recordRefund({ requestId: rid("rf"), refundOfId: p.transaction.id, amountCents: 1000 }, ADMIN);
  await sequelize.query("UPDATE invoiceTrackerVendors SET status = 'prospective' WHERE id = :v", { replacements: { v } });
  assert.equal((await pay(v, 100)).replayed, false);
  await refused(pay(999999, 100), 404, "vendor_not_found");
});
