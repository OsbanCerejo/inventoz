"use strict";

// Corrections of the quantity and the price of an invoice line (owner, Dec 19; docs/purchasing/build/
// CORRECTIONS-QTY-PRICE.md), through the real routes (/api/purchasing/corrections):
// - typed wrong (100 for 10): the line, its receipt, the stock, the price history and the average cost end up exactly as
//   if it had been entered right; counted wrong: only what was received changes, the bill stays;
// - stock moves only by the difference, and not at all when the admin says it was already fixed by hand;
// - payments never move: an unpaid invoice's amount follows its new total, a paid one stays paid unless the admin says a
//   higher total is owed, and a typed bill total decides what is owed whatever the items add up to;
// - refused: two lines that couldn't be told apart, a quantity received on a line not received, a missing reason.
// Every name and amount is invented.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser, createProduct } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const { baseInvoice } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createLedger } = require("../../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../../modules/purchasing/invoices/public");
const { spreadQuantity } = require("../../../modules/purchasing/corrections/CorrectionService");
const openReceiving = require("../../../scripts/purchasing/open-receiving");
const { mountReceivingApps, send } = require("../receiving/helpers");
const { rid, rowsOf } = require("../ledger/support/fixtures");

const VENDOR = "Larkspur Ceramics";
const LIMITED = "Harbor Glassworks"; // has a credit limit
const SKUS = ["RED", "BLUE", "GREEN", "TEAL", "PINK", "GREY", "SAND", "PLUM", "MINT", "ROSE", "ONYX", "JADE", "AQUA", "RUBY", "OPAL"].map((c) => `TST-CUP-${c}`);
const [RED, BLUE, GREEN, TEAL, PINK, GREY, SAND, PLUM, MINT, ROSE, ONYX, JADE, AQUA, RUBY, OPAL] = SKUS;

let db;
let sequelize;
let itApp;
let api;
let admin;
let ledger;
const ids = {};

const call = (method, path, { body, key } = {}) =>
  send(api, method, `/api/purchasing${path}`, { token: admin.token, body, headers: key ? { "Idempotency-Key": key } : {} });
const ok = async (promise, status = 200) => {
  const res = await promise;
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body;
};
const fix = (method, path, opts) => call(method, `/corrections${path}`, opts);
const rcv = (method, path, opts) => call(method, `/receiving${path}`, opts);
const sql = (text, replacements = {}) => rowsOf(sequelize, text, replacements);

const product = async (sku) => {
  const [p] = await sql("SELECT quantity, averagePrice FROM Products WHERE sku = :sku", { sku });
  return { stock: Number(p.quantity), average: p.averagePrice === null ? null : Number(p.averagePrice) };
};
/** Everything recorded for one line, without ids and keys, to compare two lines. */
const recordsOf = async (invoiceId, sku) => {
  const [row] = await sql(
    `SELECT id, unitPrice, expectedQty, actualQty, deltaQty, resolutionStatus, resolutionType, mismatchReason, inboundedQty, stockOnReceipt, stockAddedQty, inboundCompositeSku
       FROM invoiceTrackerInboundRows WHERE invoiceId = :invoiceId AND sku = :sku`,
    { invoiceId, sku }
  );
  const key = row.inboundCompositeSku;
  const { id, inboundCompositeSku, ...line } = row;
  return {
    items: await sql("SELECT unitPrice, quantity FROM invoiceTrackerInvoiceItems WHERE invoiceId = :invoiceId AND sku = :sku ORDER BY id", { invoiceId, sku }),
    row: { ...line, hasKey: key === `INVTRACK-${invoiceId}-${id}` },
    inbound: await sql("SELECT sku = :sku AS mine, quantity, date, vendorName FROM Inbounds WHERE compositeSku = :key", { key, sku }),
    prices: await sql("SELECT sku = :sku AS mine, price, quantity, isActive, vendorName FROM ProductVendorPrices WHERE inboundCompositeSku = :key", { key, sku }),
  };
};
const moneyOf = async (invoiceId) => {
  const d = await ok(call("GET", `/invoices/${invoiceId}`));
  return { total: d.totalCents, scheduled: d.scheduledCents, open: d.openCents, applied: d.appliedCents, kept: d.keptCents, asks: d.needsResync, status: d.status };
};

