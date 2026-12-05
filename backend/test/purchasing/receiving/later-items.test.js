"use strict";

// Decision R2-5 (owner, Dec 4): "give an option to add the inventory for newly added sku". Items added later to an
// old invoice (the Invoice Tracker's retroactive items button) are received without stock, as before: the invoice
// becomes record-only. Once received, Purchasing can add their stock, once per row, through the receiving service,
// with the permission employees receive with (invoiceTracker.edit).
//
// Through the real routes: the invoice is entered, received, reopened and given items added later in the Invoice
// Tracker; their stock is added through /api/purchasing/receiving. Every name is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser, createProduct } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountReceivingApps, send, receivableInvoice } = require("./helpers");
const { BACKFILL_ADDED_LATER } = require("../../../migrations/20261205_purchasing_070_total_review_and_late_stock");
const { rid, one, count, rowsOf } = require("../ledger/support/fixtures");

const ROSE = "TST-ROSE-100";
const CEDAR = "TST-CEDAR-50";
const AMBER = "TST-AMBER-30";

let db;
let sequelize;
let itApp;
let api;
let admin;
let clerk; // can see the invoice page, can't receive
let receiver; // can see it and receive, not an admin
let invoiceId;
const rows = {};

const it = (method, path, body) => send(itApp, method, `/invoice-tracker${path}`, { token: admin.token, body });
const later = (who = admin) => send(api, "GET", `/api/purchasing/receiving/invoices/${invoiceId}/later-items`, { token: who.token });
const addStock = (rowIds, { who = receiver, key = rid("stock") } = {}) =>
  send(api, "POST", `/api/purchasing/receiving/invoices/${invoiceId}/later-items/add-stock`, {
    token: who.token,
    body: { rowIds },
    headers: key ? { "Idempotency-Key": key } : {},
  });
const stock = async () =>
  Object.fromEntries(
    (await rowsOf(sequelize, "SELECT sku, quantity FROM Products WHERE sku IN (:skus) ORDER BY sku", { skus: [ROSE, CEDAR, AMBER] })).map((p) => [p.sku, Number(p.quantity)])
  );
const rowState = () =>
  rowsOf(
    sequelize,
    "SELECT id, sku, addedRetroactively, resolutionStatus, inboundedQty, stockAddedQty, stockAddedAt IS NOT NULL AS stockAdded, stockAddedBy FROM invoiceTrackerInboundRows WHERE invoiceId = :id ORDER BY id",
    { id: invoiceId }
  );
const grant = async (user, keys) => {
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: user.user.id, keys } }
  );
  PermissionService.clearUserCache(user.user.id);
};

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
  await grant(receiver, ["payments.view", "invoiceTracker.edit"]);
  await createProduct(db, { sku: ROSE, quantity: 5, itemName: "Rose Oud Eau de Parfum" });
  await createProduct(db, { sku: CEDAR, quantity: 0, itemName: "Cedar Mist Eau de Toilette" });
  await createProduct(db, { sku: AMBER, quantity: 7, itemName: "Amber Night Parfum" });
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments')");

  // An invoice received the usual way (stock added): 4 Rose.
  const { invoice, rows: received } = await receivableInvoice(itApp, admin.token, { items: [{ sku: ROSE, quantity: 4, unitPrice: 41.5 }], invoiceNumber: "LATE-6001" });
  invoiceId = invoice.id;
  rows.original = received[0].id;
  const submitted = await it("POST", `/${invoiceId}/inbound-submit`, { rowIds: [rows.original] });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));

  // Reopened, and items it had that weren't entered: 2 Cedar, 1 more Rose at the same price, 3 Amber.
  assert.equal((await it("POST", `/${invoiceId}/reopen`)).status, 200);
  const added = await it("POST", `/${invoiceId}/items/retroactive`, {
    items: [
      { sku: CEDAR, itemName: "Cedar Mist Eau de Toilette", quantity: 2, unitPrice: 18.25 },
      { sku: ROSE, itemName: "Rose Oud Eau de Parfum", quantity: 1, unitPrice: 41.5 },
      { sku: AMBER, itemName: "Amber Night Parfum", quantity: 3, unitPrice: 30 },
    ],
  });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const all = await rowState();
  rows.cedar = all.find((r) => r.sku === CEDAR).id;
  rows.rose = all.find((r) => r.sku === ROSE && r.id !== rows.original).id;
  rows.amber = all.find((r) => r.sku === AMBER).id;
});

after(async () => {
  await itApp.close();
  await api.close();
  await sequelize.close();
});

test("the rows the retroactive button makes are marked as added later; the original row is not", async () => {
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 9 });
  const state = await rowState();
  // The button makes one row per SKU and price, in SKU order: Amber, Cedar, Rose.
  assert.deepEqual(
    state.map((r) => [r.id, Number(r.addedRetroactively)]),
    [
      [rows.original, 0],
      [rows.amber, 1],
      [rows.cedar, 1],
      [rows.rose, 1],
    ]
  );

  const res = await later();
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.recordOnly, true);
  assert.deepEqual(
    res.body.rows.map((r) => [r.sku, r.expectedQty, r.state, r.unitPriceCents, r.stockNow]),
    [
      [AMBER, 3, "waiting", 3000, 7],
      [CEDAR, 2, "waiting", 1825, 0],
      [ROSE, 1, "waiting", 4150, 9],
    ]
  );
  // Without the costs permission the unit prices are left out.
  const asClerk = await later(clerk);
  assert.equal(asClerk.status, 200);
  assert.equal(asClerk.body.rows[0].unitPriceCents, undefined);
});

