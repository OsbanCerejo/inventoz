"use strict";

// Release 5: receiving in Purchasing, through the real routes (/api/purchasing/receiving), before and after the
// receiving opening (scripts/purchasing/open-receiving.js). Decisions R5-1 to R5-6, all A (owner, Dec 8):
//   R5-2 receiving.receive, given to nobody (admins only at first);
//   R5-3 unit prices only with costs.view, lines of one SKU labelled "line 1 of 2";
//   R5-4 "Verify all" keeps lines already counted;
//   R5-5 items added later are received without stock, the invoice keeps its choice;
//   R5-6 a read-only list of received lines that differ from the invoice.
// Invoices are entered and marked received in the Invoice Tracker, as employees do. Every name is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser, createProduct } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { baseInvoice } = require("../../invoiceTracker/helpers");
const { createPaymentMove } = require("../../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../../modules/purchasing/invoices/public");
const { createReceivingOpening } = require("../../../modules/purchasing/receiving/public");
const script = require("../../../scripts/purchasing/open-receiving");
const { mountReceivingApps, send } = require("./helpers");
const { rid, rowsOf } = require("../ledger/support/fixtures");

const ROSE = "TST-ROSE-100";
const CEDAR = "TST-CEDAR-50";
const AMBER = "TST-AMBER-30";

let db;
let sequelize;
let itApp;
let api;
let admin;
let clerk; // no receiving permission
let receiver; // receiving.receive only: no costs, no invoice editing
const ids = {};

const it = (method, path, body) => send(itApp, method, `/invoice-tracker${path}`, { token: admin.token, body });
const rcv = (method, path, { who = admin, body, key } = {}) =>
  send(api, method, `/api/purchasing/receiving${path}`, { token: who.token, body, headers: key ? { "Idempotency-Key": key } : {} });
const stock = async () =>
  Object.fromEntries(
    (await rowsOf(sequelize, "SELECT sku, quantity FROM Products WHERE sku IN (:skus) ORDER BY sku", { skus: [ROSE, CEDAR, AMBER] })).map((p) => [
      p.sku,
      Number(p.quantity),
    ])
  );
const events = (invoiceId, action) =>
  rowsOf(sequelize, "SELECT action, afterJson, requestId FROM purchasingEvents WHERE invoiceId = :invoiceId AND action = :action ORDER BY id", {
    invoiceId,
    action,
  }).then((rows) => rows.map((e) => ({ ...e, afterJson: typeof e.afterJson === "string" ? JSON.parse(e.afterJson) : e.afterJson })));
const grant = async (user, keys) => {
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: user.user.id, keys } }
  );
  PermissionService.clearUserCache(user.user.id);
};

/**
 * An invoice entered in the Invoice Tracker; `receivedAndChecked` enters it ready to receive. Entered in one step, so
 * it has no receiving lines yet (every later edit makes them).
 */
const enter = async (invoiceNumber, items, { receivedAndChecked = true, vendorName = "Juniper Row Fragrances" } = {}) => {
  const ready = receivedAndChecked ? { shipmentStatus: "received", receivedDate: "2026-12-07", itemCheckStatus: "verified" } : {};
  const created = await it("POST", "", baseInvoice({ invoiceNumber, vendorName, items, ...ready }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.id;
};

const lineOf = (view, sku, label = null) => view.lines.find((l) => l.sku === sku && l.label === label);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  itApp = await mountReceivingApps();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
  receiver = await createUser(db, { role: "listing" });
  await grant(clerk, ["payments.view"]);
  await grant(receiver, ["receiving.receive"]);
  await createProduct(db, { sku: ROSE, quantity: 5, itemName: "Rose Oud Eau de Parfum" });
  await createProduct(db, { sku: CEDAR, quantity: 0, itemName: "Cedar Mist Eau de Toilette" });
  await createProduct(db, { sku: AMBER, quantity: 7, itemName: "Amber Night Parfum" });

  // Rose at two prices (two lines of one SKU) and Cedar.
  ids.main = await enter("JRF-7001", [
    { sku: ROSE, quantity: 3, unitPrice: 40 },
    { sku: ROSE, quantity: 2, unitPrice: 38 },
    { sku: CEDAR, quantity: 4, unitPrice: 20 },
  ]);
  ids.waiting = await enter("JRF-7002", [{ sku: AMBER, quantity: 1, unitPrice: 30 }], { receivedAndChecked: false });
});

after(async () => {
  await itApp.close();
  await api.close();
  await sequelize.close();
});

