"use strict";

// Terms snapshot and payment schedule: capture once, basis dates, every terms type, reschedule, invoice
// total changes made by the Invoice Tracker (needsResync, syncInvoiceTotal), vendor changes made by the
// Invoice Tracker after obligations exist (the composite foreign keys).

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const terms = require("../../../modules/purchasing/ledger/terms");
const { mountInvoiceTracker, setupWorld } = require("../../invoiceTracker/helpers");
const {
  rid,
  ADMIN,
  makeLedger,
  createVendor,
  addTermsAgreement,
  createInvoice,
  replaceItems,
  rowsOf,
  one,
  count,
  ledgerSnapshot,
} = require("./support/fixtures");

let db;
let sequelize;
let ledger;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-04" });
});
after(() => sequelize.close());

const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };
const capture = (invoiceId, extra = {}) => ledger.captureTerms({ requestId: rid("cap"), invoiceId, ...extra }, ADMIN);
const lines = (invoiceId) =>
  rowsOf(
    sequelize,
    `SELECT id, scheduleVersion AS v, seq, kind, status, amount, appliedAmount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate, dueDateSource
       FROM invoiceObligations WHERE invoiceId = :invoiceId ORDER BY scheduleVersion, seq`,
    { invoiceId }
  );
const active = async (invoiceId) => (await lines(invoiceId)).filter((l) => l.status === "active");
const pay = (vendorId, amountCents, allocations, extra = {}) =>
  ledger.recordPayment({ requestId: rid("pay"), vendorId, amountCents, date: ledger.clock.today, method: "ach", allocations, ...extra }, ADMIN);

test("the snapshot uses the vendor's terms in effect on the order date; later agreements never change it", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, NET30, { effectiveFrom: "2026-01-01", effectiveTo: "2026-11-30", status: "superseded" });
  const b = await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 45, basis: "invoice_date" }, { effectiveFrom: "2026-12-01" });
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 90, basis: "invoice_date" }, { effectiveFrom: "2026-06-01", status: "cancelled" });
  const old = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-15", totalCents: 100000 });
  const recent = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-02", totalCents: 50000 });
  const r1 = await capture(old);
  const r2 = await capture(recent);
  assert.equal(r1.source, "vendor_default");
  assert.equal(r1.termsLabel, "Net 30 from invoice date");
  assert.equal((await active(old))[0].dueDate, "2026-12-15");
  assert.equal(r2.agreementId, b);
  assert.equal((await active(recent))[0].dueDate, "2027-01-16");

  const snapshot = await rowsOf(sequelize, "SELECT * FROM invoiceTerms ORDER BY invoiceId");
  const obligations = await rowsOf(sequelize, "SELECT * FROM invoiceObligations ORDER BY id");
  await sequelize.query("UPDATE vendorAgreements SET status = 'superseded', effectiveTo = '2026-12-02' WHERE id = :b", { replacements: { b } });
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "prepaid" }, { effectiveFrom: "2026-12-03" });
  assert.deepEqual(await rowsOf(sequelize, "SELECT * FROM invoiceTerms ORDER BY invoiceId"), snapshot);
  assert.deepEqual(await rowsOf(sequelize, "SELECT * FROM invoiceObligations ORDER BY id"), obligations);
  // A new invoice on the new date gets the new terms; the old agreement row itself is untouched by the ledger.
  const next = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-04", totalCents: 1000 });
  assert.equal((await capture(next)).terms.type, "prepaid");
  assert.equal((await one(sequelize, "SELECT status FROM vendorAgreements WHERE id = :b", { b })).status, "superseded");
});

test("the amount is the invoice total exactly as the Invoice Tracker computes it (items, shipping, miscellaneous)", async () => {
  const app = await mountInvoiceTracker();
  try {
    const world = await setupWorld(db);
    const res = await app.request("POST", "/invoice-tracker", {
      token: world.admin.token,
      body: {
        vendorName: "Exact Total Supply",
        invoiceNumber: "ET-1",
        orderDate: "2026-11-02",
        items: [
          { sku: "TST-ROSE-100", quantity: 7, unitPrice: 12.35 },
          { sku: "TST-CEDAR-50", quantity: 3, unitPrice: 0.1 },
        ],
        shippingAmount: 4.99,
        miscellaneousAmount: 1.01,
      },
    });
    assert.equal(res.status, 201);
    const r = await capture(res.body.id);
    assert.equal(r.totalCents, Math.round(res.body.totalAmount * 100));
    assert.equal(r.totalCents, 7 * 1235 + 3 * 10 + 499 + 101);
    assert.equal(r.source, "none");
    assert.deepEqual((await active(res.body.id)).map((l) => [l.amount, l.dueDate]), [["92.75", null]]);
  } finally {
    await app.close();
  }
});