test("the migration marks rows made before it, exactly those (matched to their items)", async () => {
  await sequelize.query("UPDATE invoiceTrackerInboundRows SET addedRetroactively = 0 WHERE invoiceId = :id", { replacements: { id: invoiceId } });
  await sequelize.query(BACKFILL_ADDED_LATER);
  const marked = (await rowState()).filter((r) => Number(r.addedRetroactively) === 1).map((r) => r.id);
  // Not the original Rose row, though it has the same SKU and price and was made in the same second here.
  assert.deepEqual(marked, [rows.amber, rows.cedar, rows.rose]);
});

test("before they are received their stock can't be added", async () => {
  const res = await addStock([rows.cedar]);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(res.body.code, "not_received");
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 9 });
});

test("received in the Invoice Tracker as before: Inbound records and prices, no stock", async () => {
  const review = await it("POST", `/${invoiceId}/inbound-review`, {});
  assert.equal(review.status, 200, JSON.stringify(review.body));
  for (const id of [rows.cedar, rows.rose, rows.amber]) {
    const row = review.body.rows.find((r) => r.id === id);
    // eslint-disable-next-line no-await-in-loop
    const resolved = await it("POST", `/${invoiceId}/inbound-rows/resolve`, { rowId: id, actualQty: row.expectedQty });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  }
  const submitted = await it("POST", `/${invoiceId}/inbound-submit`, { rowIds: [rows.cedar, rows.rose, rows.amber] });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 9 });
  assert.equal(await count(sequelize, "Inbounds", "compositeSku LIKE :p", { p: `INVTRACK-${invoiceId}-%` }), 4);

  const res = await later();
  assert.deepEqual(
    res.body.rows.map((r) => [r.sku, r.state, r.receivedQty]),
    [
      [AMBER, "not_in_stock", 3],
      [CEDAR, "not_in_stock", 2],
      [ROSE, "not_in_stock", 1],
    ]
  );
});

test("refused: without the receiving permission, a row that wasn't added later, no request id", async () => {
  const denied = await addStock([rows.cedar], { who: clerk });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.permission, "invoiceTracker.edit");
  const original = await addStock([rows.original]);
  assert.equal(original.status, 409, JSON.stringify(original.body));
  assert.equal(original.body.code, "not_added_later");
  const noKey = await addStock([rows.cedar], { key: null });
  assert.equal(noKey.status, 400, JSON.stringify(noKey.body));
  assert.equal(noKey.body.code, "request_id_required");
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 9 });
});

test("all or nothing: one product that can't take stock leaves every row as it was", async () => {
  await sequelize.query("UPDATE Products SET isActive = false WHERE sku = :sku", { replacements: { sku: AMBER } });
  const before = await rowState();
  const logs = await count(sequelize, "Logs");
  const res = await addStock([rows.rose, rows.amber]);
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.code, "product_not_found");
  assert.deepEqual(await rowState(), before);
  assert.equal(await count(sequelize, "Logs"), logs);
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 9 });
  await sequelize.query("UPDATE Products SET isActive = true WHERE sku = :sku", { replacements: { sku: AMBER } });
});

test("added: stock goes up by what was received, once, with a log row per item and one audit event", async () => {
  const key = rid("stock");
  const res = await addStock([rows.cedar, rows.rose], { key });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(
    res.body.rows.map((r) => [r.sku, r.addedQty, r.stockBefore, r.stockAfter]),
    [
      [CEDAR, 2, 0, 2],
      [ROSE, 1, 9, 10],
    ]
  );
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 2, [ROSE]: 10 });
  const state = await rowState();
  const cedar = state.find((r) => r.id === rows.cedar);
  assert.equal(cedar.stockAddedQty, 2);
  assert.equal(Number(cedar.stockAdded), 1);
  assert.equal(cedar.stockAddedBy, receiver.user.id);
  assert.equal(Number(state.find((r) => r.id === rows.amber).stockAdded), 0);

  const logs = await rowsOf(sequelize, "SELECT entityId, previousState, newState FROM Logs WHERE action = 'stock_added' ORDER BY id");
  assert.equal(logs.length, 2);
  assert.equal(logs[0].entityId, `INVTRACK-${invoiceId}-${rows.cedar}`);
  const event = await one(sequelize, "SELECT afterJson, requestId FROM purchasingEvents WHERE action = 'receiving.later_items_stock_added'");
  assert.equal(event.requestId, key);

  // The same request again replays without adding anything; a new one is refused.
  const again = await addStock([rows.cedar, rows.rose], { key });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  const twice = await addStock([rows.cedar]);
  assert.equal(twice.status, 409, JSON.stringify(twice.body));
  assert.equal(twice.body.code, "stock_already_added");
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 2, [ROSE]: 10 });

  const view = await later();
  assert.deepEqual(
    view.body.rows.map((r) => [r.sku, r.state, r.stockAddedQty, r.stockNow]),
    [
      [AMBER, "not_in_stock", null, 7],
      [CEDAR, "stock_added", 2, 2],
      [ROSE, "stock_added", 1, 10],
    ]
  );
  assert.ok(view.body.rows[1].stockAddedByName);
});
