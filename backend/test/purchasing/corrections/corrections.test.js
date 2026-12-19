"use strict";

// Release 5.3: Corrections, fixing a line entered under the wrong SKU (decisions SC-1 to SC-6, owner Dec 9), through the
// real routes (/api/purchasing/corrections):
//   SC-1 its own area, off until turned on;  SC-2 admins only (no other audience, the role checked on every request);
//   SC-3 received lines, and lines not received yet on an invoice whose lines are locked;
//   SC-4 the wrong product may go below zero only when the admin confirms it;
//   SC-5 old invoices included, even while old data is hidden;  SC-6 a reason every time; undone by correcting back.
// Invoices are entered in the Invoice Tracker and received in Purchasing, as employees do. Every name is invented.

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
const { createFeatureFlagService } = require("../../../modules/purchasing/flags/featureFlagService");
const openReceiving = require("../../../scripts/purchasing/open-receiving");
const migration = require("../../../migrations/20261209_purchasing_130_corrections");
const { mountReceivingApps, send } = require("../receiving/helpers");
const { rid, rowsOf } = require("../ledger/support/fixtures");

const RED = "TST-MUG-RED";
const BLUE = "TST-MUG-BLUE";
const GREEN = "TST-MUG-GREEN";
const TEAL = "TST-MUG-TEAL";
const PINK = "TST-MUG-PINK";
const GREY = "TST-MUG-GREY";
const OLD = "TST-MUG-RETIRED";
const SKUS = [RED, BLUE, GREEN, TEAL, PINK, GREY, OLD];

let db;
let sequelize;
let itApp;
let api;
let admin;
let clerk; // can receive and see costs, but isn't an admin
const ids = {};

const it = (method, path, body) => send(itApp, method, `/invoice-tracker${path}`, { token: admin.token, body });
const call = (method, path, { who = admin, body, key } = {}) =>
  send(api, method, `/api/purchasing${path}`, { token: who.token, body, headers: key ? { "Idempotency-Key": key } : {} });
const fix = (method, path, opts) => call(method, `/corrections${path}`, opts);
const rcv = (method, path, opts) => call(method, `/receiving${path}`, opts);

const stock = async () =>
  Object.fromEntries((await rowsOf(sequelize, "SELECT sku, quantity FROM Products WHERE sku IN (:skus)", { skus: SKUS })).map((p) => [p.sku, Number(p.quantity)]));
const averages = async () =>
  Object.fromEntries(
    (await rowsOf(sequelize, "SELECT sku, averagePrice FROM Products WHERE sku IN (:skus)", { skus: SKUS })).map((p) => [
      p.sku,
      p.averagePrice === null ? null : Number(p.averagePrice),
    ])
  );
const count = async (table, where = "1 = 1", replacements = {}) =>
  Number((await rowsOf(sequelize, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, replacements))[0].n);

/** Every row a correction may touch for one invoice, and the test products. */
const snapshot = async (invoiceId) => ({
  items: await rowsOf(sequelize, "SELECT id, sku, unitPrice, quantity, addedRetroactively FROM invoiceTrackerInvoiceItems WHERE invoiceId = :invoiceId ORDER BY id", {
    invoiceId,
  }),
  rows: await rowsOf(
    sequelize,
    `SELECT id, sku, unitPrice, expectedQty, actualQty, resolutionStatus, inboundedQty, inboundCompositeSku, stockOnReceipt, stockAddedQty, batchId
       FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId ORDER BY id`,
    { invoiceId }
  ),
  inbounds: await rowsOf(sequelize, "SELECT compositeSku, sku, quantity FROM Inbounds WHERE compositeSku LIKE :k ORDER BY compositeSku", { k: `INVTRACK-${invoiceId}-%` }),
  prices: await rowsOf(sequelize, "SELECT id, sku, price, quantity, isActive FROM ProductVendorPrices WHERE inboundCompositeSku LIKE :k ORDER BY id", {
    k: `INVTRACK-${invoiceId}-%`,
  }),
  products: await rowsOf(sequelize, "SELECT sku, quantity, averagePrice FROM Products WHERE sku IN (:skus) ORDER BY sku", { skus: SKUS }),
});

