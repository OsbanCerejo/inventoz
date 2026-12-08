"use strict";

// Characterization tests (Release 5): what the Invoice Tracker does today when receiving starts, a line is counted,
// "Verify All" is pressed, the invoice is reopened and items are added later. Written against the code in production
// (52cad14) before any Release 5 change, and kept passing unchanged after the routes became clients of
// ReceivingService: until the receiving opening (scripts/purchasing/open-receiving.js) nothing changes. The two rules
// the owner changed for after the opening are pinned here as they are today and marked "before R5-4" / "before R5-5";
// test/invoiceTracker/receiving-after-r5.test.js checks the new rules. The receipt itself is pinned by
// receiving.test.js and test/purchasing/receiving.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createProduct } = require("../support/fixtures");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("./helpers");

let db;
let sequelize;
let app;
let world;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  app = await mountInvoiceTracker();
});

beforeEach(async () => {
  await reset();
  world = await setupWorld(db);
  await createProduct(db, { sku: "TST-AMBER-30", quantity: 7, itemName: "Amber Night Parfum" });
});

after(async () => {
  await app.close();
  await sequelize.close();
});

const call = (method, path, body) => app.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });

const lines = [
  { sku: "TST-ROSE-100", quantity: 3, unitPrice: 41.5 },
  { sku: "TST-ROSE-100", quantity: 1, unitPrice: 41.5 }, // same SKU and price: one receiving line of 4
  { sku: "TST-CEDAR-50", quantity: 2, unitPrice: 18.25 },
];
const received = { shipmentStatus: "received", receivedDate: "2026-11-28", itemCheckStatus: "verified" };

