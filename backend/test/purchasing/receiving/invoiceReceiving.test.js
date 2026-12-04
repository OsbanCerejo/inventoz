"use strict";

// R1.2 atomic receiving through the Invoice Tracker (addendum §15). Through the real route:
// - parity: the same scenario through the pre-R1.2 code and through the new service leaves identical rows;
// - errors: same status and message as before, and nothing written;
// - failure injection at every step: full rollback, then a clean retry;
// - idempotency (Idempotency-Key), parallel submits, a product row locked by another connection;
// - a 300-line receipt under 2 s; the stored average equals PricingService's formula on random data.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const env = require("../../support/env");
const { prepareDatabase, reset, loadModels, connect } = require("../../support/db");
const { createUser, createProduct } = require("../../support/fixtures");
const { mountReceivingApps, send, receivableInvoice, dumpTables } = require("./helpers");
const { injectFault, clearFaults, snapshot } = require("./faults");
const legacyFactory = require("./reference/legacy");

let db;
let app;
let admin;
let legacy;
let PricingService;

const ROSE = "TST-ROSE-100";
const CEDAR = "TST-CEDAR-50";
const AMBER = "TST-AMBER-30";

const LINES = [
  { sku: ROSE, quantity: 3, unitPrice: 41.5 },
  { sku: ROSE, quantity: 1, unitPrice: 41.5 }, // grouped with the line above
  { sku: CEDAR, quantity: 2, unitPrice: 18.25 },
];

const world = async () => {
  admin = await createUser(db, { role: "admin" });
  await createProduct(db, { sku: ROSE, quantity: 5, itemName: "Rose Oud Eau de Parfum" });
  await createProduct(db, { sku: CEDAR, quantity: 0, itemName: "Cedar Mist Eau de Toilette" });
  await createProduct(db, { sku: AMBER, quantity: 7, itemName: "Amber Night Parfum" });
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await mountReceivingApps();
  legacy = legacyFactory(db);
  PricingService = require("../../../Services/PricingService");
  await clearFaults(db.sequelize);
});

beforeEach(async () => {
  await reset();
  await world();
});

after(async () => {
  await clearFaults(db.sequelize);
  await app.close();
  await db.sequelize.close();
});

const submit = (invoiceId, rowIds, { key, token = admin.token } = {}) =>
  send(app, "POST", `/invoice-tracker/${invoiceId}/inbound-submit`, {
    token,
    body: { rowIds },
    headers: key ? { "Idempotency-Key": key } : {},
  });
const qty = async (sku) => Number((await db.sequelize.query("SELECT quantity FROM Products WHERE sku = ?", { replacements: [sku] }))[0][0].quantity);
const count = async (sql) => Number((await db.sequelize.query(sql))[0][0].n);
const sortedIds = (rows) => rows.map((r) => r.id);

// ---------------------------------------------------------------------------------------------------------
// Parity with the pre-R1.2 code
// ---------------------------------------------------------------------------------------------------------

const parityScenario = async ({ skipQuantityOnInbound }) => {
  await db.ProductVendorPrice.create({ sku: ROSE, vendorInvoiceNumber: "OLD-1", vendorName: "Cedar Bay Wholesale", price: 40.1, quantity: 3, isActive: true });
  await db.ProductVendorPrice.create({ sku: ROSE, vendorInvoiceNumber: "OLD-2", vendorName: "Cedar Bay Wholesale", price: 99, quantity: 0, isActive: true });
  await db.ProductVendorPrice.create({ sku: ROSE, vendorInvoiceNumber: "OLD-3", vendorName: "Cedar Bay Wholesale", price: 12, quantity: 9, isActive: false });
  const items = [
    { sku: ROSE, quantity: 3, unitPrice: 41.5 },
    { sku: ROSE, quantity: 1, unitPrice: 41.5 },
    { sku: ROSE, quantity: 2, unitPrice: 39.99 }, // same SKU, another price: its own row
    { sku: CEDAR, quantity: 2, unitPrice: 18.25 },
    { sku: AMBER, quantity: 1, unitPrice: 0 },
  ];
  return receivableInvoice(app, admin.token, {
    items,
    invoiceNumber: "PARITY-1",
    skipQuantityOnInbound,
    // CEDAR arrives short (0: the row is closed without stock, price or log); AMBER arrives over.
    actualFor: (row) => (row.sku === CEDAR ? 0 : row.sku === AMBER ? 3 : row.expectedQty),
  });
};