const enter = async (invoiceNumber, items) => {
  const created = await it(
    "POST",
    "",
    baseInvoice({ invoiceNumber, vendorName: "Larkspur Ceramics", items, shipmentStatus: "received", receivedDate: "2026-12-07", itemCheckStatus: "verified" })
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.id;
};

/** Starts receiving (unless started), counts the chosen lines as invoiced and receives them. */
const receive = async (invoiceId, { skus = null, recordOnly = false } = {}) => {
  let view = (await rcv("GET", `/invoices/${invoiceId}`)).body;
  if (!view.started) {
    const started = await rcv("POST", `/invoices/${invoiceId}/start`, { body: { recordOnly } });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    view = started.body;
  }
  const lines = view.lines.filter((l) => l.status !== "received" && (!skus || skus.includes(l.sku)));
  for (const l of lines) {
    // eslint-disable-next-line no-await-in-loop
    const counted = await rcv("POST", `/invoices/${invoiceId}/lines/${l.rowId}/count`, { body: { countedQty: l.expectedQty } });
    assert.equal(counted.status, 200, JSON.stringify(counted.body));
  }
  const received = await rcv("POST", `/invoices/${invoiceId}/receive`, { body: { rowIds: lines.map((l) => l.rowId) }, key: rid("receive") });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  return received.body;
};

const linesOf = async (invoiceId) => {
  const res = await fix("GET", `/invoices/${invoiceId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const lineBySku = (view, sku) => view.lines.find((l) => l.sku === sku);
const correct = (invoiceId, line, sku, extra = {}) =>
  fix("POST", "", { body: { invoiceId, rowId: line.rowId, fromSku: line.sku, sku, reason: "Entered under the wrong SKU", ...extra }, key: rid("fix") });

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  itApp = await mountReceivingApps();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  admin = await createUser(db, { role: "admin" });
  clerk = await createUser(db, { role: "listing" });
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: clerk.user.id, keys: ["receiving.receive", "costs.view", "payments.view", "invoices.edit"] } }
  );
  PermissionService.clearUserCache(clerk.user.id);

  await createProduct(db, { sku: RED, quantity: 20, itemName: "Red Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: BLUE, quantity: 3, itemName: "Blue Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: GREEN, quantity: 0, itemName: "Green Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: TEAL, quantity: 0, itemName: "Teal Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: PINK, quantity: 0, itemName: "Pink Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: GREY, quantity: 0, itemName: "Grey Mug 12oz", brand: "Larkspur" });
  await createProduct(db, { sku: OLD, quantity: 0, itemName: "Retired Mug", brand: "Larkspur" });
  await sequelize.query("UPDATE Products SET isActive = 0 WHERE sku = :sku", { replacements: { sku: OLD } });
  // Earlier purchases: Red at $4 and Blue at $6, ten each, so the averages show what a correction moves.
  for (const [sku, price] of [
    [RED, 4],
    [BLUE, 6],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt)
       VALUES (:sku, 'EARLIER-1', 'Larkspur Ceramics', :price, 10, 1, NOW(), NOW())`,
      { replacements: { sku, price } }
    );
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query("UPDATE Products SET averagePrice = :price WHERE sku = :sku", { replacements: { sku, price } });
  }

  ids.main = await enter("LKC-1001", [
    { sku: RED, quantity: 10, unitPrice: 5 },
    { sku: TEAL, quantity: 2, unitPrice: 7 },
  ]);
  ids.partial = await enter("LKC-1002", [
    { sku: TEAL, quantity: 1, unitPrice: 7 },
    { sku: GREEN, quantity: 4, unitPrice: 8 },
  ]);
  ids.negative = await enter("LKC-1003", [{ sku: PINK, quantity: 10, unitPrice: 5 }]);
  ids.recordOnly = await enter("LKC-1004", [{ sku: GREY, quantity: 3, unitPrice: 9 }]);
  ids.pending = await enter("LKC-1005", [{ sku: GREY, quantity: 1, unitPrice: 9 }]);
  ids.legacy = await enter("LKC-1006", [{ sku: GREY, quantity: 2, unitPrice: 9 }]);
  ids.twin = await enter("LKC-1007", [{ sku: GREY, quantity: 1, unitPrice: 9 }]);
  ids.archived = await enter("LKC-1008", [{ sku: GREY, quantity: 1, unitPrice: 9 }]);
  ids.old = await enter("LKC-1009", [{ sku: GREY, quantity: 1, unitPrice: 9 }]);
  ids.later = await enter("LKC-1010", [{ sku: GREY, quantity: 1, unitPrice: 9 }]);
});