test("every terms type produces its lines (pure schedule generation)", () => {
  const inv = { orderDate: "2026-11-01", receivedDate: "2026-11-10" };
  const gen = (t, total) => terms.generateRows(inv, terms.validateTerms(t), total).map((r) => [r.kind, r.amountCents, r.dueDate]);
  assert.deepEqual(gen({ type: "net", netDays: 30 }, 1000), [["single", 1000, "2026-12-01"]]);
  assert.deepEqual(gen({ type: "net", netDays: 15, basis: "received_date" }, 1000), [["single", 1000, "2026-11-25"]]);
  assert.deepEqual(gen({ type: "net", netDays: 15, basis: "ship_date" }, 1000), [["single", 1000, null]]);
  assert.deepEqual(gen({ type: "prepaid", basis: "received_date" }, 1000), [["single", 1000, "2026-11-01"]]);
  assert.deepEqual(gen({ type: "due_on_receipt", basis: "received_date" }, 1000), [["single", 1000, "2026-11-10"]]);
  assert.deepEqual(gen({ type: "fixed_date", fixedDate: "2027-01-15" }, 1000), [["single", 1000, "2027-01-15"]]);
  assert.deepEqual(gen({ type: "installments", installments: { count: 3, intervalDays: 30, firstDueDays: 10 } }, 10000), [
    ["installment", 3334, "2026-11-11"],
    ["installment", 3333, "2026-12-11"],
    ["installment", 3333, "2027-01-10"],
  ]);
  assert.deepEqual(gen({ type: "installments", installments: { count: 2, intervalDays: 30 } }, 1001), [
    ["installment", 501, "2026-12-01"],
    ["installment", 500, "2026-12-31"],
  ]);
  assert.deepEqual(gen({ type: "deposit_balance", depositPercent: 30, netDays: 15, basis: "received_date" }, 100001), [
    ["deposit", 30000, "2026-11-01"],
    ["balance", 70001, "2026-11-25"],
  ]);
  assert.deepEqual(gen({ type: "deposit_balance", depositPercent: 100 }, 5000), [["deposit", 5000, "2026-11-01"]]);
  assert.deepEqual(gen({ type: "installments", installments: { count: 4, intervalDays: 7 } }, 2), [
    ["installment", 1, "2026-11-08"],
    ["installment", 1, "2026-11-15"],
  ]);
  assert.deepEqual(gen({ type: "net", netDays: 30 }, 0), []);
  for (const bad of [
    { type: "net" },
    { type: "net", netDays: -1 },
    { type: "weekly" },
    { type: "net", netDays: 30, basis: "payday" },
    { type: "fixed_date", fixedDate: "2026-02-30" },
    { type: "installments", installments: { count: 0, intervalDays: 30 } },
    { type: "deposit_balance", depositPercent: 0 },
    { type: "deposit_balance", depositPercent: 33.333 },
    { schemaVersion: 2, type: "net", netDays: 30 },
  ]) {
    assert.throws(() => terms.validateTerms(bad), { code: "bad_terms" }, JSON.stringify(bad));
  }
});

test("captured schedules in the database: installments, deposit and balance, overrides", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 3, intervalDays: 30, firstDueDays: 30 } });
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-10-01", totalCents: 100000 });
  await capture(inv);
  assert.deepEqual((await active(inv)).map((l) => [l.kind, l.amount, l.dueDate]), [
    ["installment", "333.34", "2026-10-31"],
    ["installment", "333.33", "2026-11-30"],
    ["installment", "333.33", "2026-12-30"],
  ]);
  const dep = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-10-01", totalCents: 50000 });
  const r = await capture(dep, { override: { schemaVersion: 1, type: "deposit_balance", depositPercent: 25, netDays: 10, basis: "invoice_date" } });
  assert.equal(r.source, "invoice_override");
  assert.deepEqual((await active(dep)).map((l) => [l.kind, l.amount, l.dueDate]), [
    ["deposit", "125.00", "2026-10-01"],
    ["balance", "375.00", "2026-10-11"],
  ]);
  const t = await one(sequelize, "SELECT source, agreementId, termsJson, DATE_FORMAT(basisDate, '%Y-%m-%d') AS basisDate FROM invoiceTerms WHERE invoiceId = :dep", { dep });
  assert.equal(t.source, "invoice_override");
  assert.equal(t.agreementId, null);
  assert.equal(t.basisDate, "2026-10-01");
});

test("received-date basis: no due date is invented; recording the received date dates the waiting lines", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 20000 });
  await capture(inv);
  const s = await ledger.query.invoiceSummary(inv);
  assert.equal(s.nextDue.dueDate, null);
  assert.equal(s.nextDue.dueNote, "Waiting for received date");
  assert.equal((await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN)).reason, "waiting");
  // An installment hold on the waiting line follows it to the dated line.
  const hold = await ledger.placeHold({ requestId: rid("h"), invoiceId: inv, obligationId: (await active(inv))[0].id, amountCents: 5000, reason: "price" }, ADMIN);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = '2026-11-20', shipmentStatus = 'received' WHERE id = :inv", { replacements: { inv } });
  const r = await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN);
  assert.equal(r.changed, true);
  const all = await lines(inv);
  assert.deepEqual(all.map((l) => [l.v, l.status, l.amount, l.dueDate]), [
    [1, "superseded", "200.00", null],
    [2, "active", "200.00", "2026-12-05"],
  ]);
  assert.equal((await one(sequelize, "SELECT obligationId FROM paymentHolds WHERE id = :id", { id: hold.hold.id })).obligationId, all[1].id);
  assert.equal((await ledger.query.invoiceSummary(inv, { asOf: "2026-12-04" })).heldCents, 5000);
  assert.equal((await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN)).reason, "nothing_waiting");

  // Ship date: no data in the Invoice Tracker, so it always waits.
  const ship = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 1000 });
  await capture(ship, { override: { schemaVersion: 1, type: "net", netDays: 10, basis: "ship_date" } });
  assert.equal((await ledger.query.invoiceSummary(ship)).nextDue.dueNote, "Waiting for ship date");
  assert.equal((await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: ship }, ADMIN)).reason, "waiting");

  // A waiting line that already has a payment is not re-dated (change the schedule instead).
  const paid = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 30000 });
  await capture(paid);
  await pay(v, 1000, [{ invoiceId: paid, amountCents: 1000 }]);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = '2026-11-21' WHERE id = :paid", { replacements: { paid } });
  await assert.rejects(ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: paid }, ADMIN), { status: 409, code: "rows_have_payments" });
});

