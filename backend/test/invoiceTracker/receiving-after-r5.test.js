"use strict";

// Release 5: the Invoice Tracker's receiving after the receiving opening (scripts/purchasing/open-receiving.js). Its
// screens and messages are unchanged (receiving-before-r5.test.js pins them); two rules change, as the owner decided
// (Dec 8):
//   R5-4 "Verify All" counts only the lines not counted yet; a line counted with a difference keeps its count.
//   R5-5 items added later are received without stock, but adding them no longer makes the whole invoice record-only:
//        the invoice's own lines keep the choice made at the start. Each line received records whether its receipt
//        added stock (stockOnReceipt), and "Add to stock" in Purchasing goes by it.
// Every step is in Purchasing's audit trail, with the screen it came from. Every name is invented.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../support/db");
const { createProduct } = require("../support/fixtures");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");
const { createPaymentMove } = require("../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../modules/purchasing/invoices/public");
const { createReceivingOpening } = require("../../modules/purchasing/receiving/public");
const { createReceivingService } = require("../../modules/purchasing/receiving/ReceivingService");
const { rid } = require("../purchasing/ledger/support/fixtures");

let db;
let sequelize;
let app;
let world;
let service;

const call = (method, path, body) => app.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });

const lines = [
  { sku: "TST-ROSE-100", quantity: 4, unitPrice: 41.5 },
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 18.25 },
];
const received = { shipmentStatus: "received", receivedDate: "2026-12-07", itemCheckStatus: "verified" };

/** An invoice marked received and verified in the Invoice Tracker, its receiving started (add to stock unless told). */
const started = async ({ recordOnly = false } = {}) => {
  const created = await call("POST", "/", baseInvoice({ items: lines }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const marked = await call("PUT", `/${created.body.id}`, { ...baseInvoice({ invoiceNumber: created.body.invoiceNumber, items: lines }), ...received, paymentStatus: "unpaid" });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const review = await call("POST", `/${created.body.id}/inbound-review`, { skipQuantityOnInbound: recordOnly });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  return { id: created.body.id, bySku: Object.fromEntries(review.body.rows.map((r) => [r.sku, r])) };
};

const count = (invoiceId, rowId, actualQty, mismatchReason) =>
  call("POST", `/${invoiceId}/inbound-rows/resolve`, { rowId, actualQty, ...(mismatchReason === undefined ? {} : { mismatchReason }) });
const receive = (invoiceId, rowIds) => call("POST", `/${invoiceId}/inbound-submit`, { rowIds });
const q = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];
const rowsOf = (invoiceId) =>
  q(
    "SELECT id, sku, expectedQty, actualQty, resolutionStatus, mismatchReason, addedRetroactively, stockOnReceipt FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId ORDER BY id",
    { invoiceId }
  ).then((rows) => rows.map((r) => ({ ...r, actualQty: r.actualQty === null ? null : Number(r.actualQty), stockOnReceipt: r.stockOnReceipt === null ? null : Number(r.stockOnReceipt) })));
const stockOf = async (sku) => Number((await q("SELECT quantity FROM Products WHERE sku = :sku", { sku }))[0].quantity);
const skipOf = async (id) => Number((await q("SELECT skipQuantityOnInbound FROM invoiceTrackerInvoices WHERE id = :id", { id }))[0].skipQuantityOnInbound);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
  world = await setupWorld(db);
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 7, itemName: "Amber Night Parfum" });
  service = createReceivingService({ sequelize });
  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R5-MOVE", reason: "payments first" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-R5-ENTRY", reason: "invoice entry first" })).applied, true);
  const opened = await createReceivingOpening({ sequelize }).apply({ approvalRef: "TEST-R5-OPEN", reason: "open receiving in the test" });
  assert.equal(opened.applied, true, JSON.stringify(opened));
});

after(async () => {
  await app.close();
  await sequelize.close();
});

