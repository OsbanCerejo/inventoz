"use strict";

// The ledger's HTTP routes under /api/purchasing: feature flags, permissions and write authority on the
// server; integer-cent money; Idempotency-Key; reads; CSV exports with control totals.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { rid, createVendor, addTermsAgreement, addFacility, createInvoice, one, count } = require("./support/fixtures");

let db;
let sequelize;
let app;
let admin;
let clerk;
let v;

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

const setFlags = (mode, areas = ["overview", "invoices", "payments", "reports"]) =>
  sequelize.query("UPDATE purchasingFeatureFlags SET mode = :mode, audience = 'permitted' WHERE area IN (:areas)", { replacements: { mode, areas } });
const setAuthority = (owner, types = ["payments.record", "credits.refunds_holds"]) =>
  sequelize.query("UPDATE purchasingAuthority SET owner = :owner WHERE writeType IN (:types)", { replacements: { owner, types } });
const grant = async (who, keys) => {
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` = :key",
      { replacements: { userId: who.user.id, key } }
    );
  }
  PermissionService.clearUserCache(who.user.id);
};

const call = (who, method, path, body, headers) => {
  if (!headers) return app.request(method, `/api/purchasing${path}`, { token: who && who.token, body });
  return fetch(`${app.base}/api/purchasing${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${who.token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));
};
const csv = async (who, path) => {
  const res = await fetch(`${app.base}/api/purchasing${path}`, { headers: { authorization: `Bearer ${who.token}` } });
  return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), text: await res.text() };
};
const lastRow = (text) => text.trim().split("\r\n").pop().split(",");

beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
  // Ids repeat after each reset; drop any permission set cached for an earlier user with the same id.
  PermissionService.clearUserCache(admin.user.id);
  PermissionService.clearUserCache(clerk.user.id);
  v = await createVendor(sequelize, { name: "Route Fragrance Supply" });
  await addTermsAgreement(sequelize, v, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  await addFacility(sequelize, v, { limitCents: 100000, basis: "net" });
});

test("everything is off by default, for admins too; read-only areas refuse writes", async () => {
  assert.equal((await call(admin, "GET", "/dashboard")).status, 404);
  assert.equal((await call(admin, "GET", "/invoices")).status, 404);
  assert.equal((await call(admin, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100 })).status, 404);
  assert.equal((await call(null, "GET", "/dashboard")).status, 401);
  await setFlags("read");
  assert.equal((await call(admin, "GET", "/dashboard")).status, 200);
  const w = await call(admin, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100 });
  assert.equal(w.status, 403);
  assert.equal(w.body.code, "area_read_only");
  assert.equal(await count(sequelize, "vendorTransactions"), 0);
});

test("money writes need the write type moved to Purchasing; until then nothing is saved", async () => {
  await setFlags("write");
  const r = await call(admin, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100 });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { error: "Payments are still recorded in the Invoice Tracker. Nothing was saved.", code: "not_moved_to_purchasing", writeType: "payments.record" });
  assert.equal((await call(admin, "POST", "/credits", { requestId: rid("x"), vendorId: v, amountCents: 100, categoryCode: "other" })).body.code, "not_moved_to_purchasing");
  assert.equal(await count(sequelize, "vendorTransactions"), 0);
  // Schedules are shadow records: capturing terms works before the payment cutover.
  const inv = await createInvoice(sequelize, { vendorId: v, totalCents: 5000 });
  assert.equal((await call(admin, "POST", `/invoices/${inv}/terms`, { requestId: rid("cap") })).status, 200);
  await setAuthority("service", ["payments.record"]);
  assert.equal((await call(admin, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100 })).status, 201);
  assert.equal((await call(admin, "POST", "/holds", { requestId: rid("x"), invoiceId: inv, reason: "missing" })).body.code, "not_moved_to_purchasing");
});