test("a received date changed later moves the due dates from the terms by as many days; paid parts, a deposit and hand-made dates stay (Dec 11)", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  const setReceived = (id, d) => sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = :d WHERE id = :id", { replacements: { d, id } });
  const sync = (invoiceId) => ledger.syncBasisDate({ requestId: rid("bd"), invoiceId }, ADMIN);
  const shown = async (id) => (await active(id)).map((l) => [l.kind, l.amount, l.dueDate, l.dueDateSource]);
  const lastReason = async (id) =>
    (await one(sequelize, "SELECT reason FROM purchasingEvents WHERE invoiceId = :id AND action = 'schedule.changed' ORDER BY id DESC LIMIT 1", { id })).reason;
  const basisOf = async (id) => (await one(sequelize, "SELECT DATE_FORMAT(basisDate, '%Y-%m-%d') AS d FROM invoiceTerms WHERE invoiceId = :id", { id })).d;

  // The owner's example: Net 15 from the received date. Received Dec 5 → due Dec 20; corrected to Dec 8 → due Dec 23.
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-01", receivedDate: "2026-12-05", totalCents: 30000 });
  await capture(inv);
  assert.deepEqual(await shown(inv), [["single", "300.00", "2026-12-20", "terms"]]);
  await setReceived(inv, "2026-12-08");
  const r = await sync(inv);
  assert.equal(r.changed, true);
  assert.equal(r.shiftDays, 3);
  assert.deepEqual(await shown(inv), [["single", "300.00", "2026-12-23", "terms"]]);
  assert.equal(await lastReason(inv), "The received date changed from 2026-12-05 to 2026-12-08, so due dates from the terms move 3 days later");
  assert.equal(await basisOf(inv), "2026-12-08");
  assert.equal((await sync(inv)).reason, "nothing_waiting", "the same received date again changes nothing");

  // Partly paid: the paid part stays on its date; the rest moves (2 days earlier).
  await pay(v, 10000, [{ invoiceId: inv, amountCents: 10000 }]);
  await setReceived(inv, "2026-12-06");
  assert.equal((await sync(inv)).shiftDays, -2);
  assert.deepEqual(await shown(inv), [
    ["single", "100.00", "2026-12-23", "terms"],
    ["single", "200.00", "2026-12-21", "terms"],
  ]);
  assert.equal(await lastReason(inv), "The received date changed from 2026-12-08 to 2026-12-06, so due dates from the terms move 2 days earlier");

  // A schedule changed by hand keeps its dates; the received date is still remembered.
  ledger.clock.today = "2026-12-11";
  await ledger.reschedule({ requestId: rid("rs"), invoiceId: inv, reason: "vendor agreed", date: "2026-12-11", rows: [{ amountCents: 20000, dueDate: "2027-01-15" }] }, ADMIN);
  const handMade = await shown(inv);
  await setReceived(inv, "2026-12-09");
  assert.equal((await sync(inv)).reason, "nothing_waiting");
  assert.deepEqual(await shown(inv), handMade);
  assert.equal(await basisOf(inv), "2026-12-09");

  // A received date taken away leaves the dates as they are.
  await setReceived(inv, null);
  assert.equal((await sync(inv)).reason, "waiting");
  assert.deepEqual(await shown(inv), handMade);

  // Deposit and balance: the deposit is due on the order date and stays; the balance moves, and a hold on it follows.
  const dep = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-01", receivedDate: "2026-12-05", totalCents: 40000 });
  await capture(dep, { override: { schemaVersion: 1, type: "deposit_balance", depositPercent: 25, netDays: 10, basis: "received_date" } });
  assert.deepEqual(await shown(dep), [
    ["deposit", "100.00", "2026-12-01", "terms"],
    ["balance", "300.00", "2026-12-15", "terms"],
  ]);
  const balance = (await active(dep))[1];
  const hold = await ledger.placeHold({ requestId: rid("h"), invoiceId: dep, obligationId: balance.id, amountCents: 5000, reason: "price" }, ADMIN);
  await setReceived(dep, "2026-12-07");
  await sync(dep);
  assert.deepEqual(await shown(dep), [
    ["deposit", "100.00", "2026-12-01", "terms"],
    ["balance", "300.00", "2026-12-17", "terms"],
  ]);
  assert.equal((await one(sequelize, "SELECT obligationId FROM paymentHolds WHERE id = :id", { id: hold.hold.id })).obligationId, (await active(dep))[1].id);
  assert.ok((await ledger.query.controls()).ok);
});