test("the receiving area is off until the owner turns it on; then it needs receiving.receive (admins pass)", async () => {
  assert.equal((await rcv("GET", "/invoices")).status, 404, "area off: not found, even for an admin");
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('receiving', 'invoices', 'payments')");
  const asClerk = await rcv("GET", "/invoices", { who: clerk });
  assert.equal(asClerk.status, 403);
  assert.equal(asClerk.body.permission, "receiving.receive");
  assert.equal((await rcv("GET", "/invoices", { who: receiver })).status, 200);
  assert.equal((await rcv("GET", "/invoices")).status, 200);
});

test("before the opening Purchasing reads, but every receiving write is refused and nothing is written", async () => {
  const status = await rcv("GET", "/status");
  assert.deepEqual(status.body, { open: false, canReceive: false, canSeeCosts: true, canAddItems: false });
  const view = await rcv("GET", `/invoices/${ids.main}`);
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(view.body.started, false);
  const refused = await rcv("POST", `/invoices/${ids.main}/start`, { body: { recordOnly: false } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "receiving_not_open");
  for (const path of ["/verify-all", "/receive", "/items-later"]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await rcv("POST", `/invoices/${ids.main}${path}`, { body: { rowIds: [1], items: [{ sku: AMBER, quantity: 1, unitPriceCents: 100 }] }, key: rid("pre") });
    assert.equal(res.status, 409, `${path}: ${JSON.stringify(res.body)}`);
  }
  assert.equal((await rowsOf(sequelize, "SELECT id FROM invoiceTrackerInboundRows WHERE invoiceId = :id", { id: ids.main })).length, 0, "nothing written");
});

test("the opening script: blocked until invoice entry is open, then a dry run is clean and apply opens receiving", async () => {
  const out = [];
  const blocked = await script.run({ argv: ["--dry-run"], sequelize, print: (l) => out.push(l) });
  assert.equal(blocked.exitCode, 1);
  assert.match(out.join("\n"), /Invoice entry open in Purchasing \(Release 4\): NO/);
  assert.match(out.join("\n"), /BLOCKS:/);

  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R5-MOVE", reason: "payments first" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R5-ENTRY", reason: "invoice entry first" })).applied, true);

  out.length = 0;
  const dry = await script.run({ argv: ["--dry-run"], sequelize, print: (l) => out.push(l) });
  assert.equal(dry.exitCode, 0, out.join("\n"));
  assert.match(out.join("\n"), /Nothing blocks the opening\./);
  assert.match(out.join("\n"), /Migration 20261208_purchasing_100_receiving applied: yes/);

  out.length = 0;
  assert.equal((await script.run({ argv: ["--apply"], sequelize, print: (l) => out.push(l) })).exitCode, 2, "approval and reason are required");
  const applied = await script.run({ argv: ["--apply", "--approval", "TEST-R5-OPEN", "--reason", "open receiving in the test"], sequelize, print: (l) => out.push(l) });
  assert.equal(applied.exitCode, 0, out.join("\n"));
  const verified = await script.run({ argv: ["--verify"], sequelize, print: () => {} });
  assert.equal(verified.exitCode, 0);
  const again = await createReceivingOpening({ sequelize }).apply({ approvalRef: "TEST-R5-OPEN", reason: "again" });
  assert.equal(again.alreadyOpen, true);

  const status = await rcv("GET", "/status");
  assert.deepEqual(status.body, { open: true, canReceive: true, canSeeCosts: true, canAddItems: true });
  const asReceiver = await rcv("GET", "/status", { who: receiver });
  assert.deepEqual(asReceiver.body, { open: true, canReceive: true, canSeeCosts: false, canAddItems: false });
});

test("lists: ready, waiting (with what is missing), in progress, done; search by SKU", async () => {
  const ready = await rcv("GET", "/invoices?status=ready");
  assert.equal(ready.status, 200, JSON.stringify(ready.body));
  assert.deepEqual(ready.body.items.map((i) => i.invoiceNumber), ["JRF-7001"]);
  assert.deepEqual(ready.body.counts, { ready: 1, waiting: 1, in_progress: 0, done: 0 });
  assert.equal(ready.body.items[0].unitsOrdered, 9);
  const waiting = await rcv("GET", "/invoices?status=waiting");
  assert.deepEqual(waiting.body.items[0].notReadyReasons, ["shipment_not_received", "items_not_checked"]);
  const bySku = await rcv("GET", `/invoices?status=waiting&q=${encodeURIComponent("AMBER")}`);
  assert.deepEqual(bySku.body.counts, { ready: 0, waiting: 1, in_progress: 0, done: 0 });
  assert.equal((await rcv("GET", "/invoices?status=nope")).status, 400);
  const wildcard = await rcv("GET", `/invoices?status=ready&q=${encodeURIComponent("%")}`);
  assert.equal(wildcard.body.total, 0, "a % is searched for, not a wildcard");
});