test("permissions are checked on the server for every action", async () => {
  await setFlags("write");
  await setAuthority("service");
  const inv = await createInvoice(sequelize, { vendorId: v, totalCents: 5000 });
  assert.equal((await call(clerk, "GET", "/dashboard")).status, 403);
  await grant(clerk, ["payments.view"]);
  assert.equal((await call(clerk, "GET", "/dashboard")).status, 200);
  assert.equal((await call(clerk, "GET", `/balances/vendors/${v}`)).status, 200);
  const denied = await call(clerk, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100 });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.permission, "payments.record");
  assert.equal((await call(clerk, "POST", `/invoices/${inv}/terms`, { requestId: rid("x") })).status, 403);
  await grant(clerk, ["payments.record"]);
  assert.equal((await call(clerk, "POST", `/invoices/${inv}/terms`, { requestId: rid("x") })).status, 200);
  const p = await call(clerk, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 3000 });
  assert.equal(p.status, 201);
  assert.equal((await call(clerk, "POST", "/credits", { requestId: rid("x"), vendorId: v, amountCents: 100, categoryCode: "other" })).body.permission, "credits.record");
  assert.equal((await call(clerk, "POST", "/holds", { requestId: rid("x"), invoiceId: inv, reason: "missing" })).body.permission, "holds.manage");
  assert.equal((await call(clerk, "POST", `/payments/${p.body.transaction.id}/reverse`, { requestId: rid("x"), reason: "error", mode: "reversed" })).body.permission, "payments.reverse");
  // Applying a credit needs credits.record even though the route is under /payments.
  const c = await call(admin, "POST", "/credits", { requestId: rid("x"), vendorId: v, amountCents: 100, categoryCode: "other" });
  const ca = await call(clerk, "POST", `/payments/${c.body.transaction.id}/allocations`, { requestId: rid("x"), allocations: [{ invoiceId: inv, amountCents: 100 }] });
  assert.equal(ca.status, 403);
  assert.equal(ca.body.permission, "credits.record");
  const pa = await call(clerk, "POST", `/payments/${p.body.transaction.id}/allocations`, { requestId: rid("x"), allocations: [{ invoiceId: inv, amountCents: 1000 }] });
  assert.equal(pa.status, 200);
  await grant(clerk, ["holds.manage", "credits.record", "payments.reverse"]);
  assert.equal((await call(clerk, "POST", "/holds", { requestId: rid("x"), invoiceId: inv, reason: "missing" })).status, 201);
  assert.equal((await call(clerk, "POST", `/payments/${p.body.transaction.id}/reverse`, { requestId: rid("x"), reason: "entered in error", mode: "reversed" })).status, 200);
  assert.equal((await call(clerk, "POST", "/payments/999999/reverse", { requestId: rid("x"), reason: "x" })).status, 404);
});