after(async () => {
  await itApp.close();
  await api.close();
  await sequelize.close();
});

test("SC-1, SC-2: the area is off at first; it can only ever be for admins; anyone else is refused", async () => {
  assert.equal((await fix("GET", "/invoices?q=LKC")).status, 404, "off: not found, even for an admin");
  const permitted = await call("PUT", "/settings/flags/corrections", { body: { mode: "write", audience: "permitted", reason: "try to open it to everyone" } });
  assert.equal(permitted.status, 400);
  assert.equal(permitted.body.code, "admins_only_area");
  const named = await call("PUT", "/settings/flags/corrections", { body: { mode: "write", audience: "named", namedUserIds: [clerk.user.id], reason: "one clerk" } });
  assert.equal(named.body.code, "admins_only_area");
  for (const area of ["receiving", "invoices", "payments"]) {
    // eslint-disable-next-line no-await-in-loop
    const on = await call("PUT", `/settings/flags/${area}`, { body: { mode: "write", audience: "permitted", reason: "areas the corrections tests use" } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  }
  const on = await call("PUT", "/settings/flags/corrections", { body: { mode: "write", audience: "admins", reason: "corrections for the tests" } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal((await fix("GET", "/invoices?q=LKC")).status, 200);
  assert.equal((await fix("GET", "/invoices?q=LKC", { who: clerk })).status, 404, "not in the audience");

  // Even if the stored audience were changed behind the screen's back, a non-admin is refused.
  await sequelize.query("UPDATE purchasingFeatureFlags SET audience = 'permitted' WHERE area = 'corrections'");
  const flags = createFeatureFlagService({ sequelize });
  assert.equal((await flags.evaluate(clerk.user, "corrections", "read")).allowed, false);
  assert.equal((await flags.evaluate(admin.user, "corrections", "write")).allowed, true);
  assert.equal((await flags.evaluate(clerk.user, "receiving", "read")).allowed, true, "other areas are unchanged");
  await sequelize.query("UPDATE purchasingFeatureFlags SET audience = 'admins' WHERE area = 'corrections'");
});

test("before receiving is opened in Purchasing, a correction is refused and nothing is written", async () => {
  const res = await fix("POST", "/preview", { body: { invoiceId: ids.main, rowId: 1, sku: BLUE } });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "receiving_not_open");

  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R53-MOVE", reason: "payments first" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R53-ENTRY", reason: "invoice entry first" })).applied, true);
  const opened = await openReceiving.run({ argv: ["--apply", "--approval", "TEST-R53-OPEN", "--reason", "open receiving for the corrections tests"], sequelize, print: () => {} });
  assert.equal(opened.exitCode, 0);

  await receive(ids.main);
  await receive(ids.partial, { skus: [TEAL] });
  await receive(ids.negative);
  await receive(ids.recordOnly, { recordOnly: true });
  await receive(ids.legacy);
  await receive(ids.twin);
  await receive(ids.archived);
  await receive(ids.old);
  await receive(ids.later);
  assert.deepEqual(await stock(), { [RED]: 30, [BLUE]: 3, [GREEN]: 0, [TEAL]: 3, [PINK]: 10, [GREY]: 6, [OLD]: 0 });
  assert.equal((await averages())[RED], 4.5, "Red: ten at $4 and ten at $5");
});

