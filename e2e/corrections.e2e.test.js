"use strict";

// End-to-end: Release 5.3, Corrections (decisions SC-1 to SC-6), in a real browser against the real backend, with the
// payment move, the invoice-entry opening and the receiving opening run as in production. Every check compares the
// screen with the API's own answer.
// - SC-1, SC-2: the area is turned on in Settings, where its audience can only be admins; someone else can't reach it.
// - The admin finds the invoice, opens its lines and corrects one: Check shows what will change (the API's preview,
//   nothing kept), a reason is required, and the stock, records and averages move.
// - SC-4, SC-6: correcting it back while the product is short asks the admin to confirm it goes below zero.
// Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const STAFF = { email: "e2e-receiver@example.test", password: "e2e-Receiver-password-1" };
const VENDOR = "Larkspur Ceramics";
const RED = "E2E-MUG-RED";
const BLUE = "E2E-MUG-BLUE";
const TEAL = "E2E-MUG-TEAL";

let stack;
let page;
let admin;
let staff;
let invoiceId;
let redRowId;
const js = (s) => JSON.stringify(s);
const LINES = "Invoice lines";
const shot = async (name) => {
  await P.sleep(400);
  return P.shot(page, name);
};
const stock = async () =>
  Object.fromEntries(
    (await stack.db.sequelize.query("SELECT sku, quantity FROM Products WHERE sku IN (:skus)", { replacements: { skus: [RED, BLUE, TEAL] } }))[0].map((p) => [
      p.sku,
      Number(p.quantity),
    ])
  );