const create = async (overrides = {}) => {
  const res = await call("POST", "/", baseInvoice({ items: lines, ...overrides }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
};

const markReceived = async (inv, items = lines, extra = received) => {
  const res = await call("PUT", `/${inv.id}`, { ...baseInvoice({ invoiceNumber: inv.invoiceNumber, items }), ...extra, paymentStatus: "unpaid" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

/** An invoice marked received and verified, its receiving started (add to stock unless told). */
const started = async ({ recordOnly = false } = {}) => {
  const inv = await markReceived(await create());
  const review = await call("POST", `/${inv.id}/inbound-review`, { skipQuantityOnInbound: recordOnly });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  return { inv, review: review.body, bySku: Object.fromEntries(review.body.rows.map((r) => [r.sku, r])) };
};

const count = (invoiceId, rowId, actualQty, mismatchReason) =>
  call("POST", `/${invoiceId}/inbound-rows/resolve`, { rowId, actualQty, ...(mismatchReason === undefined ? {} : { mismatchReason }) });
const receive = (invoiceId, rowIds) => call("POST", `/${invoiceId}/inbound-submit`, { rowIds });

const rowsOf = async (invoiceId) =>
  (
    await sequelize.query(
      `SELECT id, sku, expectedQty, actualQty, deltaQty, resolutionStatus, resolutionType, mismatchReason, resolvedBy, inboundedQty,
              addedRetroactively
         FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId ORDER BY id`,
      { replacements: { invoiceId } }
    )
  )[0].map((r) => ({ ...r, expectedQty: Number(r.expectedQty), actualQty: r.actualQty === null ? null : Number(r.actualQty) }));
const invoiceRow = async (id) =>
  (
    await sequelize.query(
      "SELECT inboundStatus, skipQuantityOnInbound, reopenedAt, reopenedBy, inboundCompletedAt, inboundCompletedBy FROM invoiceTrackerInvoices WHERE id = :id",
      { replacements: { id } }
    )
  )[0][0];
const stockOf = async (sku) => Number((await sequelize.query("SELECT quantity FROM Products WHERE sku = :sku", { replacements: { sku } }))[0][0].quantity);

test("start: refused until the shipment is received with a date and the items are verified, with today's messages", async () => {
  const inv = await create();
  const notReceived = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(notReceived.status, 400);
  assert.equal(notReceived.body.error, "Invoice is not eligible for inbound until shipment is marked Received and Received Date is set");

  await markReceived(inv, lines, { shipmentStatus: "received", receivedDate: "2026-11-28", itemCheckStatus: "working_on_it" });
  const notVerified = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(notVerified.status, 400);
  assert.equal(notVerified.body.error, "Invoice is not eligible for inbound until Items Check status is marked Verified");

  const empty = await markReceived(await create({ items: [] }), []);
  const noItems = await call("POST", `/${empty.id}/inbound-review`, {});
  assert.equal(noItems.status, 400);
  assert.equal(noItems.body.error, "Invoice must have at least one valid item before starting inbound");

  assert.deepEqual(await call("POST", "/abc/inbound-review", {}), { status: 400, body: { error: "Invalid invoice id" } });
  assert.deepEqual(await call("POST", "/999999/inbound-review", {}), { status: 404, body: { error: "Invoice not found" } });
});

test("start: one receiving line per SKU and price; the record-only choice can change until the first line is received", async () => {
  const { inv, review, bySku } = await started({ recordOnly: true });
  assert.equal(review.invoice.skipQuantityOnInbound, true);
  assert.equal(review.invoice.inboundStatus, "pending");
  assert.deepEqual(
    review.rows.map((r) => [r.sku, r.expectedQty, r.unitPrice, r.resolutionStatus]),
    [
      ["TST-CEDAR-50", 2, 18.25, "pending"],
      ["TST-ROSE-100", 4, 41.5, "pending"],
    ]
  );
  assert.deepEqual(review.summary, {
    totalRows: 2,
    pendingRows: 2,
    resolvedRows: 0,
    inboundedRows: 0,
    mismatchRows: 0,
    totalExpectedQty: 6,
    totalResolvedQty: 0,
    totalInboundedQty: 0,
  });

  // Anything but `true` means "add to stock", and the choice can change while nothing is received.
  const changed = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(changed.body.invoice.skipQuantityOnInbound, false);
  assert.equal((await call("POST", `/${inv.id}/inbound-review`, { skipQuantityOnInbound: true })).body.invoice.skipQuantityOnInbound, true);

  // Once a line is received the choice is fixed.
  assert.equal((await count(inv.id, bySku["TST-CEDAR-50"].id, 2)).status, 200);
  assert.equal((await receive(inv.id, [bySku["TST-CEDAR-50"].id])).status, 200);
  const later = await call("POST", `/${inv.id}/inbound-review`, { skipQuantityOnInbound: false });
  assert.equal(later.status, 200);
  assert.equal(later.body.invoice.skipQuantityOnInbound, true);
  assert.equal(later.body.invoice.inboundStatus, "partial");
});

test("count: verified at the counted quantity; a difference needs one of the six reasons; today's messages", async () => {
  const { inv, bySku } = await started();
  const rose = bySku["TST-ROSE-100"];
  const cedar = bySku["TST-CEDAR-50"];

  const match = await count(inv.id, rose.id, 4);
  assert.equal(match.status, 200, JSON.stringify(match.body));
  assert.deepEqual(Object.keys(match.body).sort(), ["invoice", "rows", "summary"]);

  const noReason = await count(inv.id, cedar.id, 1);
  assert.deepEqual(noReason, { status: 400, body: { error: "Mismatch reason is required when actual quantity differs from expected" } });
  assert.equal((await count(inv.id, cedar.id, 1, "lost_in_transit")).status, 400, "only the six reasons");
  for (const bad of [-1, 1.5, "two", 100001]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await count(inv.id, cedar.id, bad, "damaged"), { status: 400, body: { error: "Actual quantity must be 0 or greater" } }, String(bad));
  }
  const short = await count(inv.id, cedar.id, 1, "short_shipped");
  assert.equal(short.status, 200);
  // Counting again replaces the count; a reason sent with a matching count is dropped.
  assert.equal((await count(inv.id, rose.id, 4, "damaged")).status, 200);
  assert.deepEqual(
    (await rowsOf(inv.id)).map((r) => [r.sku, r.actualQty, r.deltaQty, r.resolutionStatus, r.resolutionType, r.mismatchReason, r.resolvedBy]),
    [
      ["TST-CEDAR-50", 1, -1, "resolved", "mismatch", "short_shipped", world.admin.user.id],
      ["TST-ROSE-100", 4, 0, "resolved", "match", null, world.admin.user.id],
    ]
  );
  // More than invoiced, and nothing at all, are differences too.
  assert.equal((await count(inv.id, cedar.id, 0, "backordered")).status, 200);
  assert.equal((await count(inv.id, rose.id, 6, "overage")).status, 200);

  assert.deepEqual(await count(inv.id, 0, 1), { status: 400, body: { error: "Invalid invoice or row id" } });
  const other = await started();
  assert.deepEqual(await count(inv.id, other.bySku["TST-ROSE-100"].id, 4), { status: 404, body: { error: "Inbound row not found" } });
  assert.equal((await receive(inv.id, [rose.id])).status, 200);
  assert.deepEqual(await count(inv.id, rose.id, 4), { status: 409, body: { error: "This row has already been inbounded" } });
});

test("count: works without Start Inbound (the lines exist from the save), and an edit before the first receipt resets a changed line's count", async () => {
  const inv = await markReceived(await create());
  const [cedar, rose] = await rowsOf(inv.id);
  assert.equal((await count(inv.id, cedar.id, 1, "damaged")).status, 200);
  assert.equal((await count(inv.id, rose.id, 4)).status, 200);

  // "Start Inbound?" says the invoice can't be edited, but until a line is received it can, and a line whose
  // quantity changed loses its count (here Rose goes from 4 to 5; Cedar keeps its count).
  const edited = lines.map((l, i) => (i === 0 ? { ...l, quantity: 4 } : l));
  await markReceived(inv, edited);
  assert.deepEqual(
    (await rowsOf(inv.id)).map((r) => [r.sku, r.expectedQty, r.actualQty, r.resolutionStatus]),
    [
      ["TST-CEDAR-50", 2, 1, "resolved"],
      ["TST-ROSE-100", 5, null, "pending"],
    ]
  );
});

test("Verify All (before R5-4): every line not yet received goes to the invoiced quantity, a line counted with a difference too", async () => {
  const { inv, bySku } = await started();
  assert.equal((await count(inv.id, bySku["TST-ROSE-100"].id, 2, "short_shipped")).status, 200);
  const res = await call("POST", `/${inv.id}/inbound-rows/resolve-all`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(Object.keys(res.body).sort(), ["invoice", "rows", "summary"]);
  assert.deepEqual(
    (await rowsOf(inv.id)).map((r) => [r.sku, r.actualQty, r.deltaQty, r.resolutionStatus, r.resolutionType, r.mismatchReason]),
    [
      ["TST-CEDAR-50", 2, 0, "resolved", "match", null],
      ["TST-ROSE-100", 4, 0, "resolved", "match", null],
    ]
  );

  // A received line keeps what was received.
  assert.equal((await count(inv.id, bySku["TST-CEDAR-50"].id, 1, "damaged")).status, 200);
  assert.equal((await receive(inv.id, [bySku["TST-CEDAR-50"].id])).status, 200);
  assert.equal((await call("POST", `/${inv.id}/inbound-rows/resolve-all`, {})).status, 200);
  const cedar = (await rowsOf(inv.id)).find((r) => r.sku === "TST-CEDAR-50");
  assert.deepEqual([cedar.actualQty, cedar.resolutionStatus, cedar.inboundedQty], [1, "inbounded", 1]);

  const notReady = await create();
  assert.equal((await call("POST", `/${notReady.id}/inbound-rows/resolve-all`, {})).status, 400);
  assert.deepEqual(await call("POST", "/x/inbound-rows/resolve-all", {}), { status: 400, body: { error: "Invalid invoice id" } });
});

test("reopen: refused while nothing is received, for an archived invoice and an unknown one; records who and when", async () => {
  const { inv, bySku } = await started();
  assert.deepEqual(await call("POST", `/${inv.id}/reopen`, {}), {
    status: 400,
    body: { error: "Invoice is still in pending inbound state — no need to reopen" },
  });
  await count(inv.id, bySku["TST-ROSE-100"].id, 4);
  assert.equal((await receive(inv.id, [bySku["TST-ROSE-100"].id])).status, 200);

  const res = await call("POST", `/${inv.id}/reopen`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.id, inv.id, "the invoice, as GET /:id sends it");
  assert.ok(res.body.reopenedAt);
  const row = await invoiceRow(inv.id);
  assert.equal(row.reopenedBy, world.admin.user.id);
  assert.equal((await call("POST", `/${inv.id}/reopen`, {})).status, 200, "reopening again is allowed");

  assert.deepEqual(await call("POST", "/999999/reopen", {}), { status: 404, body: { error: "Invoice not found" } });
  await sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1 WHERE id = :id", { replacements: { id: inv.id } });
  assert.deepEqual(await call("POST", `/${inv.id}/reopen`, {}), { status: 400, body: { error: "Archived invoices cannot be reopened" } });
});

test("items added later: only after reopening; each becomes its own receiving line marked added later", async () => {
  const { inv, bySku } = await started();
  await count(inv.id, bySku["TST-ROSE-100"].id, 4);
  assert.equal((await receive(inv.id, [bySku["TST-ROSE-100"].id])).status, 200);
  const add = (items) => call("POST", `/${inv.id}/items/retroactive`, { items });

  assert.deepEqual(await add([{ sku: "TST-AMBER-30", quantity: 3, unitPrice: 30 }]), {
    status: 400,
    body: { error: "Invoice must be reopened before adding retroactive items" },
  });
  assert.equal((await call("POST", `/${inv.id}/reopen`, {})).status, 200);
  assert.deepEqual(await add([]), { status: 400, body: { error: "At least one valid item is required" } });
  assert.deepEqual(await add([{ sku: "TST-NOPE-1", quantity: 1, unitPrice: 1 }]), { status: 400, body: { error: "SKU not found: TST-NOPE-1" } });

  const res = await add([
    { sku: "TST-AMBER-30", quantity: 3, unitPrice: 30 },
    { sku: "TST-ROSE-100", quantity: 1, unitPrice: 41.5 }, // same SKU and price as a received line: a line of its own
  ]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.items.length, 5);
  assert.equal(res.body.items.filter((i) => i.addedRetroactively).length, 2);
  assert.deepEqual(
    (await rowsOf(inv.id)).map((r) => [r.sku, r.expectedQty, r.resolutionStatus, Number(r.addedRetroactively)]),
    [
      ["TST-CEDAR-50", 2, "pending", 0],
      ["TST-ROSE-100", 4, "inbounded", 0],
      ["TST-AMBER-30", 3, "pending", 1],
      ["TST-ROSE-100", 1, "pending", 1],
    ]
  );
  assert.equal(res.body.inboundStatus, "partial");

  // A pending invoice marked reopened by hand is refused with today's message.
  const pending = await markReceived(await create());
  await sequelize.query("UPDATE invoiceTrackerInvoices SET reopenedAt = NOW() WHERE id = :id", { replacements: { id: pending.id } });
  assert.deepEqual(await call("POST", `/${pending.id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 1, unitPrice: 30 }] }), {
    status: 400,
    body: { error: "Invoice is still pending — use the normal edit flow to add items" },
  });
});

test("items added later (before R5-5): the whole invoice becomes record-only, so its own waiting line is received without stock", async () => {
  const { inv, bySku } = await started();
  assert.equal((await invoiceRow(inv.id)).skipQuantityOnInbound, 0);
  await count(inv.id, bySku["TST-ROSE-100"].id, 4);
  assert.equal((await receive(inv.id, [bySku["TST-ROSE-100"].id])).status, 200);
  assert.equal(await stockOf("TST-ROSE-100"), 9, "5 + 4 received into stock");

  assert.equal((await call("POST", `/${inv.id}/reopen`, {})).status, 200);
  const added = await call("POST", `/${inv.id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 3, unitPrice: 30 }] });
  assert.equal(added.status, 200);
  assert.equal(added.body.skipQuantityOnInbound, true);

  const cedar = bySku["TST-CEDAR-50"];
  const amber = (await rowsOf(inv.id)).find((r) => r.sku === "TST-AMBER-30");
  await count(inv.id, cedar.id, 2);
  await count(inv.id, amber.id, 3);
  assert.equal((await receive(inv.id, [cedar.id, amber.id])).status, 200);
  assert.equal(await stockOf("TST-CEDAR-50"), 0, "the invoice's own line: no stock (the bug R5-5 fixes)");
  assert.equal(await stockOf("TST-AMBER-30"), 7, "the item added later: no stock");
  assert.equal((await invoiceRow(inv.id)).inboundStatus, "done");
});

test("items added later to a fully received invoice: back to partly received, the completion cleared until they are received", async () => {
  const { inv, review } = await started();
  for (const r of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    await count(inv.id, r.id, r.expectedQty);
  }
  assert.equal((await receive(inv.id, review.rows.map((r) => r.id))).status, 200);
  const done = await invoiceRow(inv.id);
  assert.equal(done.inboundStatus, "done");
  assert.ok(done.inboundCompletedAt);

  assert.equal((await call("POST", `/${inv.id}/reopen`, {})).status, 200);
  assert.equal((await call("POST", `/${inv.id}/items/retroactive`, { items: [{ sku: "TST-AMBER-30", quantity: 1, unitPrice: 30 }] })).status, 200);
  const after = await invoiceRow(inv.id);
  assert.deepEqual([after.inboundStatus, after.inboundCompletedAt, after.inboundCompletedBy], ["partial", null, null]);
});

test("viewing the receiving of a fully received invoice stamps its completion time again (kept as it is)", async () => {
  const { inv, review } = await started();
  for (const r of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    await count(inv.id, r.id, r.expectedQty);
  }
  assert.equal((await receive(inv.id, review.rows.map((r) => r.id))).status, 200);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET inboundCompletedAt = '2026-01-02 03:04:05' WHERE id = :id", { replacements: { id: inv.id } });
  const view = await call("POST", `/${inv.id}/inbound-review`, {});
  assert.equal(view.status, 200);
  const row = await invoiceRow(inv.id);
  assert.equal(row.inboundStatus, "done");
  assert.ok(Date.now() - new Date(row.inboundCompletedAt).getTime() < 5 * 60 * 1000, "stamped now");
  assert.equal(row.inboundCompletedBy, world.admin.user.id, "the person who completed it is kept");
});