const enterOld = async (invoiceNumber, items, extra = {}) => {
  const body = baseInvoice({ invoiceNumber, vendorName: VENDOR, items, shipmentStatus: "received", receivedDate: "2026-12-07", itemCheckStatus: "verified", ...extra });
  const created = await send(itApp, "POST", "/invoice-tracker", { token: admin.token, body });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.id;
};
/** Starts receiving, counts each line (as invoiced, or as `counts[sku]` = [quantity, reason]) and receives `skus` (or all). */
const receive = async (invoiceId, { counts = {}, skus = null, recordOnly = false } = {}) => {
  const { lines } = await ok(rcv("POST", `/invoices/${invoiceId}/start`, { body: { recordOnly } }));
  for (const l of lines) {
    const [countedQty, reason] = counts[l.sku] || [l.expectedQty, null];
    // eslint-disable-next-line no-await-in-loop
    await ok(rcv("POST", `/invoices/${invoiceId}/lines/${l.rowId}/count`, { body: { countedQty, reason } }));
  }
  const rowIds = lines.filter((l) => !skus || skus.includes(l.sku)).map((l) => l.rowId);
  return ok(rcv("POST", `/invoices/${invoiceId}/receive`, { body: { rowIds }, key: rid("receive") }));
};
const lineOf = async (invoiceId, sku) => (await ok(fix("GET", `/invoices/${invoiceId}`))).lines.find((l) => l.sku === sku);
/** The body the page sends: the line as it was shown, and what should change. */
const bodyOf = (invoiceId, line, change) => ({
  invoiceId,
  rowId: line.rowId,
  fromSku: line.sku,
  fromInvoiceQty: line.expectedQty,
  fromReceivedQty: line.receivedQty,
  fromUnitPriceCents: line.unitPriceCents,
  ...change,
});
const preview = async (invoiceId, sku, change) => fix("POST", "/preview", { body: bodyOf(invoiceId, await lineOf(invoiceId, sku), change) });
const correct = async (invoiceId, sku, change, reason = "Typed wrong when the invoice was entered") =>
  fix("POST", "", { body: { ...bodyOf(invoiceId, await lineOf(invoiceId, sku), change), reason }, key: rid("fix") });