const drawerHas = (text) => page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes(${js(text)})`, { label: `panel with "${text}"` });
const drawerText = () => P.textOf(page, P.DRAWER);
const confirmEnabled = () => page.evaluate("(() => { const b = document.querySelector('[data-testid=correct-confirm]'); return !!b && !b.disabled; })()");
const clickConfirm = () => page.evaluate("document.querySelector('[data-testid=correct-confirm]').click()");
const openInvoicePage = async () => {
  await page.goto(`${stack.appUrl}/purchasing/corrections/${invoiceId}`);
  await page.waitFor(`!!document.querySelector('table[aria-label=${js(LINES)}]') && document.querySelectorAll('table[aria-label=${js(LINES)}] tbody tr').length === 2`, {
    label: "the invoice's lines",
  });
};
/** The preview rows as the panel shows them: product, stock, average cost. */
const previewRows = () =>
  page.evaluate(
    "[...document.querySelectorAll('[data-testid=correct-preview] tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.replace(/\\s+/g, ' ').trim()))"
  );
const money = (amount) => (amount === null ? "none" : P.money(Math.round(amount * 100)));
const expectedRows = (preview) =>
  preview.products.map((p) => [
    `${p.sku} ${p.role === "wrong" ? "Entered by mistake" : "The right product"}`,
    p.stockBefore === p.stockAfter ? String(p.stockBefore) : `${p.stockBefore} → ${p.stockAfter}`,
    p.averageBefore === p.averageAfter ? money(p.averageBefore) : `${money(p.averageBefore)} → ${money(p.averageAfter)}`,
  ]);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.createUser(db, { name: "E2E Receiver", email: STAFF.email, password: STAFF.password, grants: ["receiving.receive", "payments.view", "invoices.edit"] });
      await db.Products.create({ sku: RED, brand: "Larkspur", itemName: "Red Mug 12oz", sizeOz: "12", sizeMl: "355", category: "Kitchen", quantity: 0 });
      await db.Products.create({ sku: BLUE, brand: "Larkspur", itemName: "Blue Mug 12oz", sizeOz: "12", sizeMl: "355", category: "Kitchen", quantity: 2 });
      await db.Products.create({ sku: TEAL, brand: "Larkspur", itemName: "Teal Mug 12oz", sizeOz: "12", sizeMl: "355", category: "Kitchen", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "receiving", "payments", "reports", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  staff = await P.apiClient(stack.apiUrl, STAFF);
  // Entered in the Invoice Tracker already received and checked; the red mugs were really blue ones.
  const created = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: "LKC-3001",
    orderDate: "2026-12-01",
    shipmentStatus: "received",
    receivedDate: "2026-12-07",
    itemCheckStatus: "verified",
    items: [
      { sku: RED, quantity: 6, unitPrice: 5 },
      { sku: TEAL, quantity: 2, unitPrice: 7 },
    ],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  invoiceId = created.id;

  const { sequelize } = stack.db;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const { createReceivingOpening } = require(path.join(BACKEND, "modules", "purchasing", "receiving", "public"));
  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "E2E-R53-MOVE", reason: "browser test of Release 5.3" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "E2E-R53-ENTRY", reason: "browser test of Release 5.3" })).applied, true);
  assert.equal((await createReceivingOpening({ sequelize }).apply({ approvalRef: "E2E-R53-OPEN", reason: "browser test of Release 5.3" })).applied, true);

  // Received in Purchasing, as invoiced, into stock.
  const started = await admin.post(`/receiving/invoices/${invoiceId}/start`, { recordOnly: false });
  for (const line of started.lines) {
    // eslint-disable-next-line no-await-in-loop
    await admin.post(`/receiving/invoices/${invoiceId}/lines/${line.rowId}/count`, { countedQty: line.expectedQty });
  }
  await admin.post(`/receiving/invoices/${invoiceId}/receive`, { rowIds: started.lines.map((l) => l.rowId) }, { "Idempotency-Key": P.requestKey() });
  redRowId = started.lines.find((l) => l.sku === RED).rowId;
  assert.deepEqual(await stock(), { [RED]: 6, [BLUE]: 2, [TEAL]: 2 });

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("SC-1, SC-2: Corrections is turned on in Settings, only ever for admins; someone else can't reach it", async () => {
  await page.goto(`${stack.appUrl}/purchasing/settings`);
  await page.waitFor("!!document.querySelector('table[aria-label=Areas]') && document.querySelector('table[aria-label=Areas]').innerText.includes('Corrections')", {
    label: "the Corrections row",
  });
  assert.equal(await page.evaluate("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Corrections')"), false, "no tab while it is off");
  await P.clickIn(page, "table[aria-label=Areas]", "Change Corrections");
  await drawerHas("State");
  await P.selectIn(page, P.DRAWER, "State", "Read and write");
  await drawerHas("Who sees it");
  const audience = await page.evaluate(`(() => {
    const d = document.querySelector(${js(P.DRAWER)});
    const l = [...d.querySelectorAll('label')].find((x) => x.innerText.trim() === 'Who sees it');
    const s = document.getElementById(l.htmlFor);
    return { disabled: s.disabled, options: [...s.options].map((o) => o.text) };
  })()`);
  assert.deepEqual(audience, { disabled: true, options: ["Admins only"] });
  assert.ok((await drawerText()).includes("This area is always for admins only."));
  await P.fillIn(page, P.DRAWER, "Reason", "Fix lines entered under the wrong SKU");
  await P.clickIn(page, P.DRAWER, "Review change");
  await page.waitForText("Corrections will be read and write for admins only.");
  await P.clickIn(page, P.DRAWER, "Confirm change");
  await P.waitDrawerClosed(page);
  const flag = (await admin.get("/settings/flags")).flags.corrections;
  assert.deepEqual([flag.mode, flag.audience], ["write", "admins"]);
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Corrections')", { label: "the Corrections tab" });

  // The API refuses any other audience; someone who isn't an admin gets nothing, though they may receive.
  const wider = await admin.raw("PUT", "/settings/flags/corrections", { mode: "write", audience: "permitted", reason: "open it to everyone" });
  assert.deepEqual([wider.status, wider.body.code], [400, "admins_only_area"]);
  assert.equal((await staff.get("/features")).areas.corrections.read, false);
  assert.equal((await staff.get("/features")).areas.receiving.read, true);
  assert.equal((await staff.raw("GET", "/corrections/invoices?q=LKC")).status, 404);
});

test("the admin finds the invoice and opens its lines; each line says what was received and put in stock", async () => {
  await page.clickText("Corrections", { exact: true });
  await page.waitForText("Fix a line entered under the wrong SKU");
  await page.waitForText("No corrections yet.");
  await P.fillIn(page, "form", "Invoice number", "LKC-30");
  await page.clickText("Find", { exact: true });
  await page.waitFor("!!document.querySelector('table[aria-label=\"Invoices found\"]') && document.querySelector('table[aria-label=\"Invoices found\"]').innerText.includes('LKC-3001')", {
    label: "the invoice found",
  });
  const found = await admin.get("/corrections/invoices?q=LKC-30");
  assert.deepEqual(found.invoices.map((i) => i.invoiceNumber), ["LKC-3001"]);
  const rows = await P.rowsOf(page, "Invoices found");
  assert.equal(rows.length, 1);
  assert.match(rows[0], new RegExp(`^LKC-3001 \\| ${VENDOR} \\| Dec 1, 2026 \\| Received$`));
  await shot("r53-corrections-search");

  await page.clickText("LKC-3001", { exact: true });
  await page.waitFor(`location.pathname === '/purchasing/corrections/${invoiceId}'`, { label: "the invoice's page" });
  await openInvoicePage();
  const api = await admin.get(`/corrections/invoices/${invoiceId}`);
  const lines = await P.rowsOf(page, LINES);
  assert.equal(lines.length, api.lines.length);
  const red = lines.find((r) => r.startsWith(RED));
  const redApi = api.lines.find((l) => l.sku === RED);
  assert.equal(red, `${RED} Larkspur Red Mug 12oz | $5.00 | 6 | 6 | Received | 6 | Correct SKU`);
  assert.deepEqual([redApi.receivedQty, redApi.stockQty, redApi.correctable], [6, 6, true]);
  assert.equal(api.invoice.locked, true);
});

test("Correct SKU: Check shows the API's preview and keeps nothing; a reason is required; the correction moves stock and records", async () => {
  await openInvoicePage();
  await P.clickInRow(page, LINES, RED, `Correct SKU ${RED}`);
  await drawerHas("Right SKU");
  await P.fillIn(page, P.DRAWER, "Right SKU", "e2e-mug-blue");
  await P.clickIn(page, P.DRAWER, "Check");
  await page.waitFor("!!document.querySelector('[data-testid=correct-preview]')", { label: "the preview" });
  const preview = await admin.post("/corrections/preview", { invoiceId, rowId: redRowId, fromSku: RED, sku: BLUE });
  assert.deepEqual(await previewRows(), expectedRows(preview));
  const text = await P.textOf(page, "[data-testid=correct-preview]");
  assert.ok(text.includes(`${BLUE} · Larkspur Blue Mug 12oz`), text);
  assert.ok(text.includes(`Moves the invoice line, the receiving line, the stock-in record and the price history to ${BLUE}. 6 units of stock move from ${RED} to ${BLUE}.`), text);
  assert.deepEqual(await stock(), { [RED]: 6, [BLUE]: 2, [TEAL]: 2 }, "Check keeps nothing");
  assert.equal(await confirmEnabled(), false, "no reason yet");
  await P.fillIn(page, P.DRAWER, "Why is this line corrected?", "Vendor shipped blue mugs; the bill said red");
  await page.waitFor("(() => { const b = document.querySelector('[data-testid=correct-confirm]'); return !!b && !b.disabled; })()", { label: "Correct enabled" });
  assert.equal(await P.textOf(page, "[data-testid=correct-confirm]"), `Correct to ${BLUE}`);
  await shot("r53-correct-preview");

  await clickConfirm();
  await P.waitDrawerClosed(page);
  await page.waitFor("!!document.querySelector('[data-testid=correct-done]')", { label: "the done message" });
  assert.equal(await P.textOf(page, "[data-testid=correct-done]"), `Corrected: ${RED} → ${BLUE}. 6 units of stock moved.`);
  assert.deepEqual(await stock(), { [RED]: 0, [BLUE]: 8, [TEAL]: 2 });
  const after = await admin.get(`/corrections/invoices/${invoiceId}`);
  assert.deepEqual(after.lines.map((l) => l.sku).sort(), [BLUE, TEAL]);
  assert.equal(after.lines.find((l) => l.sku === BLUE).itemName, "Larkspur Blue Mug 12oz 12 oz", "the line's name follows the product");
  await page.waitFor(`document.querySelector('table[aria-label=${js(LINES)}]').innerText.includes(${js(BLUE)})`, { label: "the line shows the right SKU" });

  // Listed with who, what and why, here and on the Corrections page.
  await page.waitFor("!!document.querySelector('table[aria-label=Corrections]') && document.querySelectorAll('table[aria-label=Corrections] tbody tr').length === 1 && !document.querySelector('table[aria-label=Corrections]').innerText.includes('No line')", {
    label: "the correction listed",
  });
  const [listed] = await P.rowsOf(page, "Corrections");
  assert.match(listed, new RegExp(`\\| E2E Admin \\| ${RED} → ${BLUE} \\| 6 \\| Vendor shipped blue mugs; the bill said red$`));
  await shot("r53-corrections-invoice");
});

test("SC-4, SC-6: correcting it back while the product is short asks the admin to confirm it goes below zero", async () => {
  await stack.db.sequelize.query("UPDATE Products SET quantity = 3 WHERE sku = :sku", { replacements: { sku: BLUE } }); // five were sold
  await openInvoicePage();
  await P.clickInRow(page, LINES, BLUE, `Correct SKU ${BLUE}`);
  await drawerHas("Right SKU");
  await P.fillIn(page, P.DRAWER, "Right SKU", RED);
  await P.clickIn(page, P.DRAWER, "Check");
  await page.waitFor("!!document.querySelector('[data-testid=correct-negative]')", { label: "the warning" });
  assert.equal(
    (await P.textOf(page, "[data-testid=correct-negative]")).split("\n")[0],
    `${BLUE} will show -3: 3 more were sold than you have. Count ${BLUE} after this.`
  );
  await P.fillIn(page, P.DRAWER, "Why is this line corrected?", "It was red after all");
  await P.sleep(200);
  assert.equal(await confirmEnabled(), false, "not until the admin ticks it");
  await shot("r53-correct-negative");
  await page.clickText("I understand, go ahead", { exact: true });
  await page.waitFor("(() => { const b = document.querySelector('[data-testid=correct-confirm]'); return !!b && !b.disabled; })()", { label: "Correct enabled" });
  await clickConfirm();
  await P.waitDrawerClosed(page);
  await page.waitFor("!!document.querySelector('[data-testid=correct-done]')", { label: "the done message" });
  assert.equal(await P.textOf(page, "[data-testid=correct-done]"), `Corrected: ${BLUE} → ${RED}. 6 units of stock moved. Count ${BLUE}: it now shows -3.`);
  assert.deepEqual(await stock(), { [RED]: 6, [BLUE]: -3, [TEAL]: 2 });
  const recent = await admin.get(`/corrections/recent?invoiceId=${invoiceId}`);
  assert.deepEqual(
    recent.corrections.map((c) => [c.fromSku, c.toSku, c.reason]),
    [
      [BLUE, RED, "It was red after all"],
      [RED, BLUE, "Vendor shipped blue mugs; the bill said red"],
    ]
  );
});

test("tablet width (1024) and 1366: no sideways scrolling", async () => {
  for (const [w, h] of [
    [1024, 768],
    [1366, 900],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    // eslint-disable-next-line no-await-in-loop
    await openInvoicePage();
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 0, `invoice page at ${w}`);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/purchasing/corrections`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("Recent corrections");
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 0, `Corrections page at ${w}`);
  }
});

test("no uncaught page errors during these flows", () => {
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