test("R5-3: the invoice page shows unit prices only with costs.view; lines of one SKU are labelled", async () => {
  const asReceiver = await rcv("GET", `/invoices/${ids.main}`, { who: receiver });
  assert.equal(asReceiver.status, 200);
  assert.equal(asReceiver.body.started, false);
  assert.equal(asReceiver.body.ready, true);
  assert.deepEqual(
    asReceiver.body.lines.map((l) => [l.sku, l.label, l.expectedQty, l.status]),
    [
      [CEDAR, null, 4, "not_started"],
      [ROSE, "line 1 of 2", 2, "not_started"],
      [ROSE, "line 2 of 2", 3, "not_started"],
    ]
  );
  asReceiver.body.lines.forEach((l) => assert.equal("unitPriceCents" in l, false));
  assert.equal("valueExpectedCents" in asReceiver.body.summary, false);
  const asAdmin = await rcv("GET", `/invoices/${ids.main}`);
  assert.deepEqual(asAdmin.body.lines.map((l) => l.unitPriceCents), [2000, 3800, 4000]);
  assert.equal(asAdmin.body.summary.valueExpectedCents, 8000 + 7600 + 12000);
  assert.equal((await rcv("GET", "/invoices/999999")).status, 404);
});

test("start: the stock choice is required, the lines are created, the start is in the audit trail", async () => {
  const missing = await rcv("POST", `/invoices/${ids.main}/start`, { who: receiver, body: {} });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "record_only_required");
  assert.equal(missing.body.field, "recordOnly");
  const started = await rcv("POST", `/invoices/${ids.main}/start`, { who: receiver, body: { recordOnly: false } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.started, true);
  assert.equal(started.body.invoice.recordOnly, false);
  assert.ok(started.body.lines.every((l) => Number.isInteger(l.rowId) && l.status === "not_counted"));
  const [event] = await events(ids.main, "receiving.started");
  assert.deepEqual(event.afterJson, { recordOnly: false, changed: true, source: "purchasing" });
});

test("count: plain messages for a bad count or a missing reason; R5-4 verify all keeps a line already counted", async () => {
  let view = (await rcv("GET", `/invoices/${ids.main}`)).body;
  const cedar = lineOf(view, CEDAR).rowId;
  const count = (body) => rcv("POST", `/invoices/${ids.main}/lines/${cedar}/count`, { who: receiver, body });
  const blank = await count({ countedQty: "" });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.error, "Enter the quantity that arrived: a whole number, 0 or more.");
  assert.equal(blank.body.field, "actualQty");
  assert.equal((await count({ countedQty: 2.5 })).status, 400);
  const noReason = await count({ countedQty: 3 });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");
  assert.equal(noReason.body.error, "The count differs from the invoice: choose a reason.");
  const ok = await count({ countedQty: 3, reason: "short_shipped" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(
    (({ status, countedQty, difference, reason }) => ({ status, countedQty, difference, reason }))(lineOf(ok.body, CEDAR)),
    { status: "counted", countedQty: 3, difference: -1, reason: "short_shipped" }
  );

  const all = await rcv("POST", `/invoices/${ids.main}/verify-all`, { who: receiver });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  view = all.body;
  assert.equal(all.body.result.verified, 2, "only the two Rose lines");
  assert.equal(lineOf(view, CEDAR).countedQty, 3, "the counted line keeps its count (R5-4)");
  assert.equal(lineOf(view, CEDAR).reason, "short_shipped");
  assert.equal(lineOf(view, ROSE, "line 1 of 2").countedQty, 2);
  const [verified] = await events(ids.main, "receiving.lines_verified_all");
  assert.equal(verified.afterJson.keptCounted, 1);
});

test("receive: a request key is required, a repeat replays instead of receiving twice, stock goes in once", async () => {
  const view = (await rcv("GET", `/invoices/${ids.main}`)).body;
  const rowIds = view.lines.map((l) => l.rowId);
  const noKey = await rcv("POST", `/invoices/${ids.main}/receive`, { who: receiver, body: { rowIds } });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.code, "request_id_required");
  const key = rid("receive");
  const first = await rcv("POST", `/invoices/${ids.main}/receive`, { who: receiver, body: { rowIds }, key });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.result.replayed, false);
  assert.equal(first.body.invoice.inboundStatus, "done");
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 3, [ROSE]: 10 });
  const repeat = await rcv("POST", `/invoices/${ids.main}/receive`, { who: receiver, body: { rowIds }, key });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.result.replayed, true);
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 3, [ROSE]: 10 }, "not twice");
  assert.equal(first.body.receipts.length, 1);
  assert.equal(first.body.receipts[0].units, 8);
  assert.ok(first.body.lines.every((l) => l.status === "received" && l.stockOnReceipt === true));
  const [event] = await events(ids.main, "receiving.invoice_rows_inbounded");
  assert.equal(event.afterJson.source, "purchasing");
  assert.equal(event.requestId, key);

  const locked = await rcv("POST", `/invoices/${ids.main}/start`, { who: receiver, body: { recordOnly: true } });
  assert.equal(locked.status, 409);
  assert.equal(locked.body.code, "record_only_locked");
  const done = await rcv("GET", "/invoices?status=done");
  assert.deepEqual(done.body.items.map((i) => [i.invoiceNumber, i.receivedLines, i.differenceLines]), [["JRF-7001", 3, 1]]);
});