test("an order date changed later: every terms type counted from it moves; dates that don't depend on it stay (Dec 11)", async () => {
  const v = await createVendor(sequelize);
  const plain = await createVendor(sequelize); // no terms on file: a typed due date is used
  const setOrder = (id, d) => sequelize.query("UPDATE invoiceTrackerInvoices SET orderDate = :d WHERE id = :id", { replacements: { d, id } });
  const sync = (invoiceId) => ledger.syncBasisDate({ requestId: rid("bd"), invoiceId }, ADMIN);
  // By due date, as the invoice page shows them (a line not moved stays in its older schedule version).
  const shown = async (id) =>
    (await active(id)).map((l) => [l.kind, l.amount, l.dueDate]).sort((a, b) => (a[2] || "9999").localeCompare(b[2] || "9999"));
  const lastReason = async (id) =>
    (await one(sequelize, "SELECT reason FROM purchasingEvents WHERE invoiceId = :id AND action = 'schedule.changed' ORDER BY id DESC LIMIT 1", { id })).reason;
  const make = async (override, extra = {}) => {
    const id = await createInvoice(sequelize, { vendorId: extra.vendorId || v, orderDate: "2026-12-01", totalCents: extra.totalCents || 40000, ...extra.invoice });
    await capture(id, override ? { override } : {});
    return id;
  };
  const term = (t) => ({ schemaVersion: 1, ...t });

  // Net 30 from the invoice date, and from the order date (the same date in the Invoice Tracker): ordered Dec 1 → Dec 3
  // moves Dec 31 to Jan 2.
  for (const basis of ["invoice_date", "order_date"]) {
    // eslint-disable-next-line no-await-in-loop
    const id = await make(term({ type: "net", netDays: 30, basis }));
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await shown(id), [["single", "400.00", "2026-12-31"]]);
    // eslint-disable-next-line no-await-in-loop
    await setOrder(id, "2026-12-03");
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await sync(id)).shiftDays, 2);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await shown(id), [["single", "400.00", "2027-01-02"]], basis);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await lastReason(id), "The order date changed from 2026-12-01 to 2026-12-03, so due dates from the terms move 2 days later");
  }

  // Installments: every installment moves.
  const inst = await make(term({ type: "installments", basis: "invoice_date", installments: { count: 3, intervalDays: 30, firstDueDays: 30 } }), { totalCents: 90000 });
  await setOrder(inst, "2026-12-03");
  await sync(inst);
  assert.deepEqual(await shown(inst), [
    ["installment", "300.00", "2027-01-02"],
    ["installment", "300.00", "2027-02-01"],
    ["installment", "300.00", "2027-03-03"],
  ]);

  // Prepaid: due on the order date, so it follows it.
  const pre = await make(term({ type: "prepaid" }));
  assert.deepEqual(await shown(pre), [["single", "400.00", "2026-12-01"]]);
  await setOrder(pre, "2026-12-03");
  await sync(pre);
  assert.deepEqual(await shown(pre), [["single", "400.00", "2026-12-03"]]);
  assert.equal(await lastReason(pre), "The order date is now 2026-12-03, so what is due on it moves to it");

  // Deposit and balance counted from the order date: both move.
  const depOrder = await make(term({ type: "deposit_balance", depositPercent: 25, netDays: 10, basis: "invoice_date" }));
  await setOrder(depOrder, "2026-12-03");
  await sync(depOrder);
  assert.deepEqual(await shown(depOrder), [
    ["deposit", "100.00", "2026-12-03"],
    ["balance", "300.00", "2026-12-13"],
  ]);

  // Deposit and balance counted from the received date: the deposit follows the order date, the balance stays with the
  // received date.
  const depRecv = await make(term({ type: "deposit_balance", depositPercent: 25, netDays: 10, basis: "received_date" }), { invoice: { receivedDate: "2026-12-05" } });
  await setOrder(depRecv, "2026-12-03");
  await sync(depRecv);
  assert.deepEqual(await shown(depRecv), [
    ["deposit", "100.00", "2026-12-03"],
    ["balance", "300.00", "2026-12-15"],
  ]);

  // Net 15 from the received date: the order date changing doesn't move it.
  const recv = await make(term({ type: "net", netDays: 15, basis: "received_date" }), { invoice: { receivedDate: "2026-12-05" } });
  await setOrder(recv, "2026-12-03");
  assert.equal((await sync(recv)).reason, "nothing_waiting");
  assert.deepEqual(await shown(recv), [["single", "400.00", "2026-12-20"]]);

  // A fixed date, a typed due date and a ship date (never known) don't depend on the order date.
  const fixed = await make(term({ type: "fixed_date", fixedDate: "2027-01-15" }));
  const typed = await make(null, { vendorId: plain, invoice: { paymentDueBy: "2027-01-20", paymentStatus: "credit" } });
  const ship = await make(term({ type: "net", netDays: 10, basis: "ship_date" }));
  const before = [await shown(fixed), await shown(typed), await shown(ship)];
  assert.deepEqual(before, [[["single", "400.00", "2027-01-15"]], [["single", "400.00", "2027-01-20"]], [["single", "400.00", null]]]);
  for (const id of [fixed, typed, ship]) {
    // eslint-disable-next-line no-await-in-loop
    await setOrder(id, "2026-12-03");
  }
  assert.equal((await sync(fixed)).reason, "no_basis");
  assert.equal((await sync(typed)).reason, "no_basis");
  assert.equal((await sync(ship)).reason, "waiting");
  assert.deepEqual([await shown(fixed), await shown(typed), await shown(ship)], before);
  assert.ok((await ledger.query.controls()).ok);
});

test("an invoice whose order date changed before Dec 11, with a line added since from the new date: each line goes to the date its terms give now, never twice", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, NET30);
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-01", items: [{ sku: "A", unitPriceCents: 1000, quantity: 4 }] });
  await capture(inv);
  await pay(v, 4000, [{ invoiceId: inv, amountCents: 4000 }]);
  // The order date changed without the schedule following (as before this fix), then the total grew: with the first line
  // paid, the added line is dated from the new order date.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET orderDate = '2026-12-03' WHERE id = :inv", { replacements: { inv } });
  await replaceItems(sequelize, inv, [{ sku: "A", unitPriceCents: 1000, quantity: 6 }]);
  await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN);
  const byDate = async () => (await active(inv)).map((l) => [l.amount, l.dueDate]).sort((a, b) => a[1].localeCompare(b[1]));
  const before = [
    ["40.00", "2026-12-31"],
    ["20.00", "2027-01-02"],
  ];
  assert.deepEqual(await byDate(), before);
  // The paid line keeps its date; the added one is already on the date the terms give: nothing moves (not to Jan 4).
  assert.equal((await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN)).reason, "nothing_waiting");
  assert.deepEqual(await byDate(), before);
  assert.equal((await one(sequelize, "SELECT DATE_FORMAT(basisDate, '%Y-%m-%d') AS d FROM invoiceTerms WHERE invoiceId = :inv", { inv })).d, "2026-12-03");
  assert.ok((await ledger.query.controls()).ok);
});