/** A refusal, in the preview and in the correction, with nothing changed by either. */
const refused = async (invoiceId, sku, change, status, code) => {
  const before = JSON.stringify([await recordsOf(invoiceId, sku), await product(sku), await moneyOf(invoiceId)]);
  for (const res of [await preview(invoiceId, sku, change), await correct(invoiceId, sku, change)]) {
    assert.equal(res.status, status, JSON.stringify(res.body));
    assert.equal(res.body.code, code, JSON.stringify(res.body));
  }
  assert.equal(JSON.stringify([await recordsOf(invoiceId, sku), await product(sku), await moneyOf(invoiceId)]), before, "nothing changed");
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  itApp = await mountReceivingApps();
  api = await startApp((a) => {
    a.use("/api/purchasing", require("../../../modules/purchasing").router);
    a.use("/products", require("../../../routes/Products"));
  });
  ledger = createLedger({ sequelize });
  admin = await createUser(db, { role: "admin" });
  for (const sku of SKUS) {
    // eslint-disable-next-line no-await-in-loop
    await createProduct(db, { sku, quantity: 20, itemName: `Cup ${sku.slice(8)}`, brand: "Larkspur" });
    // Ten bought earlier at $4, so the average shows what a correction moves.
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES (:sku, 'EARLIER', :vendor, 4, 10, 1, NOW(), NOW())`,
      { replacements: { sku, vendor: VENDOR } }
    );
  }
  for (const area of ["receiving", "invoices", "payments", "corrections", "vendors"]) {
    // eslint-disable-next-line no-await-in-loop
    await ok(call("PUT", `/settings/flags/${area}`, { body: { mode: "write", audience: area === "corrections" ? "admins" : "permitted", reason: "the corrections tests" } }));
  }

  // Entered in the Invoice Tracker before the payment move, as most received invoices were: no typed bill total.
  ids.wrong = await enterOld("QP-1001", [{ sku: RED, quantity: 100, unitPrice: 6 }, { sku: BLUE, quantity: 10, unitPrice: 6 }]);
  ids.counted = await enterOld("QP-1002", [{ sku: GREEN, quantity: 10, unitPrice: 6 }]);
  ids.paid = await enterOld("QP-1003", [{ sku: TEAL, quantity: 10, unitPrice: 6 }], { paymentStatus: "paid", paymentDate: "2026-12-08" });
  ids.part = await enterOld("QP-1004", [{ sku: PINK, quantity: 10, unitPrice: 6 }]);
  ids.split = await enterOld("QP-1005", [{ sku: GREY, quantity: 3, unitPrice: 6 }, { sku: GREY, quantity: 2, unitPrice: 6 }]);
  ids.none = await enterOld("QP-1006", [{ sku: SAND, quantity: 5, unitPrice: 6 }, { sku: PLUM, quantity: 5, unitPrice: 6 }]);
  ids.locked = await enterOld("QP-1007", [{ sku: MINT, quantity: 5, unitPrice: 6 }, { sku: ROSE, quantity: 5, unitPrice: 6 }]);
  ids.record = await enterOld("QP-1008", [{ sku: ONYX, quantity: 5, unitPrice: 6 }]);
  ids.twins = await enterOld("QP-1009", [{ sku: JADE, quantity: 5, unitPrice: 6 }, { sku: JADE, quantity: 5, unitPrice: 7 }]);
  ids.undecided = await enterOld("QP-1010", [{ sku: OPAL, quantity: 5, unitPrice: 6 }], { paymentStatus: "paid", paymentDate: "2026-12-08" });
  ids.first = await enterOld("QP-2001", [{ sku: AQUA, quantity: 10, unitPrice: 10 }], { vendorName: LIMITED, orderDate: "2026-11-10" });
  ids.second = await enterOld("QP-2002", [{ sku: RUBY, quantity: 10, unitPrice: 10 }], { vendorName: LIMITED, orderDate: "2026-11-20" });

  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-QP-MOVE", reason: "payments first" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "TEST-QP-ENTRY", reason: "invoice entry first" })).applied, true);
  const opened = await openReceiving.run({ argv: ["--apply", "--approval", "TEST-QP-OPEN", "--reason", "open receiving for the tests"], sequelize, print: () => {} });
  assert.equal(opened.exitCode, 0);

  await receive(ids.wrong);
  await receive(ids.counted);
  await receive(ids.paid);
  await receive(ids.part);
  await receive(ids.split);
  await receive(ids.none, { counts: { [PLUM]: [0, "short_shipped"] } });
  await receive(ids.locked, { skus: [MINT] });
  await receive(ids.record, { recordOnly: true });
  await receive(ids.twins);
  await receive(ids.undecided);
  await receive(ids.first);
  await receive(ids.second);
});

after(async () => {
  await itApp.close();
  await api.close();
  await sequelize.close();
});

test("typed 100 for 10: correcting the bill and what was received leaves everything as if it had been entered right", async () => {
  assert.deepEqual(await product(RED), { stock: 120, average: 5.82 });
  const change = { invoiceQty: 10, receivedQty: 10 };
  const shown = (await preview(ids.wrong, RED, change)).body;
  assert.deepEqual(shown.changed, ["invoiceQty", "receivedQty"]);
  assert.deepEqual(shown.products, [{ role: "same", sku: RED, stockBefore: 120, stockAfter: 30, averageBefore: 5.82, averageAfter: 5 }]);
  assert.deepEqual(shown.stockChanges, [{ sku: RED, change: -90 }]);
  assert.deepEqual([shown.money.outcome, shown.money.totalCents, shown.money.openCents], ["follows", { before: 66000, after: 12000 }, { before: 66000, after: 12000 }]);
  assert.deepEqual(shown.handChanges, { count: 0, changes: [] });
  assert.equal((await product(RED)).stock, 120, "the preview keeps nothing");
  assert.equal((await moneyOf(ids.wrong)).open, 66000);

  const res = await ok(correct(ids.wrong, RED, change));
  const { handChanges, ...previewed } = shown;
  const { replayed, ...done } = res;
  assert.equal(replayed, false);
  assert.deepEqual(done, previewed, "the correction did exactly what the preview showed");
  // Blue was entered right from the start, for the same quantity and price.
  assert.deepEqual(await recordsOf(ids.wrong, RED), await recordsOf(ids.wrong, BLUE));
  assert.deepEqual(await product(RED), await product(BLUE));
  assert.deepEqual(await moneyOf(ids.wrong), { total: 12000, scheduled: 12000, open: 12000, applied: 0, kept: 0, asks: false, status: "unpaid" });
  const [projected] = await sql("SELECT paymentStatus, partialPaymentAmount FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.wrong });
  assert.equal(projected.paymentStatus, "unpaid");

  const [recent] = (await ok(fix("GET", `/recent?invoiceId=${ids.wrong}`))).corrections;
  assert.deepEqual(recent.changes, [
    { field: "invoiceQty", from: 100, to: 10 },
    { field: "receivedQty", from: 100, to: 10 },
  ]);
  assert.deepEqual([recent.stockChanges, recent.stockLeftAlone, recent.fromSku, recent.toSku], [[{ sku: RED, change: -90 }], false, RED, RED]);
  const [log] = await sql("SELECT action, changes, previousState, newState FROM Logs WHERE type = 'purchasing_correction' ORDER BY id DESC LIMIT 1");
  const parsed = (v) => (typeof v === "string" ? JSON.parse(v) : v);
  assert.equal(log.action, "line_corrected");
  assert.deepEqual(parsed(log.changes), { invoiceQty: { from: 100, to: 10 }, receivedQty: { from: 100, to: 10 } });
  assert.deepEqual([parsed(log.previousState).stock, parsed(log.newState).stock], [{ [RED]: 120 }, { [RED]: 30 }]);
});

test("counted wrong (10 for 8): only the receipt changes, a reason is needed, and the bill is still owed in full", async () => {
  await refused(ids.counted, GREEN, { receivedQty: 8 }, 400, "difference_reason_required");
  await refused(ids.counted, GREEN, { receivedQty: 8, differenceReason: "lost" }, 400, "bad_difference_reason");
  const before = await moneyOf(ids.counted);
  const res = await ok(correct(ids.counted, GREEN, { receivedQty: 8, differenceReason: "counting_error" }));
  assert.equal(res.money, null, "nothing about the bill changed");
  const now = await recordsOf(ids.counted, GREEN);
  assert.deepEqual(
    [now.items[0].quantity, now.row.expectedQty, now.row.actualQty, now.row.inboundedQty, now.row.deltaQty, now.row.resolutionType, now.row.mismatchReason],
    [10, 10, 8, 8, -2, "mismatch", "counting_error"]
  );
  assert.deepEqual([now.inbound[0].quantity, Number(now.prices[0].quantity)], ["8", 8]);
  assert.equal((await product(GREEN)).stock, 28);
  assert.deepEqual(await moneyOf(ids.counted), before);
  const differences = await ok(rcv("GET", "/differences"));
  assert.match(JSON.stringify(differences), new RegExp(GREEN), "listed with the differences in Receiving");

  // Correcting it back: a match again, with no reason left.
  await ok(correct(ids.counted, GREEN, { receivedQty: 10 }));
  const back = await recordsOf(ids.counted, GREEN);
  assert.deepEqual([back.row.resolutionType, back.row.mismatchReason, back.row.deltaQty, back.inbound[0].quantity], ["match", null, 0, "10"]);
  assert.equal((await product(GREEN)).stock, 30);
});

test("the stock was already fixed by hand: the preview says so, and the admin can leave the stock alone", async () => {
  // Someone saw 30 on the shelf count and took the two missing ones off on the product's page.
  await ok(send(api, "PUT", "/products", { token: admin.token, body: { sku: GREEN, quantity: 28, expectedQuantity: 30 } }));
  await ok(send(api, "PUT", "/products", { token: admin.token, body: { sku: GREEN, notes: "Counted today" } }));
  assert.equal((await product(GREEN)).stock, 28);

  const change = { receivedQty: 8, differenceReason: "counting_error", changeStock: false };
  const shown = (await preview(ids.counted, GREEN, change)).body;
  assert.equal(shown.handChanges.count, 1, "only the change of the quantity");
  assert.deepEqual([shown.handChanges.changes[0].sku, shown.handChanges.changes[0].before, shown.handChanges.changes[0].after], [GREEN, 30, 28]);
  assert.ok(shown.handChanges.changes[0].userName);
  assert.deepEqual([shown.stockLeftAlone, shown.stockChanges, shown.products[0].stockBefore, shown.products[0].stockAfter], [true, [{ sku: GREEN, change: -2 }], 28, 28]);
  await ok(correct(ids.counted, GREEN, change));
  assert.equal((await product(GREEN)).stock, 28, "not taken off twice");
  assert.equal((await recordsOf(ids.counted, GREEN)).inbound[0].quantity, "8");
  const [recent] = (await ok(fix("GET", `/recent?invoiceId=${ids.counted}`))).corrections;
  assert.deepEqual([recent.stockLeftAlone, recent.stockChanges], [true, []]);
});

test("a wrong price: the line, the price history and the average follow; stock doesn't move; an unpaid invoice owes the new total", async () => {
  const before = await product(BLUE);
  const res = await ok(correct(ids.wrong, BLUE, { unitPriceCents: 650 }));
  assert.deepEqual([res.changed, res.stockChanges, res.records], [["unitPriceCents"], [], { invoiceLines: 1, receivingLines: 1, stockIn: 0, priceHistory: 1 }]);
  const now = await recordsOf(ids.wrong, BLUE);
  assert.deepEqual([Number(now.items[0].unitPrice), Number(now.row.unitPrice), Number(now.prices[0].price), Number(now.prices[0].quantity)], [6.5, 6.5, 6.5, 10]);
  assert.deepEqual(await product(BLUE), { stock: before.stock, average: 5.25 });
  assert.equal((await moneyOf(ids.wrong)).open, 12500);
  for (const unitPriceCents of [-1, 1.5, "", 100000001]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await preview(ids.wrong, BLUE, { unitPriceCents })).body.code, "bad_price");
  }
});

test("a paid invoice stays paid: the difference is kept, up or down, and nothing about the payment changes", async () => {
  const paidRows = () => sql("SELECT id, type, amount, status FROM vendorTransactions ORDER BY id");
  const before = await moneyOf(ids.paid);
  assert.deepEqual([before.total, before.open, before.applied, before.status], [6000, 0, 6000, "paid"]);
  const payments = await paidRows();

  const down = await ok(correct(ids.paid, TEAL, { invoiceQty: 9, receivedQty: 9 }));
  assert.deepEqual([down.money.outcome, down.money.paidInFull, down.money.differenceCents, down.money.openCents], ["kept_paid", true, -600, { before: 0, after: 0 }]);
  assert.deepEqual(await moneyOf(ids.paid), { total: 5400, scheduled: 6000, open: 0, applied: 6000, kept: -600, asks: false, status: "paid" });

  const up = await ok(correct(ids.paid, TEAL, { invoiceQty: 11, receivedQty: 11 }));
  assert.deepEqual([up.money.outcome, up.money.differenceCents], ["kept_paid", 1200]);
  assert.deepEqual(await moneyOf(ids.paid), { total: 6600, scheduled: 6000, open: 0, applied: 6000, kept: 600, asks: false, status: "paid" });

  // Back where it was: nothing is kept any more.
  await ok(correct(ids.paid, TEAL, { invoiceQty: 10, receivedQty: 10 }));
  assert.deepEqual(await moneyOf(ids.paid), before);
  assert.deepEqual(await paidRows(), payments);
  const [it] = await sql("SELECT paymentStatus FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.paid });
  assert.equal(it.paymentStatus, "paid");
});

test("a paid invoice: the admin can say that a higher total is owed; only then is it part paid", async () => {
  const change = { unitPriceCents: 700 };
  assert.equal((await preview(ids.paid, TEAL, change)).body.money.outcome, "kept_paid");
  const owed = (await preview(ids.paid, TEAL, { ...change, owed: true })).body;
  assert.deepEqual([owed.money.outcome, owed.money.openCents], ["follows", { before: 0, after: 1000 }]);
  await ok(correct(ids.paid, TEAL, { ...change, owed: true }));
  const now = await moneyOf(ids.paid);
  assert.deepEqual([now.total, now.scheduled, now.open, now.applied, now.kept, now.status], [7000, 7000, 1000, 6000, 0, "partially_paid"]);
  // "Owed" means nothing for a total that goes down: the paid part stays paid.
  await ok(correct(ids.paid, TEAL, { unitPriceCents: 600 }));
  const back = await moneyOf(ids.paid);
  assert.deepEqual([back.total, back.open, back.applied, back.status], [6000, 0, 6000, "paid"]);
  const down = (await preview(ids.paid, TEAL, { unitPriceCents: 500, owed: true })).body;
  assert.deepEqual([down.money.outcome, down.money.openCents.after], ["kept_paid", 0]);
});

test("a part paid invoice follows its new total, and is refused below what was paid", async () => {
  const [invoice] = await sql("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.part });
  await ok(
    call("POST", "/payments", { body: { requestId: rid("pay"), vendorId: invoice.vendorId, amountCents: 5000, method: "check", allocations: [{ invoiceId: ids.part, amountCents: 5000 }] } }),
    201
  );
  const res = await ok(correct(ids.part, PINK, { unitPriceCents: 550 }));
  assert.deepEqual([res.money.outcome, res.money.paidInFull, res.money.openCents], ["follows", false, { before: 1000, after: 500 }]);
  await refused(ids.part, PINK, { unitPriceCents: 400 }, 409, "below_paid");
  const said = (await preview(ids.part, PINK, { unitPriceCents: 400 })).body.error;
  assert.equal(said, "This invoice has $50.00 paid on it, more than its new total $40.00. Move or cancel a payment first, then correct the line.");
  // Down to exactly what was paid: nothing is left to pay.
  await ok(correct(ids.part, PINK, { unitPriceCents: 500 }));
  assert.deepEqual([(await moneyOf(ids.part)).open, (await moneyOf(ids.part)).status], [0, "paid"]);
});

test("a typed bill total decides what is owed: correcting the items only changes how they compare with it", async () => {
  const [{ vendorId }] = await sql("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.wrong });
  const created = await ok(
    call("POST", "/invoices", {
      body: {
        requestId: rid("typed"),
        vendorId,
        invoiceNumber: "QP-3001",
        orderDate: "2026-12-05",
        lines: [{ sku: OPAL, quantity: 12, unitPriceCents: 1000 }],
        shippingCents: 0,
        miscellaneousCents: 0,
        billTotalCents: 10000,
        shipmentStatus: "received",
        receivedDate: "2026-12-07",
        itemCheckStatus: "verified",
      },
    }),
    201
  );
  ids.typed = created.invoice.id;
  await receive(ids.typed);
  const owed = await moneyOf(ids.typed);
  assert.deepEqual([owed.total, owed.open], [10000, 10000]);
  const res = await ok(correct(ids.typed, OPAL, { invoiceQty: 10, receivedQty: 10 }));
  assert.deepEqual(
    [res.money.outcome, res.money.billCents, res.money.itemsCents, res.money.billState, res.money.openCents],
    ["same", 10000, { before: 12000, after: 10000 }, { before: "to_check", after: "matches" }, { before: 10000, after: 10000 }]
  );
  assert.deepEqual(await moneyOf(ids.typed), owed);
  const away = (await preview(ids.typed, OPAL, { unitPriceCents: 900 })).body;
  assert.deepEqual(away.money.billState, { before: "matches", after: "to_check" });
});

test("a total already waiting for a decision: the question stays, with the new total; nothing is decided for anyone", async () => {
  await ok(rcv("POST", `/invoices/${ids.undecided}/items-later`, { body: { items: [{ sku: GREY, quantity: 2, unitPriceCents: 500 }] }, key: rid("later") }));
  const before = await moneyOf(ids.undecided);
  assert.deepEqual([before.total, before.scheduled, before.open, before.asks], [4000, 3000, 0, true]);
  const res = await ok(correct(ids.undecided, OPAL, { unitPriceCents: 700 }));
  assert.equal(res.money.outcome, "undecided");
  assert.deepEqual(await moneyOf(ids.undecided), { ...before, total: 4500 });
});

test("two lines on the bill behind one line: the quantity is taken from or added to the last one, and never leaves one empty", async () => {
  assert.deepEqual(spreadQuantity([{ id: 1, quantity: 3 }, { id: 2, quantity: 2 }], 9), [{ id: 1, quantity: 3 }, { id: 2, quantity: 6 }]);
  assert.deepEqual(spreadQuantity([{ id: 1, quantity: 3 }, { id: 2, quantity: 2 }], 3), [{ id: 1, quantity: 2 }, { id: 2, quantity: 1 }]);
  assert.equal(spreadQuantity([{ id: 1, quantity: 3 }, { id: 2, quantity: 2 }], 1), null);
  await ok(correct(ids.split, GREY, { invoiceQty: 3, receivedQty: 3 }));
  const now = await recordsOf(ids.split, GREY);
  assert.deepEqual(now.items.map((i) => i.quantity), [2, 1]);
  assert.deepEqual([now.row.expectedQty, now.row.inboundedQty], [3, 3]);
  await refused(ids.split, GREY, { invoiceQty: 1, receivedQty: 1 }, 409, "quantity_too_small");
  assert.equal((await lineOf(ids.split, GREY)).correctable, true, "still corrigible afterwards");
});

test("nothing had been received and something was: the records of a receipt are made; corrected back to 0 they stay, switched off", async () => {
  const plum = await recordsOf(ids.none, PLUM);
  assert.deepEqual([plum.row.inboundedQty, plum.inbound.length, plum.prices.length], [0, 0, 0]);
  const res = await ok(correct(ids.none, PLUM, { receivedQty: 5 }));
  assert.deepEqual([res.stockChanges, res.records], [[{ sku: PLUM, change: 5 }], { invoiceLines: 1, receivingLines: 1, stockIn: 1, priceHistory: 1 }]);
  // Sand came in full from the start.
  assert.deepEqual(await recordsOf(ids.none, PLUM), await recordsOf(ids.none, SAND));
  assert.deepEqual(await product(PLUM), await product(SAND));

  await ok(correct(ids.none, PLUM, { receivedQty: 0, differenceReason: "short_shipped" }));
  const zero = await recordsOf(ids.none, PLUM);
  assert.deepEqual([zero.inbound[0].quantity, Number(zero.prices[0].isActive), zero.row.inboundedQty, zero.row.mismatchReason], ["0", 0, 0, "short_shipped"]);
  assert.deepEqual(await product(PLUM), { stock: 20, average: 4 }, "as before anything came");
  await ok(correct(ids.none, PLUM, { receivedQty: 5 }));
  assert.deepEqual(await recordsOf(ids.none, PLUM), await recordsOf(ids.none, SAND));
  assert.deepEqual(await product(PLUM), await product(SAND));
});

test("a line not received yet: the bill's quantity and price change, it is counted again; what was received can't be typed here", async () => {
  await refused(ids.locked, ROSE, { receivedQty: 4 }, 409, "not_received");
  const stock = (await product(ROSE)).stock;
  const price = await ok(correct(ids.locked, ROSE, { unitPriceCents: 500 }));
  assert.equal(price.countCleared, false);
  assert.equal((await lineOf(ids.locked, ROSE)).status, "counted");
  const res = await ok(correct(ids.locked, ROSE, { invoiceQty: 4 }));
  assert.equal(res.countCleared, true);
  const now = await recordsOf(ids.locked, ROSE);
  assert.deepEqual([now.items[0].quantity, now.row.expectedQty, now.row.actualQty, now.row.resolutionStatus, now.row.resolutionType], [4, 4, null, "pending", null]);
  assert.equal((await product(ROSE)).stock, stock);
  assert.equal((await moneyOf(ids.locked)).open, 5000);
  const line = await lineOf(ids.locked, ROSE);
  await ok(rcv("POST", `/invoices/${ids.locked}/lines/${line.rowId}/count`, { body: { countedQty: 4 } }));
  await ok(rcv("POST", `/invoices/${ids.locked}/receive`, { body: { rowIds: [line.rowId] }, key: rid("receive") }));
  assert.equal((await product(ROSE)).stock, stock + 4);
});

test("received for the record only: the records change, stock doesn't", async () => {
  const res = await ok(correct(ids.record, ONYX, { invoiceQty: 7, receivedQty: 7, unitPriceCents: 300 }));
  assert.deepEqual([res.stockChanges, res.products[0].stockBefore, res.products[0].stockAfter], [[], 20, 20]);
  const now = await recordsOf(ids.record, ONYX);
  assert.deepEqual([now.inbound[0].quantity, Number(now.prices[0].price), Number(now.prices[0].quantity)], ["7", 3, 7]);
  assert.deepEqual(await product(ONYX), { stock: 20, average: 3.59 });
});

test("an item added later whose stock was added: its stock follows the difference", async () => {
  const later = await lineOf(ids.undecided, GREY);
  await ok(rcv("POST", `/invoices/${ids.undecided}/lines/${later.rowId}/count`, { body: { countedQty: 2 } }));
  await ok(rcv("POST", `/invoices/${ids.undecided}/receive`, { body: { rowIds: [later.rowId] }, key: rid("receive") }));
  const without = (await product(GREY)).stock;
  const none = (await preview(ids.undecided, GREY, { invoiceQty: 3, receivedQty: 3 })).body;
  assert.deepEqual(none.stockChanges, [], "received without stock: nothing to move");
  await ok(rcv("POST", `/invoices/${ids.undecided}/later-items/add-stock`, { body: { rowIds: [later.rowId] }, key: rid("stock") }));
  await ok(correct(ids.undecided, GREY, { invoiceQty: 3, receivedQty: 3 }));
  assert.equal((await product(GREY)).stock, without + 3);
  assert.equal((await recordsOf(ids.undecided, GREY)).row.stockAddedQty, 3);
  assert.equal((await lineOf(ids.undecided, GREY)).stockQty, 3);
});

test("SKU, quantity and price together: the wrong product gives back what it got, the right one gets what came", async () => {
  const [wrong, right] = [await product(SAND), await product(GREEN)];
  const res = await ok(correct(ids.none, SAND, { sku: GREEN, invoiceQty: 4, receivedQty: 4, unitPriceCents: 800 }));
  assert.deepEqual(res.changed, ["sku", "invoiceQty", "receivedQty", "unitPriceCents"]);
  assert.deepEqual(res.stockChanges, [{ sku: SAND, change: -5 }, { sku: GREEN, change: 4 }]);
  assert.equal((await product(SAND)).stock, wrong.stock - 5);
  assert.equal((await product(GREEN)).stock, right.stock + 4);
  assert.equal((await product(SAND)).average, 4, "only its earlier purchase is left");
  const [recent] = (await ok(fix("GET", `/recent?invoiceId=${ids.none}`))).corrections;
  assert.deepEqual(recent.changes.map((c) => [c.field, c.from, c.to]), [["sku", SAND, GREEN], ["invoiceQty", 5, 4], ["receivedQty", 5, 4], ["unitPriceCents", 600, 800]]);
});

test("refused: two lines that couldn't be told apart, a line changed since it was shown, nothing to change, bad quantities", async () => {
  const at = (price) => ids.twins && sql("SELECT id FROM invoiceTrackerInboundRows WHERE invoiceId = :id AND unitPrice = :price", { id: ids.twins, price });
  const [six] = await at(6);
  const body = { invoiceId: ids.twins, rowId: six.id, fromSku: JADE };
  const same = await fix("POST", "/preview", { body: { ...body, unitPriceCents: 700 } });
  assert.deepEqual([same.status, same.body.code, same.body.field], [409, "same_as_another_line", "unitPriceCents"]);
  assert.equal((await fix("POST", "/preview", { body: { ...body, unitPriceCents: 800 } })).status, 200);

  assert.equal((await fix("POST", "/preview", { body: { ...body, fromInvoiceQty: 4, unitPriceCents: 800 } })).body.code, "line_changed");
  assert.equal((await fix("POST", "/preview", { body: { ...body, fromUnitPriceCents: 500, invoiceQty: 4 } })).body.code, "line_changed");
  assert.equal((await fix("POST", "/preview", { body: { ...body, fromReceivedQty: 4, invoiceQty: 4 } })).body.code, "line_changed");
  assert.equal((await fix("POST", "/preview", { body: { ...body, invoiceQty: 5, unitPriceCents: 600 } })).body.code, "nothing_changed");
  for (const [field, value] of [["invoiceQty", 0], ["invoiceQty", 2.5], ["invoiceQty", ""], ["invoiceQty", 100001], ["receivedQty", -1], ["receivedQty", "x"]]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await fix("POST", "/preview", { body: { ...body, [field]: value } });
    assert.deepEqual([res.status, res.body.code, res.body.field], [400, "bad_quantity", field], `${field} ${value}`);
  }
});

test("going below zero is confirmed first; a repeated request doesn't take the stock off twice", async () => {
  await sequelize.query("UPDATE Products SET quantity = 2 WHERE sku = :sku", { replacements: { sku: MINT } });
  const change = { receivedQty: 1, invoiceQty: 1 };
  assert.deepEqual((await preview(ids.locked, MINT, change)).body.negative, { sku: MINT, before: 2, after: -2 });
  const no = await correct(ids.locked, MINT, change);
  assert.deepEqual([no.status, no.body.code], [409, "negative_stock"]);
  assert.equal((await product(MINT)).stock, 2);
  // Leaving the stock alone needs no confirmation: nothing goes below zero.
  assert.equal((await preview(ids.locked, MINT, { ...change, changeStock: false })).body.negative, null);
  const body = { ...bodyOf(ids.locked, await lineOf(ids.locked, MINT), change), allowNegative: true, reason: "Only one was on the bill" };
  const key = rid("fix");
  assert.equal((await ok(fix("POST", "", { body, key }))).replayed, false);
  assert.equal((await ok(fix("POST", "", { body, key }))).replayed, true);
  assert.equal((await product(MINT)).stock, -2);
});

test("a vendor with a credit limit: the other invoices whose due dates move are named in the preview", async () => {
  const [{ vendorId }] = await sql("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.first });
  await ok(call("POST", `/vendors/${vendorId}/agreements`, { body: { kind: "credit_facility", effectiveFrom: "2026-01-01", creditLimitCents: 15000, exposureBasis: "gross" } }), 201);
  await ok(call("PUT", "/settings/credit-limit-rule", { body: { on: true, reason: "the corrections tests" } }));
  // $100 and $100 with a $150 limit: $50 of the second one doesn't fit. At $50 the first leaves room for all of it.
  const shown = (await preview(ids.first, AQUA, { unitPriceCents: 500 })).body;
  assert.deepEqual(shown.money.otherInvoices.map((i) => [i.invoiceNumber, i.before.length, i.after.length]), [["QP-2002", 2, 1]]);
  await ok(correct(ids.first, AQUA, { unitPriceCents: 500 }));
  const second = await sql("SELECT amount FROM invoiceObligations WHERE invoiceId = :id AND status = 'active'", { id: ids.second });
  assert.deepEqual(second.map((o) => Number(o.amount)), [100]);
});

test("the ledger still adds up after all of it", async () => {
  const controls = await ledger.query.controls();
  assert.deepEqual(controls.checks.filter((c) => !c.ok), []);
  // Every received line still agrees with its invoice lines, its stock-in record and its price history.
  const bad = await sql(
    `SELECT r.id FROM invoiceTrackerInboundRows r
       LEFT JOIN Inbounds b ON b.compositeSku = r.inboundCompositeSku COLLATE utf8mb4_unicode_ci
       LEFT JOIN ProductVendorPrices p ON p.inboundCompositeSku = r.inboundCompositeSku COLLATE utf8mb4_unicode_ci
      WHERE r.resolutionStatus = 'inbounded'
        AND (b.compositeSku IS NULL OR CAST(b.quantity AS SIGNED) <> r.inboundedQty OR p.price <> r.unitPrice OR p.quantity <> r.inboundedQty OR p.isActive <> 1)`
  );
  assert.deepEqual(bad, []);
});
