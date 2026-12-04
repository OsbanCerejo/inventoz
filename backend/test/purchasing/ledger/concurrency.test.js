"use strict";

// Concurrency with real parallel database connections (the Sequelize pool): every money command queues on
// the vendor row lock, so the second command sees the first one's rows and is refused if it would
// over-settle. A pause inside the command (test hook) makes sure both are in flight at the same time.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, createInvoice, rowsOf, count } = require("./support/fixtures");

let sequelize;
let ledger;
let slow;
let v;
let w;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = () => sleep(150);

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize);
  slow = makeLedger(sequelize, {
    faults: {
      "recordPayment.afterTransaction": pause,
      "recordCredit.afterTransaction": pause,
      "allocate.afterApplications": pause,
      "reversePayment.afterApplications": pause,
    },
  });
  v = await createVendor(sequelize);
  w = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  await addTermsAgreement(sequelize, w, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
});
after(() => sequelize.close());

const invoice = async (vendorId, totalCents) => {
  const id = await createInvoice(sequelize, { vendorId, totalCents });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id }, ADMIN);
  const [line] = await rowsOf(sequelize, "SELECT id FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id });
  return { id, lineId: line.id };
};
const settle = (promises) => Promise.allSettled(promises);
const controlsOk = async () => {
  const c = await ledger.query.controls();
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
};

test("two payments to one obligation at the same time: one succeeds, the other is refused (now $0 open)", async () => {
  for (let round = 0; round < 3; round += 1) {
    // eslint-disable-next-line no-await-in-loop
    const inv = await invoice(v, 10000);
    // eslint-disable-next-line no-await-in-loop
    const results = await settle([
      slow.recordPayment({ requestId: rid("a"), vendorId: v, amountCents: 10000, allocations: [{ obligationId: inv.lineId, amountCents: 10000 }] }, ADMIN),
      slow.recordPayment({ requestId: rid("b"), vendorId: v, amountCents: 10000, allocations: [{ invoiceId: inv.id, amountCents: 10000 }] }, ADMIN),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected").reason;
    assert.equal(rejected.code, "exceeds_open");
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await ledger.query.invoiceSummary(inv.id)).openCents, 0);
  }
  assert.equal(await count(sequelize, "vendorTransactions"), 3);
  await controlsOk();
});

test("a payment and a credit to one obligation at the same time: the credit can't be used beyond what is open", async () => {
  const inv = await invoice(v, 10000);
  const results = await settle([
    slow.recordPayment({ requestId: rid("p"), vendorId: v, amountCents: 7000, allocations: [{ obligationId: inv.lineId, amountCents: 7000 }] }, ADMIN),
    slow.recordCredit({ requestId: rid("c"), vendorId: v, amountCents: 5000, categoryCode: "rebate", allocations: [{ obligationId: inv.lineId, amountCents: 5000 }] }, ADMIN),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(results.find((r) => r.status === "rejected").reason.code, "exceeds_open");
  const s = await ledger.query.invoiceSummary(inv.id);
  assert.ok(s.appliedCents === 7000 || s.appliedCents === 5000);
  await controlsOk();
});

test("an allocation during a reversal: never an active application on a reversed payment", async () => {
  for (let round = 0; round < 3; round += 1) {
    // eslint-disable-next-line no-await-in-loop
    const inv = await invoice(v, 10000);
    // eslint-disable-next-line no-await-in-loop
    const p = await ledger.recordPayment({ requestId: rid("p"), vendorId: v, amountCents: 6000, allocations: [{ invoiceId: inv.id, amountCents: 1000 }] }, ADMIN);
    const first = round % 2 === 0;
    const alloc = () => slow.allocate({ requestId: rid("al"), transactionId: p.transaction.id, allocations: [{ invoiceId: inv.id, amountCents: 5000 }] }, ADMIN);
    const reverse = () => slow.reversePayment({ requestId: rid("rv"), transactionId: p.transaction.id, mode: "failed", reason: "bank return during allocation" }, ADMIN);
    // eslint-disable-next-line no-await-in-loop
    const results = await settle(first ? [alloc(), reverse()] : [reverse(), alloc()]);
    const rev = results[first ? 1 : 0];
    assert.equal(rev.status, "fulfilled");
    const al = results[first ? 0 : 1];
    if (al.status === "rejected") assert.equal(al.reason.code, "not_posted");
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await count(sequelize, "vendorApplications", "transactionId = :id AND status = 'active'", { id: p.transaction.id }), 0);
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await ledger.query.invoiceSummary(inv.id)).openCents, 10000);
  }
  await controlsOk();
});

test("double submit: the same request id twice at once records one payment; the twin replays", async () => {
  const inv = await invoice(v, 10000);
  const input = { requestId: rid("dbl"), vendorId: v, amountCents: 4000, allocations: [{ invoiceId: inv.id, amountCents: 4000 }] };
  const [a, b] = await Promise.all([slow.recordPayment(input, ADMIN), slow.recordPayment(input, ADMIN)]);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.equal(a.transaction.id, b.transaction.id);
  assert.equal(await count(sequelize, "vendorTransactions"), 1);
  assert.equal(await count(sequelize, "vendorApplications"), 1);
  await controlsOk();
});

test("a command waits for another connection holding the vendor lock, then succeeds", async () => {
  const inv = await invoice(v, 10000);
  const t = await sequelize.transaction();
  await sequelize.query("SELECT id FROM invoiceTrackerVendors WHERE id = :v FOR UPDATE", { replacements: { v }, transaction: t });
  const started = Date.now();
  let settled = false;
  const run = ledger.recordPayment({ requestId: rid("w"), vendorId: v, amountCents: 1000, allocations: [{ invoiceId: inv.id, amountCents: 1000 }] }, ADMIN).finally(() => {
    settled = true;
  });
  // A payment to another vendor is not blocked.
  await ledger.recordPayment({ requestId: rid("o"), vendorId: w, amountCents: 500 }, ADMIN);
  await sleep(400);
  assert.equal(settled, false);
  await t.commit();
  const r = await run;
  assert.equal(r.applications.length, 1);
  assert.ok(Date.now() - started >= 400);
  await controlsOk();
});

test("a burst of parallel commands on two vendors keeps every control true", async () => {
  const invs = [];
  for (let i = 0; i < 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    invs.push(await invoice(i % 2 ? w : v, 20000));
  }
  const jobs = [];
  for (let i = 0; i < 24; i += 1) {
    const inv = invs[i % invs.length];
    const vendorId = i % 2 ? w : v;
    if (i % 3 === 0) {
      jobs.push(ledger.recordCredit({ requestId: rid("bc"), vendorId, amountCents: 1500, categoryCode: "other", allocations: [{ invoiceId: inv.id, amountCents: 1500 }] }, ADMIN));
    } else {
      jobs.push(ledger.recordPayment({ requestId: rid("bp"), vendorId, amountCents: 2500, allocations: [{ invoiceId: inv.id, amountCents: 2500 }] }, ADMIN));
    }
  }
  const results = await settle(jobs);
  results.filter((r) => r.status === "rejected").forEach((r) => assert.ok(r.reason.status === 409, r.reason.message));
  for (const inv of invs) {
    // eslint-disable-next-line no-await-in-loop
    const s = await ledger.query.invoiceSummary(inv.id);
    assert.ok(s.openCents >= 0);
  }
  await controlsOk();
});