test("R5-5: items found later need invoices.edit, are received without stock, and the invoice keeps adding stock", async () => {
  const items = [{ sku: AMBER, quantity: 2, unitPriceCents: 3000 }];
  const asReceiver = await rcv("POST", `/invoices/${ids.main}/items-later`, { who: receiver, body: { items }, key: rid("later") });
  assert.equal(asReceiver.status, 403);
  assert.equal(asReceiver.body.permission, "invoices.edit");
  const blank = await rcv("POST", `/invoices/${ids.main}/items-later`, { body: { items: [{ sku: " ", quantity: 1, unitPriceCents: 100 }] }, key: rid("later") });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.code, "sku_required");
  const badPrice = await rcv("POST", `/invoices/${ids.main}/items-later`, { body: { items: [{ sku: AMBER, quantity: 1, unitPriceCents: 12.5 }] }, key: rid("later") });
  assert.equal(badPrice.body.code, "bad_unit_price");
  const unknown = await rcv("POST", `/invoices/${ids.main}/items-later`, { body: { items: [{ sku: "TST-NOPE-1", quantity: 1, unitPriceCents: 100 }] }, key: rid("later") });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.error, "SKU not found: TST-NOPE-1");

  const key = rid("later");
  const added = await rcv("POST", `/invoices/${ids.main}/items-later`, { body: { items }, key });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.invoice.inboundStatus, "partial");
  assert.equal(added.body.invoice.recordOnly, false, "the invoice keeps its choice (R5-5)");
  assert.ok(added.body.invoice.reopenedAt, "reopened in the same step");
  const amber = lineOf(added.body, AMBER);
  assert.deepEqual([amber.addedLater, amber.status, amber.expectedQty], [true, "not_counted", 2]);
  assert.equal((await rcv("POST", `/invoices/${ids.main}/items-later`, { body: { items }, key })).body.result.replayed, true);
  assert.equal(lineOf((await rcv("GET", `/invoices/${ids.main}`)).body, AMBER).rowId, amber.rowId, "one line, not two");
  const [event] = await events(ids.main, "receiving.items_added_later");
  assert.equal(event.requestId, key);

  await rcv("POST", `/invoices/${ids.main}/lines/${amber.rowId}/count`, { who: receiver, body: { countedQty: 2 } });
  const received = await rcv("POST", `/invoices/${ids.main}/receive`, { who: receiver, body: { rowIds: [amber.rowId] }, key: rid("receive") });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(lineOf(received.body, AMBER).stockOnReceipt, false);
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 3, [ROSE]: 10 }, "no stock for the item added later");

  const later = await send(api, "GET", `/api/purchasing/receiving/invoices/${ids.main}/later-items`, { token: admin.token });
  assert.equal(later.body.rows[0].state, "not_in_stock");
  const addStock = await send(api, "POST", `/api/purchasing/receiving/invoices/${ids.main}/later-items/add-stock`, {
    token: admin.token,
    body: { rowIds: [amber.rowId] },
    headers: { "Idempotency-Key": rid("stock") },
  });
  assert.equal(addStock.status, 200, JSON.stringify(addStock.body));
  assert.deepEqual(await stock(), { [AMBER]: 9, [CEDAR]: 3, [ROSE]: 10 });
});

test("R5-6: differences lists received lines that differ from the invoice; values only with costs.view", async () => {
  const asAdmin = await rcv("GET", "/differences");
  assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.body));
  assert.equal(asAdmin.body.total, 1);
  const [line] = asAdmin.body.items;
  assert.deepEqual(
    [line.invoiceNumber, line.sku, line.expectedQty, line.receivedQty, line.difference, line.reason, line.differenceValueCents],
    ["JRF-7001", CEDAR, 4, 3, -1, "short_shipped", -2000]
  );
  assert.deepEqual(asAdmin.body.byReason, [{ reason: "short_shipped", lines: 1, unitsShort: 1, unitsOver: 0 }]);
  const asReceiver = await rcv("GET", "/differences", { who: receiver });
  assert.equal("differenceValueCents" in asReceiver.body.items[0], false);
  assert.equal((await rcv("GET", "/differences?reason=damaged")).body.total, 0);
  assert.equal((await rcv("GET", "/differences?from=2026-13-01")).status, 400);
  assert.equal((await rcv("GET", "/differences?reason=bogus")).status, 400);
});
