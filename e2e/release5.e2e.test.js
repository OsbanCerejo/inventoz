"use strict";

// End-to-end: Release 5 (receiving in Purchasing) in a real browser against the real backend. The invoice is entered
// in the Invoice Tracker, received and checked, as employees do; then the payment move, the invoice entry opening and
// the receiving opening run with their real modules, as the owner runs them in production. Every check compares the
// screen with the API's own answer or the database.
// - The Receiving tab lists the invoice as ready; its page starts receiving with the stock choice.
// - A line counted short needs a reason; "Verify all" counts only the lines not counted yet (R5-4).
// - Receiving the counted lines adds them to stock once; the line counted short is in Differences (R5-6).
// - An item found later is added from the page and received without stock (R5-5).
// - Lines of one SKU at two prices are labelled "line 1 of 2" (R5-3).
// - Purchasing → Invoices shows Received, then Partly inbound or Inbound, as the goods move on; its Goods filter.
// - No sideways scrolling on a phone-sized screen.
// Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Harbor Light Fragrances";
const ROSE = "E2E-ROSE-100";
const CEDAR = "E2E-CEDAR-50";
const AMBER = "E2E-AMBER-30";
const LINES = "Receiving lines";

let stack;
let page;
let admin;
let invoiceId;
const js = (s) => JSON.stringify(s);
const shot = async (name) => {
  await P.sleep(400);
  return P.shot(page, name);
};
const stock = async () =>
  Object.fromEntries(
    (await stack.db.sequelize.query("SELECT sku, quantity FROM Products WHERE sku IN (:skus) ORDER BY sku", { replacements: { skus: [ROSE, CEDAR, AMBER] } }))[0].map(
      (p) => [p.sku, Number(p.quantity)]
    )
  );