test("Use the vendor's terms: an invoice on its typed due date goes onto the vendor's terms and then follows its dates (Dec 11)", async () => {
  ledger.clock.today = "2026-12-11";
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  // The owner's invoice 72900: ordered and received Dec 11, Dec 28 typed on it and chosen over the terms' Dec 26.
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-11", receivedDate: "2026-12-11", paymentDueBy: "2026-12-28", paymentStatus: "credit", totalCents: 1687200 });
  await capture(inv, { dueDateChoice: "typed" });
  assert.deepEqual((await active(inv)).map((l) => [l.amount, l.dueDate, l.dueDateSource]), [["16872.00", "2026-12-28", "legacy"]]);
  const useTerms = (id, extra = {}) => ledger.captureTerms({ requestId: rid("vt"), invoiceId: id, useVendorTerms: true, ...extra }, ADMIN);

  const preview = await ledger.vendorTermsPreview({ invoiceId: inv });
  assert.equal(preview.problem, null);
  assert.equal(preview.termsLabel, "Net 15 from received date");
  assert.deepEqual(preview.rows.map((r) => [r.kind, r.amountCents, r.dueDate]), [["single", 1687200, "2026-12-26"]]);
  assert.equal(Number((await one(sequelize, "SELECT COUNT(*) AS n FROM invoiceObligations WHERE invoiceId = :inv", { inv })).n), 1, "the preview changes nothing");

  await assert.rejects(useTerms(inv), { status: 400, code: "reason_required" });
  await assert.rejects(useTerms(inv, { override: NET30, reason: "both" }), { status: 400, code: "bad_terms_input" });
  const r = await useTerms(inv, { reason: "Dec 28 was a typing mistake" });
  assert.equal(r.source, "vendor_default");
  assert.deepEqual((await active(inv)).map((l) => [l.amount, l.dueDate, l.dueDateSource]), [["16872.00", "2026-12-26", "terms"]]);
  const ev = await one(sequelize, "SELECT reason, afterJson FROM purchasingEvents WHERE invoiceId = :inv AND action = 'schedule.changed' ORDER BY id DESC LIMIT 1", { inv });
  assert.equal(ev.reason, "Now on the vendor's terms (Net 15 from received date) instead of the due date typed on the invoice: Dec 28 was a typing mistake");
  assert.equal((typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson).previousSource, "legacy_due_date");
  // From now on it follows the received date.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = '2026-12-12' WHERE id = :inv", { replacements: { inv } });
  await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: inv }, ADMIN);
  assert.deepEqual((await active(inv)).map((l) => l.dueDate), ["2026-12-27"]);
  // Once on the vendor's terms there is nothing to switch.
  assert.equal((await ledger.vendorTermsPreview({ invoiceId: inv })).problem.code, "already_vendor_terms");
  await assert.rejects(useTerms(inv, { reason: "again" }), { status: 409, code: "already_vendor_terms" });

  // Refused once anything was paid or credited on the invoice (Change schedule instead), and for a vendor with no terms.
  const paid = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-11", receivedDate: "2026-12-11", paymentDueBy: "2026-12-28", paymentStatus: "credit", totalCents: 50000 });
  await capture(paid, { dueDateChoice: "typed" });
  await pay(v, 1000, [{ invoiceId: paid, amountCents: 1000 }]);
  assert.equal((await ledger.vendorTermsPreview({ invoiceId: paid })).problem.code, "has_applications");
  await assert.rejects(useTerms(paid, { reason: "vendor asked" }), { status: 409, code: "has_applications" });
  const bare = await createVendor(sequelize);
  const noTerms = await createInvoice(sequelize, { vendorId: bare, orderDate: "2026-12-11", paymentDueBy: "2026-12-28", paymentStatus: "credit", totalCents: 50000 });
  await capture(noTerms);
  const p = await ledger.vendorTermsPreview({ invoiceId: noTerms });
  assert.equal(p.problem.code, "no_vendor_terms");
  assert.match(p.problem.message, /no payment terms in force on the order date \(2026-12-11\)/);
  await assert.rejects(useTerms(noTerms, { reason: "try" }), { status: 409, code: "no_vendor_terms" });
  assert.ok((await ledger.query.controls()).ok);
});

test("no terms on file: the Invoice Tracker's typed due date is used, else one line with no due date", async () => {
  const v = await createVendor(sequelize);
  const a = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 5000, paymentStatus: "credit", paymentDueBy: "2026-12-20" });
  const b = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 5000 });
  assert.equal((await capture(a)).source, "legacy_due_date");
  assert.deepEqual((await active(a)).map((l) => [l.dueDate, l.dueDateSource]), [["2026-12-20", "legacy"]]);
  assert.equal((await capture(b)).source, "none");
  assert.equal((await ledger.query.invoiceSummary(b)).nextDue.dueNote, "No terms on file");
});