test("finding an invoice: by its number (and vendor); archived invoices are left out; lines say what can be corrected", async () => {
  const found = await fix("GET", "/invoices?q=LKC-100");
  assert.deepEqual(found.body.invoices.map((i) => i.invoiceNumber).sort(), ["LKC-1001", "LKC-1002", "LKC-1003", "LKC-1004", "LKC-1005", "LKC-1006", "LKC-1007", "LKC-1008", "LKC-1009"]);
  const main = found.body.invoices.find((i) => i.invoiceId === ids.main);
  assert.deepEqual([main.lineCount, main.receivedCount, main.inboundStatus], [2, 2, "done"]);
  const byVendor = await fix("GET", `/invoices?q=1001&vendorId=${main.vendorId}`);
  assert.deepEqual(byVendor.body.invoices.map((i) => i.invoiceNumber), ["LKC-1001"]);
  assert.equal((await fix("GET", "/invoices?q=%25")).body.invoices.length, 0, "a % is searched for, not a wildcard");
  assert.deepEqual((await fix("GET", "/invoices")).body.invoices, []);

  const view = await linesOf(ids.main);
  assert.equal(view.invoice.locked, true);
  const red = lineBySku(view, RED);
  assert.deepEqual(
    [red.productName, red.unitPriceCents, red.expectedQty, red.receivedQty, red.status, red.stockQty, red.correctable, red.whyNot],
    ["Larkspur Red Mug 12oz", 500, 10, 10, "received", 10, true, null]
  );

  // Nothing received yet: Edit invoice still changes its lines.
  await rcv("POST", `/invoices/${ids.pending}/start`, { body: { recordOnly: false } });
  const pending = await linesOf(ids.pending);
  assert.equal(pending.invoice.locked, false);
  assert.match(pending.note, /Edit invoice/);
  assert.equal(pending.lines[0].correctable, false);
  const refused = await correct(ids.pending, pending.lines[0], BLUE);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "use_edit_invoice");

  await sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1 WHERE id = :id", { replacements: { id: ids.archived } });
  assert.equal((await fix("GET", "/invoices?q=LKC-1008")).body.invoices.length, 0);
  const archived = await fix("GET", `/invoices/${ids.archived}`);
  assert.equal(archived.status, 409);
  assert.equal(archived.body.code, "invoice_archived");
  assert.equal((await fix("GET", "/invoices/999999")).status, 404);
});

