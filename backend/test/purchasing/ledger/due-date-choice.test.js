"use strict";

// Decision R2-4 (owner, Dec 7: "we dont want anyone to win. just make the user alert about this situation and then the
// user will choose which to set as the due date"). When an invoice has a typed due date and its vendor's terms in
// Purchasing give another, nothing picks one by itself: setting up its schedule is refused until a person chooses
// "the date typed" or "the vendor's terms", wherever that happens (Purchasing's "Set up schedule", the Invoice
// Tracker's new-invoice save after the move); the move refuses to run while one is still waiting. The choice and who
// made it are in the schedule's history. Every name, date and amount is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove } = require("../../../modules/purchasing/ledger/public");
const { rid, one, count, rowsOf, addTermsAgreement } = require("./support/fixtures");

const VENDOR = "Choice Test Supply"; // net 30 from the invoice date: ordered Nov 2 → due Dec 2
const PLAIN = "No Terms Supply";
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };

let db;
let sequelize;
let it;
let api;
let world;
const ids = {};

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (method, path, body) => api.request(method, `/api/purchasing${path}`, { token: world.admin.token, body });
const create = async (form, vendorName = VENDOR) => {
  const res = await itCall("POST", "", baseInvoice({ vendorName, orderDate: "2026-11-02", items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 10 }], ...form }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
};
const fields = (id) =>
  one(sequelize, "SELECT paymentStatus, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy FROM invoiceTrackerInvoices WHERE id = :id", { id });
const lines = async (id) =>
  (await rowsOf(sequelize, "SELECT DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate, amount FROM invoiceObligations WHERE invoiceId = :id AND status = 'active' ORDER BY seq", { id })).map((r) => [r.dueDate, r.amount]);
const source = async (id) => (await one(sequelize, "SELECT source FROM invoiceTerms WHERE invoiceId = :id", { id }))?.source ?? null;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('overview', 'invoices', 'payments', 'reports')");

  // Entered in the Invoice Tracker before the move, as today; the vendor's terms are then set in Purchasing.
  ids.typed = await create({ invoiceNumber: "DC-01", paymentStatus: "credit", paymentDueBy: "2026-11-20" });
  ids.vendor = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.typed })).vendorId;
  await addTermsAgreement(sequelize, ids.vendor, NET30);
  ids.terms = await create({ invoiceNumber: "DC-02", paymentStatus: "credit", paymentDueBy: "2026-11-25" });
  ids.same = await create({ invoiceNumber: "DC-03", paymentStatus: "credit", paymentDueBy: "2026-12-02" }); // what the terms give
  ids.waiting = await create({ invoiceNumber: "DC-04", paymentStatus: "partial", paymentDueBy: "2026-11-28", partialPaymentAmount: 50 });
  ids.plain = await create({ invoiceNumber: "DC-05", paymentStatus: "credit", paymentDueBy: "2026-11-21" }, PLAIN);
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
});

test("Purchasing shows the choice before a schedule exists, and won't set one up without it; nothing is written", async () => {
  const detail = (await call("GET", `/invoices/${ids.typed}`)).body;
  assert.equal(detail.scheduled, false);
  assert.deepEqual(detail.dueDateChoice, {
    typedDueDate: "2026-11-20",
    termsLabel: "Net 30 from invoice date",
    termsDueDates: [{ kind: "single", dueDate: "2026-12-02", dueNote: null }],
  });
  // Nothing to choose: the terms give the typed date, or the vendor has no terms.
  assert.equal((await call("GET", `/invoices/${ids.same}`)).body.dueDateChoice, null);
  assert.equal((await call("GET", `/invoices/${ids.plain}`)).body.dueDateChoice, null);

  const refused = await call("POST", `/invoices/${ids.typed}/terms`, { requestId: rid("cap") });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "due_date_choice_needed");
  assert.equal(refused.body.typedDueDate, "2026-11-20");
  assert.deepEqual(refused.body.termsDueDates.map((r) => r.dueDate), ["2026-12-02"]);
  assert.equal(refused.body.error || refused.body.message, "Choose the due date of invoice DC-01: the typed due date is 2026-11-20; the vendor's terms (Net 30 from invoice date) give 2026-12-02.");
  const bad = await call("POST", `/invoices/${ids.typed}/terms`, { requestId: rid("cap"), dueDateChoice: "both" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "bad_due_date_choice");
  assert.equal(await count(sequelize, "invoiceTerms"), 0);
  assert.equal(await count(sequelize, "invoiceObligations"), 0);
});

test("the person chooses: 'typed' keeps the typed date, 'terms' takes the terms' date; the history says who chose what", async () => {
  const typed = await call("POST", `/invoices/${ids.typed}/terms`, { requestId: rid("cap"), dueDateChoice: "typed" });
  assert.equal(typed.status, 200, JSON.stringify(typed.body));
  assert.deepEqual(await lines(ids.typed), [["2026-11-20", "100.00"]]);
  assert.equal(await source(ids.typed), "legacy_due_date");

  const terms = await call("POST", `/invoices/${ids.terms}/terms`, { requestId: rid("cap"), dueDateChoice: "terms" });
  assert.equal(terms.status, 200, JSON.stringify(terms.body));
  assert.deepEqual(await lines(ids.terms), [["2026-12-02", "100.00"]]);
  assert.equal(await source(ids.terms), "vendor_default");

  const ev = await one(sequelize, "SELECT userId, afterJson FROM purchasingEvents WHERE invoiceId = :id AND action = 'schedule.changed'", { id: ids.terms });
  const after = typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson;
  assert.equal(ev.userId, world.admin.user.id);
  assert.deepEqual(after.dueDateChoice, {
    choice: "terms",
    typedDueDate: "2026-11-25",
    termsLabel: "Net 30 from invoice date",
    termsDueDates: [{ kind: "single", dueDate: "2026-12-02", dueNote: null }],
  });
  // Before the move the Invoice Tracker keeps what was typed (Purchasing writes nothing there yet).
  assert.deepEqual(await fields(ids.terms), { paymentStatus: "credit", paymentDueBy: "2026-11-25" });
});