test("terms are captured once; an override replaces the schedule only while no money was ever applied", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, NET30);
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", totalCents: 40000 });
  const requestId = rid("cap");
  const first = await ledger.captureTerms({ requestId, invoiceId: inv }, ADMIN);
  const replay = await ledger.captureTerms({ requestId, invoiceId: inv }, ADMIN);
  assert.equal(replay.replayed, true);
  assert.deepEqual({ ...replay, replayed: false }, JSON.parse(JSON.stringify(first)));
  await assert.rejects(capture(inv), { status: 409, code: "already_captured" });
  await capture(inv, { override: { schemaVersion: 1, type: "net", netDays: 60, basis: "invoice_date" } });
  assert.deepEqual((await lines(inv)).map((l) => [l.v, l.status, l.dueDate]), [
    [1, "superseded", "2026-12-01"],
    [2, "active", "2026-12-31"],
  ]);
  await pay(v, 100, [{ invoiceId: inv, amountCents: 100 }]);
  await assert.rejects(capture(inv, { override: NET30 }), { status: 409, code: "has_applications" });
  await assert.rejects(capture(inv + 999), { status: 404, code: "invoice_not_found" });
  await assert.rejects(capture(inv, { override: { schemaVersion: 1, type: "net" } }), { status: 400, code: "invalid_terms" });
  await assert.rejects(capture(inv, { override: { schemaVersion: 1, type: "prepaid", basis: "invoice_date" } }), { status: 400, code: "invalid_terms" });

  const broken = await createVendor(sequelize);
  await addTermsAgreement(sequelize, broken, { schemaVersion: 1, type: "net" }, { raw: true });
  const x = await createInvoice(sequelize, { vendorId: broken, orderDate: "2026-11-01", totalCents: 100 });
  await assert.rejects(capture(x), { status: 409, code: "bad_vendor_terms" });
  assert.equal(await count(sequelize, "invoiceTerms", "invoiceId = :x", { x }), 0);
});

test("reschedule: paid lines untouched, partly paid split, unpaid superseded, applications never moved", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 3, intervalDays: 30, firstDueDays: 30 } });
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-09-01", totalCents: 90000 });
  await capture(inv);
  const [l1, l2] = await active(inv);
  ledger.clock.today = "2026-10-15";
  const p = await pay(v, 40000, [{ obligationId: l1.id, amountCents: 30000 }, { obligationId: l2.id, amountCents: 10000 }]);
  const appsBefore = await rowsOf(sequelize, "SELECT id, obligationId, amount, status FROM vendorApplications ORDER BY id");

  await assert.rejects(
    ledger.reschedule({ requestId: rid("rs"), invoiceId: inv, reason: "agreed", date: "2026-10-20", rows: [{ amountCents: 40000, dueDate: "2026-12-01" }] }, ADMIN),
    { status: 409, code: "schedule_mismatch" }
  );
  await assert.rejects(
    ledger.reschedule({ requestId: rid("rs"), invoiceId: inv, reason: "agreed", date: "2026-08-01", rows: [{ amountCents: 50000, dueDate: "2026-12-01" }] }, ADMIN),
    { status: 400, code: "bad_date" }
  );
  await assert.rejects(
    ledger.reschedule({ requestId: rid("rs"), invoiceId: inv, reason: "", date: "2026-10-20", rows: [{ amountCents: 50000, dueDate: "2026-12-01" }] }, ADMIN),
    { status: 400, code: "reason_required" }
  );
  const h = await ledger.placeHold({ requestId: rid("h"), invoiceId: inv, obligationId: l2.id, reason: "price" }, ADMIN);
  await assert.rejects(
    ledger.reschedule({ requestId: rid("rs"), invoiceId: inv, reason: "agreed", date: "2026-10-20", rows: [{ amountCents: 50000, dueDate: "2026-12-01" }] }, ADMIN),
    { status: 409, code: "hold_on_line" }
  );
  await ledger.releaseHold({ requestId: rid("r"), holdId: h.hold.id, reason: "moved to the new schedule" }, ADMIN);

  ledger.clock.today = "2026-10-20";
  await ledger.reschedule(
    { requestId: rid("rs"), invoiceId: inv, reason: "Extension agreed", date: "2026-10-20", rows: [{ amountCents: 20000, dueDate: "2026-12-01" }, { amountCents: 30000, dueDate: "2027-01-01" }] },
    ADMIN
  );
  assert.deepEqual((await lines(inv)).map((l) => [l.v, l.seq, l.status, l.amount, l.appliedAmount, l.dueDate]), [
    [1, 1, "active", "300.00", "300.00", "2026-10-01"],
    [1, 2, "active", "100.00", "100.00", "2026-10-31"],
    [1, 3, "superseded", "300.00", "0.00", "2026-11-30"],
    [2, 1, "active", "200.00", "0.00", "2026-12-01"],
    [2, 2, "active", "300.00", "0.00", "2027-01-01"],
  ]);
  assert.deepEqual(await rowsOf(sequelize, "SELECT id, obligationId, amount, status FROM vendorApplications ORDER BY id"), appsBefore);
  assert.equal((await ledger.query.invoiceSummary(inv)).openCents, 50000);
  assert.ok(p.transaction.id);
  const c = await ledger.query.controls({ today: "2026-10-20" });
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
});