test("the preview shows what would change and keeps nothing", async () => {
  const view = await linesOf(ids.main);
  const red = lineBySku(view, RED);
  const before = await snapshot(ids.main);
  const counts = [await count("Logs"), await count("purchasingEvents"), await count("purchasingRequests")];

  const preview = await fix("POST", "/preview", { body: { invoiceId: ids.main, rowId: red.rowId, fromSku: RED, sku: "tst-mug-blue" } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.toSku, BLUE, "the product's own spelling");
  assert.equal(preview.body.toProductName, "Larkspur Blue Mug 12oz");
  assert.equal(preview.body.stockMoved, 10);
  assert.deepEqual(preview.body.products, [
    { role: "wrong", sku: RED, stockBefore: 30, stockAfter: 20, averageBefore: 4.5, averageAfter: 4 },
    { role: "right", sku: BLUE, stockBefore: 3, stockAfter: 13, averageBefore: 6, averageAfter: 5.5 },
  ]);
  assert.deepEqual(preview.body.records, { invoiceLines: 1, receivingLines: 1, stockIn: 1, priceHistory: 1 });
  assert.equal(preview.body.negative, null);

  assert.deepEqual(await snapshot(ids.main), before, "nothing kept");
  assert.deepEqual([await count("Logs"), await count("purchasingEvents"), await count("purchasingRequests")], counts);
});

test("refusals: no reason, no request key, the same SKU, an unknown or deactivated SKU, a line changed since", async () => {
  const red = lineBySku(await linesOf(ids.main), RED);
  const before = await snapshot(ids.main);
  const cases = [
    [await correct(ids.main, red, BLUE, { reason: "no" }), 400, "reason_required"],
    [await fix("POST", "", { body: { invoiceId: ids.main, rowId: red.rowId, sku: BLUE, reason: "Entered under the wrong SKU" } }), 400, "request_id_required"],
    [await correct(ids.main, red, " tst-mug-red "), 400, "nothing_changed"],
    [await correct(ids.main, red, "TST-NO-SUCH-MUG"), 404, "product_not_found"],
    [await correct(ids.main, red, OLD), 409, "product_inactive"],
    [await correct(ids.main, { ...red, sku: GREEN }, BLUE), 409, "line_changed"],
    [await correct(ids.main, { ...red, rowId: 999999 }, BLUE), 404, "line_not_found"],
    [await correct(ids.main, red, ""), 400, "sku_required"],
  ];
  cases.forEach(([res, status, code], i) => {
    assert.equal(res.status, status, `case ${i}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code, `case ${i}`);
  });
  assert.deepEqual(await snapshot(ids.main), before, "nothing changed");
  const notAdmin = await fix("POST", "", { who: clerk, body: { invoiceId: ids.main, rowId: red.rowId, sku: BLUE, reason: "Entered under the wrong SKU" }, key: rid("fix") });
  assert.equal(notAdmin.status, 404);
});

test("a received line: every record moves to the right SKU, stock and averages follow, the money doesn't change", async () => {
  const red = lineBySku(await linesOf(ids.main), RED);
  ids.mainBefore = await snapshot(ids.main);
  const ledgerBefore = (await call("GET", `/invoices/${ids.main}`)).body;
  assert.ok(Number.isInteger(ledgerBefore.totalCents) && ledgerBefore.totalCents === 6400, JSON.stringify(ledgerBefore).slice(0, 300));
  const key = rid("fix");
  const res = await fix("POST", "", { body: { invoiceId: ids.main, rowId: red.rowId, fromSku: RED, sku: BLUE, reason: "Vendor shipped blue mugs; entered as red" }, key });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.replayed, false);
  assert.deepEqual([res.body.fromSku, res.body.toSku, res.body.stockMoved], [RED, BLUE, 10]);

  const after = await snapshot(ids.main);
  assert.deepEqual(after.items.map((i) => i.sku), [BLUE, TEAL]);
  assert.equal(after.rows.find((r) => Number(r.id) === red.rowId).sku, BLUE);
  // The line's name is built from its product, as the Invoice Tracker builds it, so it follows the SKU.
  const names = await rowsOf(
    sequelize,
    `SELECT 'item' AS kind, itemName FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id AND sku = :sku
     UNION ALL SELECT 'row', itemName FROM invoiceTrackerInboundRows WHERE id = :rowId`,
    { id: ids.main, sku: BLUE, rowId: red.rowId }
  );
  assert.deepEqual(names.map((n) => n.itemName), ["Larkspur Blue Mug 12oz 3.4 oz", "Larkspur Blue Mug 12oz 3.4 oz"]);
  const keyOf = `INVTRACK-${ids.main}-${red.rowId}`;
  assert.equal(after.inbounds.find((r) => r.compositeSku === keyOf).sku, BLUE);
  assert.deepEqual(
    after.prices.map((p) => [p.sku, Number(p.price), Number(p.quantity)]),
    [
      [BLUE, 5, 10],
      [TEAL, 7, 2],
    ]
  );
  assert.deepEqual((await stock())[RED], 20);
  assert.deepEqual((await stock())[BLUE], 13);
  assert.deepEqual([(await averages())[RED], (await averages())[BLUE]], [4, 5.5]);

  // The receipt itself, the count and who received it stay.
  const row = after.rows.find((r) => Number(r.id) === red.rowId);
  assert.deepEqual([row.resolutionStatus, Number(row.inboundedQty), Number(row.stockOnReceipt)], ["inbounded", 10, 1]);
  // The money: total, schedule and what is open are the same.
  const ledgerAfter = (await call("GET", `/invoices/${ids.main}`)).body;
  assert.deepEqual(
    [ledgerAfter.totalCents, ledgerAfter.scheduledCents, ledgerAfter.openCents],
    [ledgerBefore.totalCents, ledgerBefore.scheduledCents, ledgerBefore.openCents]
  );
  // Receiving shows the new SKU.
  const receiving = (await rcv("GET", `/invoices/${ids.main}`)).body;
  assert.deepEqual(receiving.lines.map((l) => l.sku).sort(), [BLUE, TEAL]);

  // History: one log row and one event, with the reason.
  const [log] = await rowsOf(sequelize, "SELECT type, action, entityType, entityId, changes, metaData FROM Logs WHERE type = 'purchasing_correction' ORDER BY id DESC LIMIT 1");
  assert.deepEqual([log.action, log.entityType, log.entityId], ["sku_corrected", "inbound", keyOf]);
  const meta = typeof log.metaData === "string" ? JSON.parse(log.metaData) : log.metaData;
  assert.equal(meta.reason, "Vendor shipped blue mugs; entered as red");
  const [event] = await rowsOf(sequelize, "SELECT userId, requestId, reason, afterJson FROM purchasingEvents WHERE action = 'correction.sku_corrected' ORDER BY id DESC LIMIT 1");
  assert.deepEqual([Number(event.userId), event.requestId, event.reason], [admin.user.id, key, "Vendor shipped blue mugs; entered as red"]);

  // A repeat of the same request replays instead of moving the stock twice.
  const again = await fix("POST", "", { body: { invoiceId: ids.main, rowId: red.rowId, fromSku: RED, sku: BLUE, reason: "Vendor shipped blue mugs; entered as red" }, key });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.deepEqual([(await stock())[RED], (await stock())[BLUE]], [20, 13]);

  const recent = await fix("GET", "/recent");
  assert.deepEqual(
    (({ invoiceNumber, fromSku, toSku, receivedQty, stockMoved, reason }) => ({ invoiceNumber, fromSku, toSku, receivedQty, stockMoved, reason }))(recent.body.corrections[0]),
    { invoiceNumber: "LKC-1001", fromSku: RED, toSku: BLUE, receivedQty: 10, stockMoved: 10, reason: "Vendor shipped blue mugs; entered as red" }
  );
  assert.ok(recent.body.corrections[0].userName);
});

test("SC-6: correcting it back returns every record, the stock and the averages to where they were", async () => {
  const blue = lineBySku(await linesOf(ids.main), BLUE);
  const res = await correct(ids.main, blue, RED, { reason: "It was red after all" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const now = await snapshot(ids.main);
  assert.deepEqual(now.items.map((i) => i.sku), [RED, TEAL]);
  assert.deepEqual(now.inbounds.map((r) => r.sku), [RED, TEAL]);
  assert.deepEqual(now.prices.map((p) => p.sku), [RED, TEAL]);
  assert.deepEqual([(await stock())[RED], (await stock())[BLUE]], [30, 3]);
  assert.deepEqual([(await averages())[RED], (await averages())[BLUE]], [4.5, 6]);
  assert.deepEqual(now, ids.mainBefore, "every row exactly as before the first correction");
  assert.equal((await fix("GET", `/recent?invoiceId=${ids.main}`)).body.corrections.length, 2, "both stay in the list");
});

test("the averages shown are the ones the products have saved, even one out of date; the correction recomputes them", async () => {
  await sequelize.query("UPDATE Products SET averagePrice = 6.25 WHERE sku = :sku", { replacements: { sku: BLUE } });
  const red = lineBySku(await linesOf(ids.main), RED);
  const preview = await fix("POST", "/preview", { body: { invoiceId: ids.main, rowId: red.rowId, fromSku: RED, sku: BLUE } });
  assert.deepEqual(
    preview.body.products.map((p) => [p.sku, p.averageBefore, p.averageAfter]),
    [
      [RED, 4.5, 4],
      [BLUE, 6.25, 5.5],
    ]
  );
  assert.equal((await averages())[BLUE], 6.25, "the preview keeps nothing");
  await sequelize.query("UPDATE Products SET averagePrice = 6 WHERE sku = :sku", { replacements: { sku: BLUE } });
});

test("SC-4: the wrong product short of stock is corrected only once the admin confirms it", async () => {
  await sequelize.query("UPDATE Products SET quantity = 4 WHERE sku = :sku", { replacements: { sku: PINK } }); // six were sold
  const pink = lineBySku(await linesOf(ids.negative), PINK);
  const preview = await fix("POST", "/preview", { body: { invoiceId: ids.negative, rowId: pink.rowId, sku: GREEN } });
  assert.deepEqual(preview.body.negative, { sku: PINK, before: 4, after: -6 });
  const refused = await correct(ids.negative, pink, GREEN);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "negative_stock");
  assert.deepEqual(refused.body.negative, { sku: PINK, before: 4, after: -6 });
  assert.equal((await stock())[PINK], 4, "nothing moved");
  const confirmed = await correct(ids.negative, pink, GREEN, { allowNegative: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual([(await stock())[PINK], (await stock())[GREEN]], [-6, 10]);
  const [event] = await rowsOf(sequelize, "SELECT afterJson FROM purchasingEvents WHERE action = 'correction.sku_corrected' ORDER BY id DESC LIMIT 1");
  assert.equal((typeof event.afterJson === "string" ? JSON.parse(event.afterJson) : event.afterJson).negativeConfirmed, true);
});

test("SC-3: a line not received yet on a locked invoice: only its SKU changes; receiving it then fills the right product", async () => {
  const view = await linesOf(ids.partial);
  assert.equal(view.invoice.locked, true);
  const green = lineBySku(view, GREEN);
  assert.deepEqual([green.status, green.receivedQty, green.stockQty, green.correctable], ["not_counted", null, 0, true]);
  const stockBefore = await stock();
  const res = await correct(ids.partial, green, PINK);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.records, { invoiceLines: 1, receivingLines: 1, stockIn: 0, priceHistory: 0 });
  assert.equal(res.body.stockMoved, 0);
  assert.deepEqual(await stock(), stockBefore, "no stock moved");
  await receive(ids.partial, { skus: [PINK] });
  assert.equal((await stock())[PINK], stockBefore[PINK] + 4);
  assert.equal((await stock())[GREEN], stockBefore[GREEN]);
});

test("a record-only invoice: the records move, stock doesn't", async () => {
  const grey = lineBySku(await linesOf(ids.recordOnly), GREY);
  assert.equal(grey.stockQty, 0);
  const stockBefore = await stock();
  const res = await correct(ids.recordOnly, grey, TEAL);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.records, { invoiceLines: 1, receivingLines: 1, stockIn: 1, priceHistory: 1 });
  assert.deepEqual(await stock(), stockBefore);
  assert.equal((await snapshot(ids.recordOnly)).inbounds[0].sku, TEAL);
});

test("items added later: received without stock they move no stock; once their stock is added, that stock moves", async () => {
  const added = await rcv("POST", `/invoices/${ids.later}/items-later`, { body: { items: [{ sku: GREEN, quantity: 2, unitPriceCents: 900 }] }, key: rid("later") });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  await receive(ids.later, { skus: [GREEN] });
  let view = await linesOf(ids.later);
  let green = view.lines.find((l) => l.sku === GREEN && l.addedLater);
  assert.equal(green.stockQty, 0);
  const s0 = await stock();
  const first = await correct(ids.later, green, TEAL);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.stockMoved, 0);
  assert.deepEqual(await stock(), s0);

  const teal = (await linesOf(ids.later)).lines.find((l) => l.sku === TEAL && l.addedLater);
  const stockAdded = await rcv("POST", `/invoices/${ids.later}/later-items/add-stock`, { body: { rowIds: [teal.rowId] }, key: rid("stock") });
  assert.equal(stockAdded.status, 200, JSON.stringify(stockAdded.body));
  assert.equal((await stock())[TEAL], s0[TEAL] + 2);
  view = await linesOf(ids.later);
  green = view.lines.find((l) => l.sku === TEAL && l.addedLater);
  assert.equal(green.stockQty, 2);
  const back = await correct(ids.later, green, GREEN);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.stockMoved, 2);
  assert.deepEqual([(await stock())[TEAL], (await stock())[GREEN]], [s0[TEAL], s0[GREEN] + 2]);
  const items = await rowsOf(sequelize, "SELECT sku, addedRetroactively FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id ORDER BY id", { id: ids.later });
  assert.deepEqual(items.map((i) => [i.sku, Number(i.addedRetroactively)]), [
    [GREY, 0],
    [GREEN, 1],
  ]);
});

test("lines received in the Invoice Tracker before Purchasing: stock moves as the invoice's choice says; one case can't be told", async () => {
  await sequelize.query("UPDATE invoiceTrackerInboundRows SET stockOnReceipt = NULL WHERE invoiceId = :id", { replacements: { id: ids.legacy } });
  let grey = lineBySku(await linesOf(ids.legacy), GREY);
  assert.deepEqual([grey.stockQty, grey.correctable], [2, true], "an invoice that adds stock: the received quantity went in");

  // Reopened and record-only now: whether its own lines went in with stock can't be told.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET skipQuantityOnInbound = 1, reopenedAt = NOW() WHERE id = :id", { replacements: { id: ids.legacy } });
  grey = lineBySku(await linesOf(ids.legacy), GREY);
  assert.deepEqual([grey.stockQty, grey.correctable], [null, false]);
  assert.match(grey.whyNot, /can't be told/);
  assert.equal(grey.whyNotCode, "stock_unknown");
  const refused = await correct(ids.legacy, grey, TEAL);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "stock_unknown");

  // Record-only from the start (never reopened): nothing went in.
  await sequelize.query("UPDATE invoiceTrackerInvoices SET reopenedAt = NULL WHERE id = :id", { replacements: { id: ids.legacy } });
  grey = lineBySku(await linesOf(ids.legacy), GREY);
  assert.deepEqual([grey.stockQty, grey.correctable], [0, true]);
});

test("a line that can't be told apart from another is refused, not guessed", async () => {
  await sequelize.query(
    `INSERT INTO invoiceTrackerInboundRows (invoiceId, sku, itemName, unitPrice, expectedQty, actualQty, resolutionStatus, createdAt, updatedAt)
     SELECT invoiceId, sku, itemName, unitPrice, expectedQty, actualQty, 'resolved', NOW(), NOW() FROM invoiceTrackerInboundRows WHERE invoiceId = :id`,
    { replacements: { id: ids.twin } }
  );
  const view = await linesOf(ids.twin);
  assert.equal(view.lines.length, 2);
  view.lines.forEach((l) => assert.equal(l.correctable, false));
  const refused = await correct(ids.twin, view.lines[0], TEAL);
  assert.equal(refused.body.code, "line_ambiguous");
});

test("SC-5: an invoice entered before the old-data cut-off is found and corrected, even while old data is hidden", async () => {
  await sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = '2026-11-20 10:00:00', orderDate = '2026-11-18' WHERE id = :id", {
    replacements: { id: ids.old },
  });
  const hide = await call("PUT", "/settings/old-data", { body: { show: false, reason: "hide old data for the test" } });
  assert.equal(hide.status, 200, JSON.stringify(hide.body));
  const found = await fix("GET", "/invoices?q=LKC-1009");
  assert.deepEqual(found.body.invoices.map((i) => i.invoiceNumber), ["LKC-1009"]);
  const grey = lineBySku(await linesOf(ids.old), GREY);
  const res = await correct(ids.old, grey, TEAL);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const show = await call("PUT", "/settings/old-data", { body: { show: true, reason: "show old data again" } });
  assert.equal(show.status, 200);
});

test("migration 130: adds the flag row once; its undo refuses while the area is on", async () => {
  const qi = sequelize.getQueryInterface();
  await migration.up(qi);
  assert.equal(await count("purchasingFeatureFlags", "area = 'corrections'"), 1);
  await assert.rejects(() => migration.down(qi), /Turn it off/);
});
