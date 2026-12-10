"use strict";

// Dec 10: "Bank transfer" as a payment method. The ledger takes it, the database's vt_method check (migration 140)
// takes it, an unknown method is still refused, and migration 140's down step refuses while a payment uses it.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, createInvoice, one } = require("./support/fixtures");
const migration = require("../../../migrations/20261210_purchasing_140_bank_transfer_method");

let sequelize;
let ledger;
let vendorId;

before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-10" });
  vendorId = await createVendor(sequelize, { name: "Bank Transfer Vendor" });
  await addTermsAgreement(sequelize, vendorId, { schemaVersion: 1, type: "prepaid" });
});
after(() => sequelize.close());

const invoice = async (totalCents) => {
  const id = await createInvoice(sequelize, { vendorId, orderDate: "2026-12-10", totalCents });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id }, ADMIN);
  return id;
};
const pay = (invoiceId, method) =>
  ledger.recordPayment(
    { requestId: rid("pay"), vendorId, amountCents: 50000, date: "2026-12-10", method, reference: "TRF 778", allocations: [{ invoiceId, amountCents: 50000 }] },
    ADMIN
  );

test("a prepaid invoice paid by bank transfer: the payment keeps the method and the invoice is paid", async () => {
  const id = await invoice(50000);
  const r = await pay(id, "bank_transfer");
  assert.equal(r.transaction.appliedCents, 50000);
  const row = await one(sequelize, "SELECT method, reference FROM vendorTransactions WHERE id = :id", { id: r.transaction.id });
  assert.deepEqual({ ...row }, { method: "bank_transfer", reference: "TRF 778" });
  const open = await one(sequelize, "SELECT SUM(amount - appliedAmount) AS open FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id });
  assert.equal(Number(open.open), 0);
});

test("an unknown method is still refused, by the ledger and by the database", async () => {
  const id = await invoice(50000);
  await assert.rejects(pay(id, "crypto"), (e) => e.code === "bad_method" && /bank_transfer/.test(e.message));
  const r = await pay(id, "wire");
  await assert.rejects(sequelize.query("UPDATE vendorTransactions SET method = 'crypto' WHERE id = :id", { replacements: { id: r.transaction.id } }), /vt_method/);
});

test("migration 140: down refuses while a bank transfer exists; without one it narrows the check, and up widens it again", async () => {
  const id = await invoice(50000);
  const r = await pay(id, "bank_transfer");
  await assert.rejects(migration.down(sequelize.getQueryInterface()), /1 payment\(s\) were recorded as Bank transfer/);

  await sequelize.query("UPDATE vendorTransactions SET method = 'wire' WHERE id = :id", { replacements: { id: r.transaction.id } });
  try {
    await migration.down(sequelize.getQueryInterface());
    await assert.rejects(
      sequelize.query("UPDATE vendorTransactions SET method = 'bank_transfer' WHERE id = :id", { replacements: { id: r.transaction.id } }),
      /vt_method/,
      "after down, the database refuses bank_transfer"
    );
  } finally {
    await migration.up(sequelize.getQueryInterface());
  }
  await sequelize.query("UPDATE vendorTransactions SET method = 'bank_transfer' WHERE id = :id", { replacements: { id: r.transaction.id } });
  assert.equal((await one(sequelize, "SELECT method FROM vendorTransactions WHERE id = :id", { id: r.transaction.id })).method, "bank_transfer");
});