test("a full flow over HTTP: terms, payment with Idempotency-Key, allocation, unallocation, credit, refund, hold, reversal, reads", async () => {
  await setFlags("write");
  await setAuthority("service");
  const a = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-10-01", items: [{ sku: "TST-A", unitPriceCents: 1250, quantity: 40 }] });
  const b = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-20", totalCents: 30000 });
  await createInvoice(sequelize, { vendorId: v, orderDate: "2026-11-25", totalCents: 999 });
  for (const id of [a, b]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await call(admin, "POST", `/invoices/${id}/terms`, {}, { "Idempotency-Key": rid("cap") });
    assert.equal(r.status, 200);
  }
  const key = rid("pay");
  const body = { vendorId: v, amountCents: 60000, date: "2026-12-01", method: "wire", reference: "FW 1201", allocations: [{ invoiceId: a, amountCents: 50000 }] };
  const p1 = await call(admin, "POST", "/payments", body, { "Idempotency-Key": key });
  const p2 = await call(admin, "POST", "/payments", body, { "Idempotency-Key": key });
  assert.equal(p1.status, 201);
  assert.equal(p1.body.replayed, false);
  assert.equal(p2.body.replayed, true);
  assert.equal(p2.body.transaction.id, p1.body.transaction.id);
  assert.equal(await count(sequelize, "vendorTransactions"), 1);
  const pid = p1.body.transaction.id;
  assert.equal(p1.body.transaction.unappliedCents, 10000);

  const bad = await call(admin, "POST", "/payments", { vendorId: v, amountCents: 100 });
  assert.deepEqual([bad.status, bad.body.code], [400, "request_id_required"]);
  const over = await call(admin, "POST", "/payments", { requestId: rid("x"), vendorId: v, amountCents: 100, allocations: [{ invoiceId: b, amountCents: 30001 }] });
  assert.deepEqual([over.status, over.body.code], [409, "exceeds_open"]);
  assert.ok(over.body.error);

  const al = await call(admin, "POST", `/payments/${pid}/allocations`, { requestId: rid("al"), date: "2026-12-02", allocations: [{ invoiceId: b, amountCents: 10000 }] });
  assert.equal(al.status, 200);
  const un = await call(admin, "POST", `/applications/${al.body.applications[0].id}/reverse`, { requestId: rid("un"), reason: "wrong invoice", date: "2026-12-02" });
  assert.equal(un.status, 200);
  assert.equal(un.body.application.status, "reversed");
  const cr = await call(admin, "POST", "/credits", { requestId: rid("cr"), vendorId: v, date: "2026-12-02", amountCents: 2500, categoryCode: "damaged_goods", memoNumber: "CM-9", allocations: [{ invoiceId: b, amountCents: 1500 }] });
  assert.equal(cr.status, 201);
  const rf = await call(admin, "POST", "/refunds", { requestId: rid("rf"), refundOfId: pid, amountCents: 4000, method: "wire", date: "2026-12-02" });
  assert.equal(rf.status, 201);
  const hold = await call(admin, "POST", "/holds", { requestId: rid("h"), invoiceId: b, amountCents: 5000, reason: "damaged", notes: "3 cartons", date: "2026-12-02" });
  assert.equal(hold.status, 201);

  const list = await call(admin, "GET", `/invoices?vendorId=${v}&sort=orderDate&direction=asc`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((i) => [i.status, i.totalCents, i.openCents, i.heldCents]), [
    ["paid", 50000, 0, 0],
    ["partially_paid", 30000, 28500, 5000],
    ["not_scheduled", 999, null, 0],
  ]);
  assert.equal((await call(admin, "GET", "/invoices?status=not_scheduled")).body.total, 1);
  assert.equal((await call(admin, "GET", "/invoices?status=bogus")).status, 400);

  const detail = await call(admin, "GET", `/invoices/${a}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.legacyProjection.paymentStatus, "paid");
  assert.equal(detail.body.legacyProjection.paymentDate, "2026-12-01");
  assert.equal(detail.body.legacyProjection.writtenToInvoiceTracker, false);
  assert.deepEqual(detail.body.legacyProjection.differences, ["paymentStatus", "paymentDate"]);
  assert.equal(detail.body.items[0].unitPriceCents, 1250);
  await grant(clerk, ["payments.view"]);
  const clerkDetail = await call(clerk, "GET", `/invoices/${a}`);
  assert.equal(clerkDetail.body.items[0].unitPriceCents, undefined, "unit prices need costs.view");

  const bal = await call(admin, "GET", `/balances/vendors/${v}?asOf=2026-12-04`);
  assert.equal(bal.body.outstandingCents, 28500);
  assert.equal(bal.body.advancesCents, 6000);
  assert.equal(bal.body.creditsCents, 1000);
  assert.equal(bal.body.netCents, 21500);
  assert.equal(bal.body.utilizationPct, 21.5);
  const st = await call(admin, "GET", `/statements/vendors/${v}`);
  assert.equal(st.body.closingBalanceCents, bal.body.netCents);
  const window = await call(admin, "GET", `/statements/vendors/${v}?from=2026-11-21&to=2026-12-31`);
  assert.equal(window.body.openingBalanceCents, 80000);
  assert.equal(window.body.closingBalanceCents, bal.body.netCents);

  const dash = await call(admin, "GET", "/dashboard?today=2026-12-04");
  assert.equal(dash.body.outstandingCents, 28500);
  assert.equal(dash.body.heldCents, 5000);
  assert.equal(dash.body.paidCents, 60000);
  const ctl = await call(admin, "GET", "/reports/controls?today=2026-12-04");
  assert.equal(ctl.body.ok, true);
  const ag = await call(admin, "GET", "/reports/aging?asOf=2026-12-04");
  assert.equal(ag.body.totalCents, 28500);

  const rev = await call(admin, "POST", `/payments/${pid}/reverse`, { requestId: rid("rv"), mode: "failed", reason: "wire recalled" });
  assert.deepEqual([rev.status, rev.body.code], [409, "has_refunds"]);
  const crRev = await call(admin, "POST", `/payments/${cr.body.transaction.id}/reverse`, { requestId: rid("rv"), reason: "credit withdrawn", date: "2026-12-03" });
  assert.equal(crRev.status, 200);
  assert.equal(crRev.body.transaction.status, "reversed");
  const rel = await call(admin, "POST", `/holds/${hold.body.hold.id}/release`, { requestId: rid("rl"), reason: "credit agreed", date: "2026-12-03" });
  assert.equal(rel.status, 200);
  assert.equal((await call(admin, "GET", "/reports/controls")).body.ok, true);
  const payments = await call(admin, "GET", `/payments?vendorId=${v}&type=payment`);
  assert.equal(payments.body.total, 1);
  const one1 = await call(admin, "GET", `/payments/${pid}`);
  assert.equal(one1.body.refundedCents, 4000);
  assert.equal(one1.body.vendorName, "Route Fragrance Supply");
  assert.equal(one1.body.applications.length, 2);
});

test("CSV exports end with a control total equal to the screens; formula-like text is neutralised", async () => {
  await setFlags("write");
  await setAuthority("service");
  const evil = await createVendor(sequelize, { name: "=HYPERLINK(1) Vendor, Inc" });
  await addTermsAgreement(sequelize, evil, { schemaVersion: 1, type: "net", netDays: 10, basis: "invoice_date" });
  const a = await createInvoice(sequelize, { vendorId: v, orderDate: "2026-09-01", totalCents: 70000 });
  const b = await createInvoice(sequelize, { vendorId: evil, orderDate: "2026-11-30", totalCents: 12345 });
  for (const id of [a, b]) {
    // eslint-disable-next-line no-await-in-loop
    await call(admin, "POST", `/invoices/${id}/terms`, { requestId: rid("cap") });
  }
  await call(admin, "POST", "/payments", { requestId: rid("p"), vendorId: v, amountCents: 20000, date: "2026-11-01", reference: "+ACH 1", allocations: [{ invoiceId: a, amountCents: 15000 }] });
  await call(admin, "POST", "/payments", { requestId: rid("p"), vendorId: evil, amountCents: 345, date: "2026-12-01" });

  const dash = (await call(admin, "GET", "/dashboard")).body;
  const open = await csv(admin, "/exports/open-obligations");
  assert.equal(open.status, 200);
  assert.match(open.type, /text\/csv/);
  assert.match(open.disposition, /attachment; filename="open-obligations-/);
  const header = open.text.split("\r\n")[0].split(",");
  const total = lastRow(open.text);
  assert.match(total[0], /^CONTROL TOTAL \(2 rows\)$/);
  assert.equal(Math.round(Number(total[header.indexOf("Open")]) * 100), dash.outstandingCents);
  assert.ok(open.text.includes(`"'=HYPERLINK(1) Vendor, Inc"`));

  const aging = await csv(admin, "/exports/aging");
  const ah = aging.text.split("\r\n")[0].split(",");
  assert.equal(Math.round(Number(lastRow(aging.text)[ah.indexOf("Total")]) * 100), dash.outstandingCents);

  const pay = await csv(admin, "/exports/payments");
  const ph = pay.text.split("\r\n")[0].split(",");
  const pt = lastRow(pay.text);
  assert.equal(pt[ph.indexOf("Amount")], "203.45");
  assert.equal(pt[ph.indexOf("Applied")], "150.00");
  assert.equal(pt[ph.indexOf("Unapplied")], "53.45");
  assert.ok(pay.text.includes("'+ACH 1"));
  assert.equal((await csv(admin, "/exports/aging?asOf=nope")).status, 400);
  assert.equal((await csv(clerk, "/exports/payments")).status, 403);
  const legacy = await one(sequelize, "SELECT COUNT(*) AS n FROM invoiceTrackerInvoices WHERE paymentStatus <> 'unpaid' OR partialPaymentAmount IS NOT NULL OR paymentDate IS NOT NULL");
  assert.equal(Number(legacy.n), 0, "the Invoice Tracker's payment columns were never written");
});