for (const skipQuantityOnInbound of [false, true]) {
  test(`parity: two batches write exactly the rows the pre-R1.2 code wrote (skipQuantityOnInbound=${skipQuantityOnInbound})`, async () => {
    // Old code.
    const a = await parityScenario({ skipQuantityOnInbound });
    const first = [a.rows[0].id];
    const rest = a.rows.slice(1).map((r) => r.id);
    assert.equal((await legacy.legacyInvoiceSubmit({ invoiceId: a.invoice.id, rowIds: first, user: admin.user })).status, 200);
    assert.equal((await legacy.legacyInvoiceSubmit({ invoiceId: a.invoice.id, rowIds: rest, user: admin.user })).status, 200);
    const expected = await dumpTables();

    // Same world, new code, through the route.
    await reset();
    await world();
    const b = await parityScenario({ skipQuantityOnInbound });
    assert.deepEqual(sortedIds(b.rows), sortedIds(a.rows));
    assert.equal((await submit(b.invoice.id, first)).status, 200);
    assert.equal((await submit(b.invoice.id, rest)).status, 200);
    const actual = await dumpTables();

    assert.deepEqual(actual, expected);
    // The new code also leaves an audit event per batch.
    assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'receiving.invoice_rows_inbounded'"), 2);
  });
}

test("response: same shape as the review payload plus the message, as before", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const one = await submit(invoice.id, [rows[0].id]);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.message, "Row inbounded successfully");
  const review = await send(app, "POST", `/invoice-tracker/${invoice.id}/inbound-review`, { token: admin.token, body: {} });
  assert.deepEqual(Object.keys(one.body).sort(), [...Object.keys(review.body), "message"].sort());
  assert.deepEqual(one.body.rows, review.body.rows);
  assert.deepEqual(one.body.summary, review.body.summary);
  const two = await submit(invoice.id, [rows[1].id]);
  assert.equal(two.body.message, "Row inbounded successfully");
  assert.equal(two.body.invoice.inboundStatus, "done");
  const { invoice: inv2, rows: rows2 } = await receivableInvoice(app, admin.token, { items: LINES });
  assert.equal((await submit(inv2.id, sortedIds(rows2))).body.message, "Selected rows inbounded successfully");
});

// ---------------------------------------------------------------------------------------------------------
// Errors: same answers as before, nothing written
// ---------------------------------------------------------------------------------------------------------

