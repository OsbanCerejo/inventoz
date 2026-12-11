"use strict";

// The credit-limit preview on the database (ledger/creditBucketPreview.js, CREDIT-BUCKET-PLAN.md Part A): which
// vendors and invoices take part (limit in force, entered from Dec 1, not archived), money not yet on an invoice, a
// schedule changed by hand, what the vendor said; the admin-only route; and that nothing is written.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { createCreditBucketPreview } = require("../../../modules/purchasing/ledger/creditBucketPreview");
const { rid, ADMIN, makeLedger, createVendor, addTermsAgreement, addFacility, addCreditConfirmation, createInvoice, ledgerSnapshot } = require("./support/fixtures");

const D = 100;
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "order_date" };
let db;
let sequelize;
let app;
let ledger;
let preview;
const ids = {};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  app = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
});
after(async () => {
  await app.close();
  await sequelize.close();
});

const invoice = async (vendorId, number, orderDate, dollars, extra = {}) => {
  const id = await createInvoice(sequelize, { vendorId, number, orderDate, totalCents: dollars * D, ...extra });
  await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id }, ADMIN);
  return id;
};

beforeEach(async () => {
  await reset();
  ledger = makeLedger(sequelize, { today: "2026-12-09" });
  preview = createCreditBucketPreview({ sequelize, today: () => "2026-12-09" });

  // ABC: limit $50,000, Net 30 from the order date (the plan's example).
  ids.abc = await createVendor(sequelize, { name: "ABC Supply" });
  await addTermsAgreement(sequelize, ids.abc, NET30);
  await addFacility(sequelize, ids.abc, { limitCents: 50000 * D });
  await addCreditConfirmation(sequelize, ids.abc, { amountCents: 15000 * D, on: "2026-12-09", source: "portal" });
  ids.i123 = await invoice(ids.abc, "123", "2026-12-04", 29000);
  ids.i2 = await invoice(ids.abc, "2", "2026-12-09", 65000);
  // Entered Nov 20 (CB-8: not counted), and an archived one (never counted).
  ids.old = await invoice(ids.abc, "OLD-1", "2026-11-15", 10000);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = '2026-11-20 10:00:00' WHERE id = :id", { replacements: { id: ids.old } });
  ids.archived = await invoice(ids.abc, "ARCH-1", "2026-12-05", 5000, { isArchived: true });

  // XYZ: limit $10,000, an advance of $1,000, one invoice changed by hand.
  ids.xyz = await createVendor(sequelize, { name: "XYZ Trading" });
  await addTermsAgreement(sequelize, ids.xyz, NET30);
  await addFacility(sequelize, ids.xyz, { limitCents: 10000 * D });
  await ledger.recordPayment({ requestId: rid("adv"), vendorId: ids.xyz, amountCents: 1000 * D, date: "2026-12-02" }, ADMIN);
  ids.x1 = await invoice(ids.xyz, "X1", "2026-12-03", 4000);
  ids.x2 = await invoice(ids.xyz, "X2", "2026-12-05", 9000);
  await ledger.reschedule({ requestId: rid("rs"), invoiceId: ids.x2, reason: "XYZ agreed to February", rows: [{ amountCents: 9000 * D, dueDate: "2027-02-01" }] }, ADMIN);

  // No credit limit: not in the preview at all.
  ids.free = await createVendor(sequelize, { name: "No Limit Co" });
  await addTermsAgreement(sequelize, ids.free, NET30);
  await invoice(ids.free, "N1", "2026-12-04", 90000);
});

const lines = (inv) => [inv.status, inv.before.map((l) => [l.dueDate, l.amountCents / D]), inv.after.map((l) => [l.dueDate, l.amountCents / D, l.over])];

test("ABC: invoice 2's $44,000 over the limit would be due on Dec 9; old and archived invoices aren't counted", async () => {
  const p = await preview();
  assert.deepEqual([p.asOf, p.countFrom], ["2026-12-09", "2026-12-01"]);
  assert.deepEqual(p.vendors.map((v) => v.vendorName), ["ABC Supply", "XYZ Trading"]);
  const abc = p.vendors[0];
  assert.deepEqual(
    abc.invoices.map((i) => [i.invoiceNumber, ...lines(i)]),
    [
      ["123", "inside", [["2027-01-03", 29000]], [["2027-01-03", 29000, false]]],
      ["2", "over", [["2027-01-08", 65000]], [["2026-12-09", 44000, true], ["2027-01-08", 21000, false]]],
    ]
  );
  assert.deepEqual(
    [abc.limitCents, abc.unpaidAfterCents, abc.overCents, abc.availableCents, abc.dueByTodayBeforeCents, abc.dueByTodayAfterCents, abc.lateFromDayOneCents, abc.changedInvoices],
    [50000 * D, 94000 * D, 44000 * D, 0, 0, 44000 * D, 0, 1]
  );
  assert.deepEqual(abc.notCounted, { invoices: 1, openCents: 10000 * D });
  assert.deepEqual([abc.vendorSaid.availableCreditCents, abc.vendorSaid.confirmedOn, abc.vendorSaid.differsByCents], [15000 * D, "2026-12-09", 15000 * D]);
  assert.match(abc.invoices[0].enteredOn, /^\d{4}-\d{2}-\d{2}$/);
});

test("XYZ: the $1,000 advance goes onto X1; X2, changed by hand, keeps its date though $2,000 of it wouldn't fit", async () => {
  const xyz = (await preview()).vendors.find((v) => v.vendorName === "XYZ Trading");
  assert.deepEqual(
    xyz.moneyToApply.map((m) => [m.type, m.freeCents / D, m.to.map((t) => [t.invoiceNumber, t.amountCents / D])]),
    [["payment", 1000, [["X1", 1000]]]]
  );
  assert.deepEqual(
    xyz.invoices.map((i) => [i.invoiceNumber, i.status, i.moneyOnCents / D, i.changes, i.wouldBeOverCents ?? null]),
    [
      ["X1", "inside", 1000, true, null],
      ["X2", "hand_made", 0, false, 2000 * D],
    ]
  );
  assert.deepEqual([xyz.unpaidBeforeCents, xyz.unpaidAfterCents, xyz.overCents, xyz.leftAloneOverCents], [13000 * D, 12000 * D, 0, 2000 * D]);
});

test("the preview writes nothing", async () => {
  const beforeSnap = await ledgerSnapshot(sequelize);
  await preview();
  assert.deepEqual(await ledgerSnapshot(sequelize), beforeSnap);
});

test("the route: admins only, asOf checked", async () => {
  const admin = await createUser(db, { role: "admin" });
  const clerk = await createUser(db, { role: "listing" });
  PermissionService.clearUserCache(admin.user.id);
  PermissionService.clearUserCache(clerk.user.id);
  const ok = await app.request("GET", "/api/purchasing/settings/credit-limit-preview?asOf=2026-12-09", { token: admin.token });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.vendors.map((v) => v.vendorName), ["ABC Supply", "XYZ Trading"]);
  const refused = await app.request("GET", "/api/purchasing/settings/credit-limit-preview", { token: clerk.token });
  assert.equal(refused.status, 403);
  const bad = await app.request("GET", "/api/purchasing/settings/credit-limit-preview?asOf=yesterday", { token: admin.token });
  assert.deepEqual([bad.status, bad.body.code], [400, "bad_date"]);
});