const view = () => admin.get(`/receiving/invoices/${invoiceId}`);
const drawerHas = (text) => page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes(${js(text)})`, { label: `panel with "${text}"` });

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: ROSE, brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 5 });
      await db.Products.create({ sku: CEDAR, brand: "Test Brand", itemName: "Cedar Mist", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await db.Products.create({ sku: AMBER, brand: "Test Brand", itemName: "Amber Night", sizeOz: "1", sizeMl: "30", category: "Fragrance", quantity: 7 });
      await P.setFlags(db, ["overview", "invoices", "receiving", "payments", "reports", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  // Entered in the Invoice Tracker already received and checked: Rose at two prices, and Cedar.
  const created = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: "HLF-5001",
    orderDate: "2026-12-01",
    shipmentStatus: "received",
    receivedDate: "2026-12-07",
    itemCheckStatus: "verified",
    items: [
      { sku: ROSE, quantity: 3, unitPrice: 40 },
      { sku: ROSE, quantity: 2, unitPrice: 38 },
      { sku: CEDAR, quantity: 4, unitPrice: 20 },
    ],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  invoiceId = created.id;

  // The payment move, the invoice entry opening and the receiving opening, with their real modules.
  const { sequelize } = stack.db;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const { createReceivingOpening } = require(path.join(BACKEND, "modules", "purchasing", "receiving", "public"));
  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "E2E-R5-MOVE", reason: "browser test of Release 5" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "E2E-R5-ENTRY", reason: "browser test of Release 5" })).applied, true);
  const opened = await createReceivingOpening({ sequelize }).apply({ approvalRef: "E2E-R5-OPEN", reason: "browser test of Release 5" });
  assert.equal(opened.applied, true, JSON.stringify(opened));

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

/** The status pills of one invoice in Purchasing → Invoices: [label, hover text]. */
const invoicePills = async (number) => {
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitFor(`[...document.querySelectorAll('table')].some((t) => t.innerText.includes(${js(number)}))`, { label: `${number} in the invoice list` });
  return page.evaluate(`[...[...document.querySelectorAll('table tbody tr')].find((r) => r.innerText.includes(${js(number)})).querySelectorAll('td:last-child span')].map((s) => [s.textContent.trim(), s.title])`);
};

test("Invoices: an ordered invoice has no goods pill; one with a received date shows Received", async () => {
  await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: "HLF-5002",
    orderDate: "2026-12-02",
    shipmentStatus: "order_placed",
    itemCheckStatus: "not_checked",
    items: [{ sku: CEDAR, quantity: 1, unitPrice: 20 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  const ordered = await invoicePills("HLF-5002");
  assert.deepEqual(ordered.map((p) => p[0]), ["Unpaid"]);
  const arrived = await invoicePills("HLF-5001");
  assert.deepEqual(arrived.map((p) => p[0]), ["Unpaid", "Received"]);
  assert.equal(arrived[1][1], "Received Dec 7, 2026. Not inbounded yet.");
  await shot("invoices-received-pill");
});

/** Picks an option of the Goods filter by its value, waits for the list to answer, and returns the invoice numbers. */
const goodsFilter = async (label, expected) => {
  await P.select(page, "Goods", label);
  await page.waitFor(`(() => { const t = [...document.querySelectorAll('table')].map((x) => x.innerText).join(' '); return ${js(expected)}.every((n) => t.includes(n)) && !['HLF-5001', 'HLF-5002'].filter((n) => !${js(expected)}.includes(n)).some((n) => t.includes(n)); })()`, { label: `"${label}" shows ${expected.join(", ") || "nothing"}` });
  return page.evaluate("location.search");
};

test("Invoices: the Goods filter; Coming up says why there is no date", async () => {
  // Harbor Light has no terms on file, so nothing it is owed has a due date.
  const due = await page.evaluate(`[...document.querySelectorAll('table tbody tr')].map((r) => r.querySelectorAll('td')[5].innerText.trim().split(/\\s*\\n\\s*/))`);
  assert.deepEqual(due, [["$20.00", "No terms on file"], ["$276.00", "No terms on file"]]);
  assert.match(await goodsFilter("Not received yet", ["HLF-5002"]), /goods=not_received/);
  await page.waitForText("1 open invoice");
  assert.match(await goodsFilter("Received, to inbound", ["HLF-5001"]), /goods=to_inbound/);
  await shot("invoices-goods-filter");
  assert.match(await goodsFilter("Inbound", []), /goods=inbound/);
  await page.waitForText("No invoices match. Clear the search or filters, or pick another view.");
  // The filter is in the address, so a link or a refresh keeps it.
  await page.goto(`${stack.appUrl}/purchasing/invoices?goods=not_received`);
  await page.waitForText("HLF-5002");
  assert.ok(!(await page.evaluate("document.body.innerText")).includes("HLF-5001"));
  assert.doesNotMatch(await goodsFilter("All goods", ["HLF-5001", "HLF-5002"]), /goods=/);
});

test("the Receiving tab lists the invoice as ready; its page starts receiving with the stock choice; R5-3 labels", async () => {
  await page.goto(`${stack.appUrl}/purchasing/receiving`);
  await page.waitForText("Count what arrived against the invoice");
  await page.waitFor("[...document.querySelectorAll('table')].some((t) => t.innerText.includes('HLF-5001'))", { label: "the invoice in the list" });
  const rows = await P.rowsOf(page, "Ready to receive");
  assert.equal(rows.length, 1);
  assert.match(rows[0], /HLF-5001 .*\| Harbor Light Fragrances \| Dec 7, 2026 \| Not started \| 9 \| Not received/);
  await shot("r5-receiving-list");

  await page.clickText("HLF-5001", { exact: true });
  await page.waitForText("Invoice HLF-5001");
  // Dec 10: someone who can start receiving reads how to start, and that Verify all comes after (was "Receiving
  // creates these lines when it starts.", still shown to people who can't start it).
  await page.waitForText("Press Start receiving above first.");
  const preview = await P.rowsOf(page, LINES);
  assert.equal(preview.length, 3);
  assert.match(preview[0], /^E2E-CEDAR-50 Test Brand Cedar Mist 1\.7 oz \| 4 \| — \| Not started \| \$20\.00/);
  assert.match(preview[1], /^E2E-ROSE-100 line 1 of 2 Test Brand Rose Oud 3\.4 oz \| 2 \| — \| Not started \| \$38\.00/, "an admin sees costs");
  assert.match(preview[2], /^E2E-ROSE-100 line 2 of 2 .*\| 3 \| — \| Not started \| \$40\.00/);

  // Dec 10: before Start receiving, Verify all is shown but can't be pressed yet, with a note saying why.
  await page.waitForText("Press Start receiving above first. Then count each line, or use Verify all");
  const early = await page.evaluate(`[...document.querySelectorAll('button')].filter((b) => b.textContent.trim().startsWith('Verify all not counted')).map((b) => [b.textContent.trim(), b.disabled])`);
  assert.deepEqual(early, [["Verify all not counted (3)", true]]);

  await page.clickText("Start receiving", { exact: true });
  await drawerHas("When the counted lines are received");
  await P.clickIn(page, P.DRAWER, "Start receiving");
  await P.waitDrawerClosed(page);
  await page.waitForText("Count each line, then receive the counted lines.");
  await page.waitForText("If every line matches the invoice, Verify all counts them all in one click.");
  const verifyAll = await page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Verify all not counted (3)'); return b && { disabled: b.disabled, main: b.classList.contains('MuiButton-contained') }; })()`);
  assert.deepEqual(verifyAll, { disabled: false, main: true }, "nothing counted yet: Verify all is the main button");
  const started = await view();
  assert.equal(started.started, true);
  assert.equal(started.invoice.recordOnly, false);
  assert.ok(started.lines.every((l) => l.status === "not_counted"));
});