test("an Invoice Tracker item change shows in needsResync (not a failed control); syncInvoiceTotal clears it", async () => {
  const v = await createVendor(sequelize);
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 2, intervalDays: 30, firstDueDays: 30 } });
  const inv = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-01", items: [{ sku: "A", unitPriceCents: 1000, quantity: 10 }] });
  await capture(inv);
  await pay(v, 2000, [{ invoiceId: inv, amountCents: 2000 }]);
  await replaceItems(sequelize, inv, [{ sku: "A", unitPriceCents: 1000, quantity: 7 }]);

  const c = await ledger.query.controls();
  assert.deepEqual(c.checks.filter((x) => !x.ok), []);
  // keptCents (decision R2-5): what was already decided isn't owed; the difference is total − kept − scheduled.
  assert.deepEqual(c.needsResync, [{ invoiceId: inv, invoiceNumber: c.needsResync[0].invoiceNumber, vendorId: v, totalCents: 7000, keptCents: 0, scheduledCents: 10000, differenceCents: -3000 }]);
  assert.equal((await ledger.query.invoiceSummary(inv)).needsResync, true);

  const r = await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN);
  assert.equal(r.changed, true);
  // Decrease comes off the latest-due open line: 50.00 + 50.00 (20.00 paid on the first) → 50.00 + 20.00.
  assert.deepEqual((await active(inv)).map((l) => [l.v, l.amount, l.appliedAmount, l.dueDate]), [
    [1, "50.00", "20.00", "2026-12-01"],
    [2, "20.00", "0.00", "2026-12-31"],
  ]);
  const after = await ledger.query.controls();
  assert.deepEqual(after.needsResync, []);
  assert.ok(after.ok);
  assert.equal((await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN)).changed, false);

  // An increase goes on the last open line.
  await replaceItems(sequelize, inv, [{ sku: "A", unitPriceCents: 1000, quantity: 9 }]);
  await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN);
  assert.deepEqual((await active(inv)).map((l) => [l.v, l.amount, l.dueDate]), [
    [1, "50.00", "2026-12-01"],
    [3, "40.00", "2026-12-31"],
  ]);
  // Fully paid, then increased: the extra amount follows the terms.
  await pay(v, 7000, [{ invoiceId: inv, amountCents: 7000 }]);
  await replaceItems(sequelize, inv, [{ sku: "A", unitPriceCents: 1000, quantity: 10 }]);
  await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN);
  assert.equal((await ledger.query.invoiceSummary(inv)).openCents, 1000);
  assert.ok((await ledger.query.controls()).ok);
  // Not scheduled: nothing to do.
  const other = await createInvoice(sequelize, { vendorId: v, totalCents: 100 });
  assert.equal((await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: other }, ADMIN)).reason, "not_scheduled");
});

test("a total reduced below what is applied is refused with 409 below_applied (edit made through the real Invoice Tracker route)", async () => {
  const app = await mountInvoiceTracker();
  try {
    const world = await setupWorld(db);
    const body = {
      vendorName: "Edit After Payment Supply",
      invoiceNumber: "EAP-1",
      orderDate: "2026-11-02",
      items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 20 }],
      shippingAmount: 0,
      miscellaneousAmount: 0,
    };
    const created = await app.request("POST", "/invoice-tracker", { token: world.admin.token, body });
    assert.equal(created.status, 201);
    const inv = created.body.id;
    const vendorId = created.body.vendorId;
    await capture(inv);
    await pay(vendorId, 15000, [{ invoiceId: inv, amountCents: 15000 }]);
    const legacyBefore = await one(sequelize, "SELECT paymentStatus, partialPaymentAmount, paymentDate, paymentDueBy FROM invoiceTrackerInvoices WHERE id = :inv", { inv });
    const edited = await app.request("PUT", `/invoice-tracker/${inv}`, {
      token: world.admin.token,
      body: { ...body, items: [{ sku: "TST-ROSE-100", quantity: 5, unitPrice: 20 }], paymentStatus: "unpaid" },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.totalAmount, 100);
    const snap = await ledgerSnapshot(sequelize);
    const e = await ledger.syncInvoiceTotal({ requestId: rid("sync"), invoiceId: inv }, ADMIN).catch((x) => x);
    assert.equal(e.status, 409);
    assert.equal(e.code, "below_applied");
    assert.deepEqual(e.details, { totalCents: 10000, appliedCents: 15000, scheduledCents: 20000 });
    assert.equal(await ledgerSnapshot(sequelize), snap);
    const c = await ledger.query.controls();
    assert.ok(c.ok);
    assert.deepEqual(c.needsResync.map((x) => [x.invoiceId, x.totalCents, x.scheduledCents, x.differenceCents]), [[inv, 10000, 20000, -10000]]);
    // The ledger never wrote the Invoice Tracker's payment fields.
    assert.deepEqual(await one(sequelize, "SELECT paymentStatus, partialPaymentAmount, paymentDate, paymentDueBy FROM invoiceTrackerInvoices WHERE id = :inv", { inv }), legacyBefore);
  } finally {
    await app.close();
  }
});