const ERROR_CASES = [
  ["an invalid invoice id", async () => ({ invoiceId: "abc", rowIds: [1] })],
  ["no rows selected", async ({ invoice }) => ({ invoiceId: invoice.id, rowIds: [] })],
  ["only unusable row ids", async ({ invoice }) => ({ invoiceId: invoice.id, rowIds: ["x", -1, 0] })],
  ["an unknown invoice", async () => ({ invoiceId: 999999, rowIds: [1] })],
  [
    "an archived invoice",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1 WHERE id = ?", { replacements: [invoice.id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "a shipment not received",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE invoiceTrackerInvoices SET shipmentStatus = 'shipped' WHERE id = ?", { replacements: [invoice.id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "no received date",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = NULL WHERE id = ?", { replacements: [invoice.id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "items not verified",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE invoiceTrackerInvoices SET itemCheckStatus = 'working_on_it' WHERE id = ?", { replacements: [invoice.id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "an invoice without items",
    async ({ invoice, rows }) => {
      await db.sequelize.query("DELETE FROM invoiceTrackerInvoiceItems WHERE invoiceId = ?", { replacements: [invoice.id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  ["a row of another invoice", async ({ invoice, rows }) => ({ invoiceId: invoice.id, rowIds: [rows[0].id, 999999] })],
  ["the same row twice", async ({ invoice, rows }) => ({ invoiceId: invoice.id, rowIds: [rows[0].id, rows[0].id] })],
  [
    "a row that isn't resolved",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE invoiceTrackerInboundRows SET resolutionStatus = 'pending' WHERE id = ?", { replacements: [rows[1].id] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "a product that was deactivated (second row)",
    async ({ invoice, rows }) => {
      await db.sequelize.query("UPDATE Products SET isActive = 0 WHERE sku = ?", { replacements: [ROSE] });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
  [
    "an Inbound record already under the row's key (second row)",
    async ({ invoice, rows }) => {
      await db.Inbound.create({ sku: ROSE, quantity: "1", date: new Date("2026-11-01T00:00:00Z"), compositeSku: `INVTRACK-${invoice.id}-${rows[1].id}` });
      return { invoiceId: invoice.id, rowIds: sortedIds(rows) };
    },
  ],
];

for (const [label, prepare] of ERROR_CASES) {
  test(`errors: ${label} gets the same answer as before and nothing is written`, async () => {
    const a = await receivableInvoice(app, admin.token, { items: LINES, invoiceNumber: "ERR-1" });
    const inputA = await prepare(a);
    const before = await dumpTables();
    const old = await legacy.legacyInvoiceSubmit({ ...inputA, user: admin.user });
    assert.ok(old.status >= 400, `the old code refuses it too (${JSON.stringify(old)})`);
    assert.deepEqual(await dumpTables(), before);

    await reset();
    await world();
    const b = await receivableInvoice(app, admin.token, { items: LINES, invoiceNumber: "ERR-1" });
    const inputB = await prepare(b);
    const snap = await snapshot(db.sequelize);
    const res = await submit(inputB.invoiceId, inputB.rowIds);
    assert.equal(res.status, old.status);
    assert.deepEqual(res.body, old.body);
    assert.deepEqual(await snapshot(db.sequelize), snap, "nothing written");
  });
}

// ---------------------------------------------------------------------------------------------------------
// Failure injection: a failure at any step rolls the whole receipt back
// ---------------------------------------------------------------------------------------------------------

// Rows are CEDAR (first) then ROSE (second). Where the table has a SKU, the fault hits ROSE, after CEDAR's
// Inbound, stock, row, price, average and log were written in the same transaction.
const FAULTS = [
  ["batch", {}],
  ["inbound", { onlySku: ROSE }],
  ["quantity", { onlySku: ROSE }],
  ["rowStatus", { onlySku: ROSE }],
  ["price", { onlySku: ROSE }],
  ["average", { onlySku: ROSE }],
  ["log", { when: "JSON_UNQUOTE(JSON_EXTRACT(NEW.newState, '$.sku')) = 'TST-ROSE-100'" }],
  ["invoiceStatus", {}],
  ["event", {}],
];

for (const [step, where] of FAULTS) {
  test(`failure injection: ${step} fails → error, full rollback, and a retry works`, async () => {
    const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
    const rowIds = sortedIds(rows);
    const before = await snapshot(db.sequelize);
    const remove = await injectFault(db.sequelize, step, where);
    let res;
    try {
      res = await submit(invoice.id, rowIds);
    } finally {
      await remove();
    }
    assert.equal(res.status, 500, JSON.stringify(res.body));
    assert.match(res.body.error, new RegExp(`injected fault: ${step}`));
    assert.deepEqual(await snapshot(db.sequelize), before, "nothing of the receipt is left");

    const retry = await submit(invoice.id, rowIds);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(await qty(ROSE), 9);
    assert.equal(await qty(CEDAR), 2);
    assert.equal(await count("SELECT COUNT(*) AS n FROM ProductVendorPrices"), 2);
    assert.equal(await count("SELECT COUNT(*) AS n FROM Logs WHERE type = 'invoice_tracker_inbound'"), 2);
  });
}

test("failure injection: a failure while completing the idempotent request rolls back too; the same key then works", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const before = await snapshot(db.sequelize);
  const remove = await injectFault(db.sequelize, "request");
  let res;
  try {
    res = await submit(invoice.id, sortedIds(rows), { key: "retry-after-fault-0001" });
  } finally {
    await remove();
  }
  assert.equal(res.status, 500);
  assert.deepEqual(await snapshot(db.sequelize), before);
  const again = await submit(invoice.id, sortedIds(rows), { key: "retry-after-fault-0001" });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(await qty(ROSE), 9);
});

// ---------------------------------------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------------------------------------

test("idempotency: a replayed Idempotency-Key returns success again and changes nothing", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const key = "inbound-submit-key-0001";
  const first = await submit(invoice.id, sortedIds(rows), { key });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const afterFirst = await snapshot(db.sequelize);

  // The network dropped the answer and the page retries with the same key.
  const replay = await submit(invoice.id, sortedIds(rows).reverse(), { key });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, first.body, "the employee sees the same result");
  assert.deepEqual(await snapshot(db.sequelize), afterFirst, "nothing ran twice");
  assert.equal(await qty(ROSE), 9);
  const [[request]] = await db.sequelize.query("SELECT command, status, userId FROM purchasingRequests WHERE requestId = ?", { replacements: [key] });
  assert.deepEqual(request, { command: "receiving.invoice_inbound_submit", status: "succeeded", userId: admin.user.id });

  // Without the key, the same submit is refused as before (the rows are already received).
  const plain = await submit(invoice.id, sortedIds(rows));
  assert.equal(plain.status, 400);
  assert.match(plain.body.error, /must be resolved before inbounding/);

  // The key can't be reused for other rows; a malformed key is refused.
  const { invoice: inv2, rows: rows2 } = await receivableInvoice(app, admin.token, { items: LINES });
  const reused = await submit(inv2.id, sortedIds(rows2), { key });
  assert.equal(reused.status, 409);
  assert.deepEqual(reused.body, { error: "This request id was already used for a different action." });
  const bad = await submit(inv2.id, sortedIds(rows2), { key: "bad key!" });
  assert.equal(bad.status, 400);
  assert.equal(await qty(CEDAR), 2, "neither refused request received anything");
});

test("idempotency: body.requestId works like the header", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const body = { rowIds: sortedIds(rows), requestId: "body-request-id-0001" };
  const a = await send(app, "POST", `/invoice-tracker/${invoice.id}/inbound-submit`, { token: admin.token, body });
  const b = await send(app, "POST", `/invoice-tracker/${invoice.id}/inbound-submit`, { token: admin.token, body });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(await qty(ROSE), 9);
});

// ---------------------------------------------------------------------------------------------------------
// Concurrency, with real parallel connections
// ---------------------------------------------------------------------------------------------------------

test("concurrency: two parallel submits of the same rows change stock once", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const results = await Promise.all([submit(invoice.id, sortedIds(rows)), submit(invoice.id, sortedIds(rows))]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 400], JSON.stringify(results.map((r) => r.body.error || r.body.message)));
  assert.match(results.find((r) => r.status === 400).body.error, /must be resolved before inbounding/);
  assert.equal(await qty(ROSE), 9);
  assert.equal(await qty(CEDAR), 2);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Inbounds"), 2);
  assert.equal(await count("SELECT COUNT(*) AS n FROM invoiceTrackerInboundBatches"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ProductVendorPrices"), 2);
});

test("concurrency: a double click with the same key runs once; both get the success answer", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const key = "double-click-key-0001";
  const results = await Promise.all([submit(invoice.id, sortedIds(rows), { key }), submit(invoice.id, sortedIds(rows), { key })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200], JSON.stringify(results.map((r) => r.body.error)));
  assert.equal(await qty(ROSE), 9);
  assert.equal(await count("SELECT COUNT(*) AS n FROM invoiceTrackerInboundBatches"), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'receiving.invoice_rows_inbounded'"), 1);
});

test("concurrency: six invoices sharing products, received in parallel: no deadlock, no lost update", async () => {
  const invoices = [];
  for (let i = 0; i < 6; i += 1) {
    // Rows in both SKU orders: some invoices list AMBER first, others ROSE first.
    const items = i % 2
      ? [{ sku: AMBER, quantity: 1 + i, unitPrice: 10 + i }, { sku: ROSE, quantity: 2, unitPrice: 40 + i }, { sku: CEDAR, quantity: 1, unitPrice: 18 }]
      : [{ sku: ROSE, quantity: 2, unitPrice: 40 + i }, { sku: CEDAR, quantity: 1, unitPrice: 18 }, { sku: AMBER, quantity: 1 + i, unitPrice: 10 + i }];
    // eslint-disable-next-line no-await-in-loop
    invoices.push(await receivableInvoice(app, admin.token, { items }));
  }
  const results = await Promise.all(invoices.map(({ invoice, rows }) => submit(invoice.id, sortedIds(rows))));
  assert.deepEqual(results.map((r) => r.status), invoices.map(() => 200), JSON.stringify(results.map((r) => r.body.error)));
  assert.equal(await qty(ROSE), 5 + 6 * 2);
  assert.equal(await qty(CEDAR), 6);
  assert.equal(await qty(AMBER), 7 + [1, 2, 3, 4, 5, 6].reduce((s, n) => s + n, 0));
  for (const sku of [ROSE, CEDAR, AMBER]) {
    // eslint-disable-next-line no-await-in-loop
    const [[p]] = await db.sequelize.query("SELECT averagePrice FROM Products WHERE sku = ?", { replacements: [sku] });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(Number(p.averagePrice), await PricingService.getAveragePriceForSku(sku), `average of ${sku}`);
  }
});

test("concurrency: a receipt waits for another connection's product lock, then applies on top of its change", async () => {
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items: LINES });
  const other = await connect(env.database);
  let settled = false;
  let pending;
  try {
    await other.query("START TRANSACTION");
    await other.query("SELECT quantity FROM Products WHERE sku = ? FOR UPDATE", [ROSE]);
    await other.query("UPDATE Products SET quantity = '4' WHERE sku = ?", [ROSE]); // a sale, not committed yet

    const started = Date.now();
    pending = submit(invoice.id, sortedIds(rows)).then((res) => {
      settled = true;
      return { res, waited: Date.now() - started };
    });
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(settled, false, "the receipt waits for the lock");
    assert.equal(await qty(ROSE), 5, "and has changed nothing yet");
    await other.query("COMMIT");
  } finally {
    if (!settled) await other.query("ROLLBACK").catch(() => {});
    await other.end();
  }
  const { res, waited } = await pending;
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(waited >= 800, `waited ${waited} ms`);
  assert.equal(await qty(ROSE), 8, "4 after the sale + 4 received: no lost update");
  assert.equal(await qty(CEDAR), 2);
});

// ---------------------------------------------------------------------------------------------------------
// Scale and cost
// ---------------------------------------------------------------------------------------------------------

test("a 300-line receipt commits in under 2 seconds", async () => {
  const skus = Array.from({ length: 300 }, (_, i) => `TST-BULK-${String(i).padStart(3, "0")}`);
  await db.Products.bulkCreate(
    skus.map((sku, i) => ({ sku, brand: "Test Brand", itemName: `Bulk ${i}`, sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: i % 7 }))
  );
  const items = skus.map((sku, i) => ({ sku, quantity: 1 + (i % 5), unitPrice: 5 + (i % 50) + 0.25 }));
  const { invoice, rows } = await receivableInvoice(app, admin.token, { items });
  assert.equal(rows.length, 300);

  const started = Date.now();
  const res = await submit(invoice.id, sortedIds(rows));
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  console.log(`300-line receipt: ${elapsed} ms through the route (receipt + review payload)`);
  assert.ok(elapsed < 2000, `took ${elapsed} ms`);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Inbounds"), 300);
  assert.equal(await count("SELECT COUNT(*) AS n FROM ProductVendorPrices"), 300);
  assert.equal(await count("SELECT COUNT(*) AS n FROM Logs WHERE type = 'invoice_tracker_inbound'"), 300);
  assert.equal(await qty("TST-BULK-299"), (299 % 7) + 1 + (299 % 5));
});

test("cost: on random receipts the stored average equals PricingService's formula to the cent", async () => {
  let seed = 20261204;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const skus = Array.from({ length: 12 }, (_, i) => `TST-RND-${i}`);
  await db.Products.bulkCreate(skus.map((sku) => ({ sku, brand: "Test Brand", itemName: sku, sizeOz: "1", sizeMl: "30", category: "Fragrance", quantity: 0 })));
  // Earlier price history: random prices and quantities (0 counts as 1), some inactive.
  for (const sku of skus) {
    const n = Math.floor(rand() * 4);
    for (let k = 0; k < n; k += 1) {
      // eslint-disable-next-line no-await-in-loop
      await db.ProductVendorPrice.create({
        sku,
        vendorInvoiceNumber: `HIST-${k}`,
        price: (Math.floor(rand() * 20000) / 100).toFixed(2),
        quantity: Math.floor(rand() * 6),
        isActive: rand() > 0.2,
      });
    }
  }
  for (let r = 0; r < 4; r += 1) {
    const items = skus
      .filter(() => rand() > 0.3)
      .map((sku) => ({ sku, quantity: 1 + Math.floor(rand() * 9), unitPrice: Number((Math.floor(rand() * 20000) / 100).toFixed(2)) }));
    // Two price points of one SKU in the same receipt.
    items.push({ sku: skus[0], quantity: 1, unitPrice: 0.01 }, { sku: skus[0], quantity: 1, unitPrice: 0.02 });
    // eslint-disable-next-line no-await-in-loop
    const { invoice, rows } = await receivableInvoice(app, admin.token, { items, actualFor: (row) => Math.max(0, row.expectedQty - Math.floor(rand() * 2)) });
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await submit(invoice.id, sortedIds(rows))).status, 200);
  }
  // Every SKU that received something has its average recomputed by the receipt.
  const [received] = await db.sequelize.query("SELECT DISTINCT sku FROM ProductVendorPrices WHERE inboundCompositeSku IS NOT NULL");
  assert.ok(received.length >= 8, `${received.length} SKUs received`);
  for (const { sku } of received) {
    // eslint-disable-next-line no-await-in-loop
    const [[p]] = await db.sequelize.query("SELECT averagePrice FROM Products WHERE sku = ?", { replacements: [sku] });
    // eslint-disable-next-line no-await-in-loop
    const expected = await PricingService.getAveragePriceForSku(sku);
    assert.equal(Number(p.averagePrice), expected, sku);
  }
});