test("count short with a reason; verify all keeps it (R5-4); receive adds the stock once", async () => {
  await P.clickInRow(page, LINES, CEDAR, "Count");
  await drawerHas("4 on the invoice");
  await P.fillIn(page, P.DRAWER, "Quantity that arrived", "3");
  await drawerHas("−1 compared with the invoice");
  const disabled = await page.evaluate(`[...document.querySelectorAll('.MuiDrawer-paper button')].find((b) => b.textContent.trim() === 'Save count').disabled`);
  assert.equal(disabled, true, "a reason is needed first");
  await P.selectIn(page, P.DRAWER, "Why it differs", "Short shipped");
  await shot("r5-count-short");
  await P.clickIn(page, P.DRAWER, "Save count");
  await P.waitDrawerClosed(page);
  await page.waitForText("Short shipped");

  await page.clickText("Verify all not counted (2)", { exact: true });
  await drawerHas("Lines already counted keep their count and reason.");
  await P.clickIn(page, P.DRAWER, "Verify all");
  await P.waitDrawerClosed(page);
  await page.waitForText("Receive counted (3)");
  let v = await view();
  assert.deepEqual(
    v.lines.map((l) => [l.sku, l.countedQty, l.reason]),
    [
      [CEDAR, 3, "short_shipped"],
      [ROSE, 2, null],
      [ROSE, 3, null],
    ]
  );

  await page.clickText("Receive counted (3)", { exact: true });
  await drawerHas("8 units will be added to stock.");
  await shot("r5-receive-confirm");
  await P.clickIn(page, P.DRAWER, "Receive");
  await P.waitDrawerClosed(page);
  await page.waitForText("Fixed: lines of this invoice have been received.");
  v = await view();
  assert.equal(v.invoice.inboundStatus, "done");
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 3, [ROSE]: 10 });
  assert.equal(await P.kpi(page, "Received"), "3 of 3");
  await shot("r5-received");
});

test("Invoices: once every line is counted and inbounded, Inbound takes the place of Received", async () => {
  const pills = await invoicePills("HLF-5001");
  assert.deepEqual(pills.map((p) => p[0]), ["Unpaid", "Inbound"]);
  assert.equal(pills[1][1], "Every item is counted and inbounded. Received Dec 7, 2026.");
  await shot("invoices-inbound-pill");
});