test("a vendor change by the Invoice Tracker cascades to the schedule before any application, and is refused by the database after", async () => {
  const a = await createVendor(sequelize);
  const b = await createVendor(sequelize);
  await addTermsAgreement(sequelize, a, NET30);
  const inv = await createInvoice(sequelize, { vendorId: a, orderDate: "2026-11-01", totalCents: 30000 });
  await capture(inv);
  const invoiceHold = await ledger.placeHold({ requestId: rid("h"), invoiceId: inv, amountCents: 100, reason: "missing" }, ADMIN);
  const moveTo = (vendorId) =>
    // What the Invoice Tracker route does when an invoice is re-typed with another vendor.
    sequelize.query("UPDATE invoiceTrackerInvoices SET vendorId = :vendorId, updatedAt = NOW() WHERE id = :inv", { replacements: { vendorId, inv } });
  await moveTo(b);
  assert.deepEqual(
    [
      (await one(sequelize, "SELECT vendorId FROM invoiceTerms WHERE invoiceId = :inv", { inv })).vendorId,
      ...(await rowsOf(sequelize, "SELECT vendorId FROM invoiceObligations WHERE invoiceId = :inv", { inv })).map((r) => r.vendorId),
      (await one(sequelize, "SELECT vendorId FROM paymentHolds WHERE invoiceId = :inv", { inv })).vendorId,
    ],
    [b, b, b]
  );
  assert.ok((await ledger.query.controls()).ok);
  assert.equal((await ledger.query.vendorBalance(b)).outstandingCents, 30000);
  assert.equal((await ledger.query.vendorBalance(a)).outstandingCents, 0);

  assert.ok(invoiceHold.hold.id);

  // Once any application exists, the database refuses the change (the payment belongs to vendor b).
  await pay(b, 1000, [{ invoiceId: inv, amountCents: 1000 }]);
  const snap = await ledgerSnapshot(sequelize);
  await assert.rejects(moveTo(a), (e) => /foreign key constraint fails/i.test(e.message));
  assert.equal((await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :inv", { inv })).vendorId, b);
  assert.equal(await ledgerSnapshot(sequelize), snap);
  // Reversed applications still reference the vendor: the change stays refused after the payment is reversed.
  const paymentId = (await one(sequelize, "SELECT id FROM vendorTransactions")).id;
  await ledger.reversePayment({ requestId: rid("rv"), transactionId: paymentId, mode: "reversed", reason: "entered on the wrong vendor" }, ADMIN);
  await assert.rejects(moveTo(a), (e) => /foreign key constraint fails/i.test(e.message));
  assert.ok((await ledger.query.controls()).ok);

  // An installment-level hold follows the invoice too: the hold reaches its installment through
  // (obligationId, invoiceId), which never changes, so there is a single cascade path (ph_invoice_fk).
  // Before this was fixed, MySQL refused the vendor correction as soon as any line hold row existed.
  const other = await createInvoice(sequelize, { vendorId: a, orderDate: "2026-11-01", totalCents: 5000 });
  await capture(other);
  const line = (await active(other))[0];
  const lineHold = await ledger.placeHold({ requestId: rid("h"), invoiceId: other, obligationId: line.id, amountCents: 100, reason: "price" }, ADMIN);
  const moveOther = (vendorId) =>
    sequelize.query("UPDATE invoiceTrackerInvoices SET vendorId = :vendorId WHERE id = :other", { replacements: { vendorId, other } });
  await moveOther(b);
  assert.deepEqual(
    [
      ...(await rowsOf(sequelize, "SELECT vendorId FROM invoiceObligations WHERE invoiceId = :other", { other })).map((r) => r.vendorId),
      (await one(sequelize, "SELECT vendorId FROM paymentHolds WHERE id = :id", { id: lineHold.hold.id })).vendorId,
    ],
    [b, b]
  );
  assert.ok((await ledger.query.controls()).ok);
  await ledger.releaseHold({ requestId: rid("r"), holdId: lineHold.hold.id, reason: "released after the vendor fix" }, ADMIN);
  await moveOther(a);
  assert.equal((await one(sequelize, "SELECT vendorId FROM paymentHolds WHERE id = :id", { id: lineHold.hold.id })).vendorId, a);
  assert.ok((await ledger.query.controls()).ok);

  // The database still refuses a hold that names one invoice and another invoice's installment.
  await assert.rejects(
    sequelize.query(
      "INSERT INTO paymentHolds (invoiceId, vendorId, obligationId, amount, reason, status, placedOn, placedBy) VALUES (:inv, :b, :obl, 1.00, 'price', 'active', '2026-12-01', 1)",
      { replacements: { inv, b, obl: line.id } }
    ),
    (e) => /foreign key constraint fails/i.test(e.message)
  );
});

test("terms changed through the Vendor Master: an invoice dated before the change keeps the old terms, one dated after gets the new", async () => {
  const { createVendorServices } = require("../../../modules/purchasing/vendors/services");
  const vendors = createVendorServices({ sequelize });
  const v = await createVendor(sequelize, { name: "Vendor Master Terms Co" });
  await vendors.agreements.create(v, { kind: "terms", effectiveFrom: "2026-01-01", termsJson: NET30 }, ADMIN);
  const before = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-30", totalCents: 10000 });
  await vendors.agreements.create(
    v,
    { kind: "terms", effectiveFrom: "2026-12-01", termsJson: { schemaVersion: 1, type: "installments", basis: "invoice_date", installments: { count: 2, intervalDays: 15, firstDueDays: 15 } } },
    ADMIN
  );
  const old = await one(sequelize, "SELECT status, DATE_FORMAT(effectiveTo, '%Y-%m-%d') AS effectiveTo FROM vendorAgreements WHERE vendorId = :v ORDER BY id LIMIT 1", { v });
  assert.deepEqual(old, { status: "superseded", effectiveTo: "2026-11-30" });
  const after = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-12-01", totalCents: 10000 });
  // Captured after the change, in either order: the order date decides.
  const ra = await capture(after);
  const rb = await capture(before);
  assert.deepEqual([rb.source, rb.terms.type, rb.termsLabel], ["vendor_default", "net", "Net 30 from invoice date"]);
  assert.deepEqual((await active(before)).map((l) => [l.amount, l.dueDate]), [["100.00", "2026-12-30"]]);
  assert.equal(ra.terms.type, "installments");
  assert.deepEqual((await active(after)).map((l) => [l.amount, l.dueDate]), [
    ["50.00", "2026-12-16"],
    ["50.00", "2026-12-31"],
  ]);
  const agreements = await rowsOf(sequelize, "SELECT id FROM vendorAgreements WHERE vendorId = :v ORDER BY id", { v });
  assert.deepEqual(
    (await rowsOf(sequelize, "SELECT invoiceId, agreementId FROM invoiceTerms ORDER BY invoiceId")).map((r) => [r.invoiceId, r.agreementId]),
    [
      [before, agreements[0].id],
      [after, agreements[1].id],
    ]
  );
});