test("the opening moved receiving and purchase costs to the service and checks out", async () => {
  const owners = await q("SELECT writeType, owner, stage FROM purchasingAuthority WHERE writeType IN ('receiving.stock_inbound', 'cost.acquisition') ORDER BY writeType");
  assert.deepEqual(
    owners.map((o) => [o.writeType, o.owner, o.stage]),
    [
      ["cost.acquisition", "service", "S5"],
      ["receiving.stock_inbound", "service", "S5"],
    ]
  );
  const opening = createReceivingOpening({ sequelize });
  assert.deepEqual(await opening.verify(), []);
  assert.equal((await opening.plan()).opened, true);
  assert.equal(await service.isOpen(), true);
  const [event] = await q("SELECT afterJson FROM purchasingEvents WHERE action = 'receiving.opened'");
  assert.ok(event, "the opening is in the audit trail");
});

test("the Invoice Tracker keeps receiving with its messages; each step is in the audit trail with its screen", async () => {
  const { id, bySku } = await started();
  const rose = bySku["TST-ROSE-100"];
  assert.deepEqual(await count(id, rose.id, 3), {
    status: 400,
    body: { error: "Mismatch reason is required when actual quantity differs from expected" },
  });
  assert.equal((await count(id, rose.id, 4)).status, 200);
  assert.equal((await receive(id, [rose.id])).status, 200);
  assert.equal(await stockOf("TST-ROSE-100"), 9, "5 + 4 into stock");

  const actions = (await q("SELECT action, afterJson FROM purchasingEvents WHERE invoiceId = :id AND action LIKE 'receiving.%' ORDER BY id", { id })).map((e) => ({
    action: e.action,
    after: typeof e.afterJson === "string" ? JSON.parse(e.afterJson) : e.afterJson,
  }));
  assert.deepEqual(
    actions.map((e) => [e.action, e.after.source]),
    [
      ["receiving.started", "invoice_tracker"],
      ["receiving.line_counted", "invoice_tracker"],
      ["receiving.invoice_rows_inbounded", "invoice_tracker"],
    ]
  );
  // Opening the review again doesn't record another start once receiving is under way.
  assert.equal((await call("POST", `/${id}/inbound-review`, {})).status, 200);
  assert.equal((await q("SELECT COUNT(*) AS n FROM purchasingEvents WHERE invoiceId = :id AND action = 'receiving.started'", { id }))[0].n, 1);
  assert.equal((await rowsOf(id)).find((r) => r.id === rose.id).stockOnReceipt, 1);
});