test("R5-6: Differences lists the line counted short", async () => {
  await page.goto(`${stack.appUrl}/purchasing/receiving/differences`);
  await page.waitForText("Received lines where what arrived differs from the invoice");
  await page.waitFor("[...document.querySelectorAll('table')].some((t) => t.innerText.includes('HLF-5001'))", { label: "the difference" });
  const rows = await P.rowsOf(page, "Received lines that differ from the invoice");
  assert.equal(rows.length, 1);
  assert.match(rows[0], new RegExp(`HLF-5001 ${VENDOR} \\| ${CEDAR} .*\\| 4 \\| 3 \\| −1 \\| Short shipped \\|.*\\| −\\$20\\.00`));
  assert.equal(await P.kpi(page, "Units short"), "1");
  const api = await admin.get("/receiving/differences");
  assert.equal(api.total, 1);
  await shot("r5-differences");
});

test("R5-5: an item found later is added from the page and received without stock", async () => {
  await page.goto(`${stack.appUrl}/purchasing/receiving/${invoiceId}`);
  await page.waitForText("Invoice HLF-5001");
  await page.clickText("Add items found later", { exact: true });
  await drawerHas("weren't on the invoice");
  await P.fillIn(page, P.DRAWER, "SKU", AMBER);
  await P.fillIn(page, P.DRAWER, "Quantity", "2");
  await P.fillIn(page, P.DRAWER, "Unit price", "30");
  await shot("r5-items-later");
  await P.clickIn(page, P.DRAWER, "Add items");
  await P.waitDrawerClosed(page);
  await page.waitFor(`[...document.querySelectorAll('table')].some((t) => t.innerText.includes(${js(AMBER)}))`, { label: "the new line" });
  let v = await view();
  const amber = v.lines.find((l) => l.sku === AMBER);
  assert.deepEqual([amber.addedLater, amber.status, v.invoice.recordOnly, v.invoice.inboundStatus], [true, "not_counted", false, "partial"]);
  // A line still to count: the invoice list says so.
  assert.deepEqual((await invoicePills("HLF-5001")).map((p) => p[0]).slice(0, 2), ["Unpaid", "Partly inbound"]);
  await shot("invoices-partly-inbound-pill");
  await page.goto(`${stack.appUrl}/purchasing/receiving/${invoiceId}`);
  await page.waitFor(`[...document.querySelectorAll('table')].some((t) => t.innerText.includes(${js(AMBER)}))`, { label: "the new line again" });

  await P.clickInRow(page, LINES, AMBER, "Count");
  await drawerHas("2 on the invoice");
  await P.clickIn(page, P.DRAWER, "Same as invoice");
  await P.clickIn(page, P.DRAWER, "Save count");
  await P.waitDrawerClosed(page);
  await P.clickInRow(page, LINES, AMBER, "Receive");
  await drawerHas("of items added later are received without stock");
  await P.clickIn(page, P.DRAWER, "Receive");
  await P.waitDrawerClosed(page);
  await page.waitForText("not in stock");
  v = await view();
  assert.equal(v.lines.find((l) => l.sku === AMBER).stockOnReceipt, false);
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 3, [ROSE]: 10 }, "no stock for the item added later");
});

test("no sideways scrolling on a phone-sized screen", async () => {
  for (const [w, h] of [
    [390, 844],
    [768, 1024],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    for (const [url, text] of [
      [`/purchasing/receiving`, "Ready to receive"],
      [`/purchasing/receiving/${invoiceId}`, "Invoice HLF-5001"],
      [`/purchasing/receiving/differences`, "Units short"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await page.goto(`${stack.appUrl}${url}`);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForText(text);
      // eslint-disable-next-line no-await-in-loop
      await P.sleep(300);
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await page.horizontalOverflow()) <= 1, `${url} at ${w}`);
    }
  }
  await page.resize(1366, 900);
});