test("the move: an invoice still waiting for the choice blocks it and is named; once chosen, the move keeps each choice", async () => {
  const move = createPaymentMove({ sequelize });
  let plan = await move.plan();
  const blocked = plan.items.filter((i) => i.blockers.length);
  assert.deepEqual(blocked.map((i) => i.invoiceNumber), ["DC-04"]);
  assert.deepEqual(blocked[0].blockers, [
    "Its due date needs a choice: the typed due date is 2026-11-28; the vendor's terms (Net 30 from invoice date) give 2026-12-02. Choose it in Purchasing first (Set up schedule on the invoice).",
  ]);
  // The one whose typed date is what the terms give needs nothing.
  const same = plan.items.find((i) => i.invoiceNumber === "DC-03");
  assert.deepEqual([same.schedule.source, same.blockers, same.changes], ["vendor_default", [], []]);
  await assert.rejects(() => move.apply({ approvalRef: "TEST-R2-4", reason: "due date choice tests" }), (e) => e.code === "move_blocked");
  assert.equal(await count(sequelize, "invoiceTerms"), 2, "nothing written by the refused move");

  const chosen = await call("POST", `/invoices/${ids.waiting}/terms`, { requestId: rid("cap"), dueDateChoice: "typed" });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  plan = await move.plan();
  assert.equal(plan.blocked, 0);
  // Only DC-02 changes in the Invoice Tracker: its due date becomes the terms' date, as chosen.
  assert.deepEqual(
    plan.items.filter((i) => i.changes.length).map((i) => [i.invoiceNumber, i.before.paymentDueBy, i.expected.paymentDueBy]),
    [["DC-02", "2026-11-25", "2026-12-02"]]
  );
  const applied = await move.apply({ approvalRef: "TEST-R2-4", reason: "due date choice tests" });
  assert.equal(applied.applied, true, JSON.stringify(applied));
  assert.deepEqual(
    [await fields(ids.typed), await fields(ids.terms), await fields(ids.same), await fields(ids.waiting), await fields(ids.plain)].map((f) => f.paymentDueBy),
    ["2026-11-20", "2026-12-02", "2026-12-02", "2026-11-28", "2026-11-21"]
  );
});

test("after the move, a new invoice whose typed date the terms don't give: the save is refused and nothing is saved, until the person chooses", async () => {
  const form = (invoiceNumber, extra = {}) =>
    baseInvoice({ vendorName: VENDOR, invoiceNumber, orderDate: "2026-12-01", items: [{ sku: "TST-ROSE-100", quantity: 4, unitPrice: 10 }], paymentStatus: "credit", paymentDueBy: "2026-12-10", ...extra });
  const saved = (n) => count(sequelize, "invoiceTrackerInvoices", "invoiceNumber = :n", { n });

  const refused = await itCall("POST", "", form("DC-11"));
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "due_date_choice_needed");
  assert.equal(refused.body.details.typedDueDate, "2026-12-10");
  assert.equal(refused.body.details.termsLabel, "Net 30 from invoice date");
  assert.deepEqual(refused.body.details.termsDueDates.map((r) => r.dueDate), ["2026-12-31"]);
  assert.equal(await saved("DC-11"), 0);
  const bad = await itCall("POST", "", form("DC-11", { dueDateChoice: "maybe" }));
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(await saved("DC-11"), 0);

  const typed = await itCall("POST", "", form("DC-11", { dueDateChoice: "typed" }));
  assert.equal(typed.status, 201, JSON.stringify(typed.body));
  assert.deepEqual(await fields(typed.body.id), { paymentStatus: "credit", paymentDueBy: "2026-12-10" });
  assert.deepEqual(await lines(typed.body.id), [["2026-12-10", "40.00"]]);

  const terms = await itCall("POST", "", form("DC-12", { dueDateChoice: "terms" }));
  assert.equal(terms.status, 201, JSON.stringify(terms.body));
  assert.deepEqual(await fields(terms.body.id), { paymentStatus: "credit", paymentDueBy: "2026-12-31" });
  assert.deepEqual(await lines(terms.body.id), [["2026-12-31", "40.00"]]);

  // Nothing to choose: the typed date is what the terms give, or the vendor has no terms.
  const same = await itCall("POST", "", form("DC-13", { paymentDueBy: "2026-12-31" }));
  assert.equal(same.status, 201, JSON.stringify(same.body));
  const plain = await itCall("POST", "", form("DC-14", { vendorName: PLAIN }));
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.deepEqual(await fields(plain.body.id), { paymentStatus: "credit", paymentDueBy: "2026-12-10" });

  // Every check still passes.
  const controls = (await call("GET", "/reports/controls")).body;
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
});