test("R5-4: Verify All counts only the lines not counted yet; a line counted with a difference keeps its count and reason", async () => {
  const { id, bySku } = await started();
  const rose = bySku["TST-ROSE-100"];
  const cedar = bySku["TST-CEDAR-50"];
  assert.equal((await count(id, rose.id, 3, "damaged")).status, 200);
  const res = await call("POST", `/${id}/inbound-rows/resolve-all`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const rows = await rowsOf(id);
  assert.deepEqual(
    rows.map((r) => [r.sku, r.actualQty, r.resolutionStatus, r.mismatchReason]),
    [
      ["TST-CEDAR-50", 2, "resolved", null],
      ["TST-ROSE-100", 3, "resolved", "damaged"],
    ]
  );
  const [ev] = await q("SELECT afterJson FROM purchasingEvents WHERE invoiceId = :id AND action = 'receiving.lines_verified_all'", { id });
  const after = typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson;
  assert.deepEqual([after.keptCounted, after.rows.map((r) => r.rowId)], [1, [cedar.id]]);
});

test("R5-5: items added later keep the invoice adding stock; its own waiting line goes into stock, the added item doesn't", async () => {
  const { id, bySku } = await started();
  const rose = bySku["TST-ROSE-100"];
  const cedar = bySku["TST-CEDAR-50"];
  const before = { rose: await stockOf("TST-ROSE-100"), cedar: await stockOf("TST-CEDAR-50"), amber: await stockOf("TST-AMBER-30") };
  await count(id, rose.id, 4);
  assert.equal((await receive(id, [rose.id])).status, 200);
  assert.equal((await call("POST", `/${id}/reopen`, {})).status, 200);
  const added = await call("POST", `/${id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 3, unitPrice: 30 }] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.skipQuantityOnInbound, false, "the invoice keeps adding stock (R5-5)");
  assert.equal(await skipOf(id), 0);

  const amber = (await rowsOf(id)).find((r) => r.sku === "TST-AMBER-30");
  await count(id, cedar.id, 2);
  await count(id, amber.id, 3);
  const res = await receive(id, [cedar.id, amber.id]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stockOf("TST-ROSE-100"), before.rose + 4);
  assert.equal(await stockOf("TST-CEDAR-50"), before.cedar + 2, "the invoice's own line: into stock");
  assert.equal(await stockOf("TST-AMBER-30"), before.amber, "the item added later: no stock");
  assert.deepEqual(
    Object.fromEntries((await rowsOf(id)).map((r) => [r.sku, [Number(r.addedRetroactively), r.stockOnReceipt]])),
    { "TST-ROSE-100": [0, 1], "TST-CEDAR-50": [0, 1], "TST-AMBER-30": [1, 0] }
  );
  const [ev] = await q("SELECT afterJson FROM purchasingEvents WHERE invoiceId = :id AND action = 'receiving.items_added_later'", { id });
  const after = typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson;
  assert.deepEqual([after.recordOnly, after.source, after.items], [false, "invoice_tracker", [{ sku: "TST-AMBER-30", quantity: 3, unitPriceCents: 3000 }]]);

  // Purchasing's "Add to stock" for the item added later: once.
  const listed = await service.laterItems(id);
  assert.deepEqual(listed.rows.map((r) => [r.sku, r.state]), [["TST-AMBER-30", "not_in_stock"]]);
  const key = rid("stock");
  const stocked = await service.addStockForLaterItems({ invoiceId: id, rowIds: [amber.id], actor: world.admin.user, requestId: key });
  assert.deepEqual(stocked.rows.map((r) => [r.sku, r.addedQty]), [["TST-AMBER-30", 3]]);
  assert.equal(await stockOf("TST-AMBER-30"), before.amber + 3);
  await assert.rejects(
    service.addStockForLaterItems({ invoiceId: id, rowIds: [amber.id], actor: world.admin.user, requestId: rid("stock") }),
    (e) => e.code === "stock_already_added"
  );
});

test("an item added later whose receipt added stock (before Release 5, on an invoice adding stock) is never added twice", async () => {
  const { id, bySku } = await started();
  const rose = bySku["TST-ROSE-100"];
  await count(id, rose.id, 4);
  await receive(id, [rose.id]);
  await call("POST", `/${id}/reopen`, {});
  await call("POST", `/${id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 1, unitPrice: 30 }] });
  const amber = (await rowsOf(id)).find((r) => r.sku === "TST-AMBER-30");
  await count(id, amber.id, 1);
  await receive(id, [amber.id]);
  // As a line received between Jul 16 and Aug 13 2026 looks: no stockOnReceipt, on an invoice that adds stock.
  await q("UPDATE invoiceTrackerInboundRows SET stockOnReceipt = NULL WHERE id = :rowId", { rowId: amber.id });
  assert.deepEqual((await service.laterItems(id)).rows.map((r) => r.state), ["stock_added_on_receipt"]);
  await assert.rejects(
    service.addStockForLaterItems({ invoiceId: id, rowIds: [amber.id], actor: world.admin.user, requestId: rid("stock") }),
    (e) => e.status === 409 && e.code === "stock_added_on_receipt" && e.message === "The stock for TST-AMBER-30 was added when it was received."
  );
});

test("a record-only invoice stays record-only: its lines and the items added later are received without stock", async () => {
  const { id, bySku } = await started({ recordOnly: true });
  const rose = bySku["TST-ROSE-100"];
  const cedar = bySku["TST-CEDAR-50"];
  const before = { rose: await stockOf("TST-ROSE-100"), cedar: await stockOf("TST-CEDAR-50"), amber: await stockOf("TST-AMBER-30") };
  await count(id, rose.id, 4);
  await receive(id, [rose.id]);
  await call("POST", `/${id}/reopen`, {});
  await call("POST", `/${id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 2, unitPrice: 30 }] });
  assert.equal(await skipOf(id), 1);
  const amber = (await rowsOf(id)).find((r) => r.sku === "TST-AMBER-30");
  await count(id, cedar.id, 2);
  await count(id, amber.id, 2);
  assert.equal((await receive(id, [cedar.id, amber.id])).status, 200);
  assert.deepEqual(
    [await stockOf("TST-ROSE-100"), await stockOf("TST-CEDAR-50"), await stockOf("TST-AMBER-30")],
    [before.rose, before.cedar, before.amber]
  );
  assert.deepEqual((await rowsOf(id)).map((r) => r.stockOnReceipt), [0, 0, 0]);
});
