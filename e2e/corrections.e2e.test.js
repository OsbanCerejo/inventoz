"use strict";

// End-to-end: Corrections (Release 5.3, decisions SC-1 to SC-6; quantity and price since Dec 19), in a real browser
// against the real backend, with the payment move, the invoice-entry opening and the receiving opening run as in production. Every check compares the
// screen with the API's own answer.
// - SC-1, SC-2: the area is turned on in Settings, where its audience can only be admins; someone else can't reach it.
// - The admin finds the invoice, opens its lines and corrects one: Check shows what will change (the API's preview,
//   nothing kept), a reason is required, and the stock, records and averages move.
// - SC-4, SC-6: correcting it back while the product is short asks the admin to confirm it goes below zero.
// - Quantity and price: typed wrong, counted wrong, stock already fixed by hand, and a paid invoice that stays paid.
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
const GREEN = "E2E-MUG-GREEN";
const GREY = "E2E-MUG-GREY";

let stack;
let page;
let admin;
let staff;
let invoiceId;
let redRowId;
let typedId; // 100 typed for 10, unpaid
let paidId; // paid in full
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
const openInvoicePage = async (id = invoiceId, lines = 2) => {
  await page.goto(`${stack.appUrl}/purchasing/corrections/${id}`);
  await page.waitFor(`!!document.querySelector('table[aria-label=${js(LINES)}]') && document.querySelectorAll('table[aria-label=${js(LINES)}] tbody tr').length === ${lines}`, {
    label: "the invoice's lines",
  });
};
const stockOf = async (sku) => Number((await stack.db.sequelize.query("SELECT quantity FROM Products WHERE sku = :sku", { replacements: { sku } }))[0][0].quantity);
const openLine = async (id, sku) => {
  await openInvoicePage(id, 1);
  await P.clickInRow(page, LINES, sku, `Correct ${sku}`);
  await drawerHas("Quantity received");
};
/** Clicks Check and waits for the figures of what is typed now. */
const check = async () => {
  await P.clickIn(page, P.DRAWER, "Check what changes");
  await settled();
};
const settled = () =>
  page.waitFor("(() => { const p = document.querySelector('[data-testid=correct-preview]'); return !!p && getComputedStyle(p).opacity === '1'; })()", { label: "the preview" });
/** The invoice's amounts in the panel: { label: value }. */
const moneyShown = () =>
  page.evaluate(
    "Object.fromEntries([...document.querySelectorAll('[data-testid=correct-money] dt')].map((t) => [t.innerText.trim(), t.nextElementSibling.innerText.trim()]))"
  );
const tick = async (label) => {
  const ok = await page.evaluate(`(() => { const l = [...document.querySelectorAll(${js(`${P.DRAWER} label`)})].find((x) => x.innerText.trim() === ${js(label)}); if (!l) return false; l.click(); return true; })()`);
  assert.equal(ok, true, label);
};
const save = async (reason) => {
  await P.fillIn(page, P.DRAWER, "Why is this line corrected?", reason);
  await page.waitFor("(() => { const b = document.querySelector('[data-testid=correct-confirm]'); return !!b && !b.disabled; })()", { label: "Correct enabled" });
  await clickConfirm();
  await P.waitDrawerClosed(page);
  await page.waitFor("!!document.querySelector('[data-testid=correct-done]')", { label: "the done message" });
  return P.textOf(page, "[data-testid=correct-done]");
};
/** The preview rows as the panel shows them: product, stock, average cost. */
const previewRows = () =>
  page.evaluate(
    "[...document.querySelectorAll('[data-testid=correct-preview] tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.replace(/\\s+/g, ' ').trim()))"
  );
const money = (amount) => (amount === null ? "none" : P.money(Math.round(amount * 100)));
const expectedRows = (preview) =>
  preview.products.map((p) => [
    p.role === "same" ? p.sku : `${p.sku} ${p.role === "wrong" ? "Entered by mistake" : preview.toProductName}`,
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
      await db.Products.create({ sku: GREEN, brand: "Larkspur", itemName: "Green Mug 12oz", sizeOz: "12", sizeMl: "355", category: "Kitchen", quantity: 5 });
      await db.Products.create({ sku: GREY, brand: "Larkspur", itemName: "Grey Mug 12oz", sizeOz: "12", sizeMl: "355", category: "Kitchen", quantity: 5 });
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
  const enter = async (invoiceNumber, items, extra = {}) =>
    (
      await admin.app("POST", "/invoice-tracker", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-12-01",
        shipmentStatus: "received",
        receivedDate: "2026-12-07",
        itemCheckStatus: "verified",
        items,
        miscellaneousAmount: 0,
        shippingAmount: 0,
        ...extra,
      })
    ).id;
  typedId = await enter("LKC-3002", [{ sku: GREEN, quantity: 100, unitPrice: 6 }]);
  paidId = await enter("LKC-3003", [{ sku: GREY, quantity: 10, unitPrice: 6 }], { paymentStatus: "paid", paymentDate: "2026-12-08" });

  const { sequelize } = stack.db;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const { createReceivingOpening } = require(path.join(BACKEND, "modules", "purchasing", "receiving", "public"));
  assert.equal((await createPaymentMove({ sequelize }).apply({ approvalRef: "E2E-R53-MOVE", reason: "browser test of Release 5.3" })).applied, true);
  assert.equal((await createInvoiceEntryOpening({ sequelize }).apply({ approvalRef: "E2E-R53-ENTRY", reason: "browser test of Release 5.3" })).applied, true);
  assert.equal((await createReceivingOpening({ sequelize }).apply({ approvalRef: "E2E-R53-OPEN", reason: "browser test of Release 5.3" })).applied, true);

  // Received in Purchasing, as invoiced, into stock.
  const receive = async (id) => {
    const started = await admin.post(`/receiving/invoices/${id}/start`, { recordOnly: false });
    for (const line of started.lines) {
      // eslint-disable-next-line no-await-in-loop
      await admin.post(`/receiving/invoices/${id}/lines/${line.rowId}/count`, { countedQty: line.expectedQty });
    }
    await admin.post(`/receiving/invoices/${id}/receive`, { rowIds: started.lines.map((l) => l.rowId) }, { "Idempotency-Key": P.requestKey() });
    return started;
  };
  redRowId = (await receive(invoiceId)).lines.find((l) => l.sku === RED).rowId;
  await receive(typedId);
  await receive(paidId);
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
  await page.waitForText("Fix the SKU, quantity or price of a line once anything on its invoice is received.");
  await page.waitForText("No corrections yet.");
  await P.fillIn(page, "form", "Invoice number", "LKC-3001");
  await page.clickText("Find", { exact: true });
  await page.waitFor("!!document.querySelector('table[aria-label=\"Invoices found\"]') && document.querySelector('table[aria-label=\"Invoices found\"]').innerText.includes('LKC-3001')", {
    label: "the invoice found",
  });
  const found = await admin.get("/corrections/invoices?q=LKC-3001");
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
  assert.equal(red, `${RED} Larkspur Red Mug 12oz | $5.00 | 6 | 6 | Received | 6 | Correct`);
  assert.deepEqual([redApi.receivedQty, redApi.stockQty, redApi.correctable], [6, 6, true]);
  assert.equal(api.invoice.locked, true);
});

test("the SKU: Check shows the API's preview and keeps nothing; a reason is required; the correction moves stock and records", async () => {
  await openInvoicePage();
  await P.clickInRow(page, LINES, RED, `Correct ${RED}`);
  await drawerHas("Quantity received");
  assert.equal(await page.evaluate("document.querySelector('[data-testid=correct-check]').disabled"), true, "nothing typed yet");
  await P.fillIn(page, P.DRAWER, "SKU", "e2e-mug-blue");
  await check();
  const preview = await admin.post("/corrections/preview", { invoiceId, rowId: redRowId, fromSku: RED, sku: BLUE });
  assert.deepEqual(await previewRows(), expectedRows(preview));
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=correct-money]')"), false, "the SKU alone changes no money");
  assert.deepEqual(await stock(), { [RED]: 6, [BLUE]: 2, [TEAL]: 2 }, "Check keeps nothing");
  assert.equal(await confirmEnabled(), false, "no reason yet");
  await P.fillIn(page, P.DRAWER, "Why is this line corrected?", "Vendor shipped blue mugs; the bill said red");
  await page.waitFor("(() => { const b = document.querySelector('[data-testid=correct-confirm]'); return !!b && !b.disabled; })()", { label: "Correct enabled" });
  assert.equal(await P.textOf(page, "[data-testid=correct-confirm]"), "Correct");
  await shot("r53-correct-preview");

  await clickConfirm();
  await P.waitDrawerClosed(page);
  await page.waitFor("!!document.querySelector('[data-testid=correct-done]')", { label: "the done message" });
  assert.equal(await P.textOf(page, "[data-testid=correct-done]"), `${RED} corrected. SKU ${RED} → ${BLUE}. Stock: ${RED} 6 → 0, ${BLUE} 2 → 8.`);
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
  assert.match(listed, new RegExp(`\\| E2E Admin \\| ${RED} → ${BLUE} \\| — \\| ${RED} −6 ${BLUE} \\+6 \\| Vendor shipped blue mugs; the bill said red$`));
  await shot("r53-corrections-invoice");
});

test("SC-4, SC-6: correcting it back while the product is short asks the admin to confirm it goes below zero", async () => {
  await stack.db.sequelize.query("UPDATE Products SET quantity = 3 WHERE sku = :sku", { replacements: { sku: BLUE } }); // five were sold
  await openInvoicePage();
  await P.clickInRow(page, LINES, BLUE, `Correct ${BLUE}`);
  await drawerHas("Quantity received");
  await P.fillIn(page, P.DRAWER, "SKU", RED);
  await P.clickIn(page, P.DRAWER, "Check what changes");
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
  assert.equal(await P.textOf(page, "[data-testid=correct-done]"), `${BLUE} corrected. SKU ${BLUE} → ${RED}. Stock: ${BLUE} 3 → -3, ${RED} 0 → 6. Count ${BLUE}: it now shows -3.`);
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

test("100 typed for 10: the quantities are fixed on the bill and in the receipt; stock, cost and what is owed follow", async () => {
  await openLine(typedId, GREEN);
  await P.fillIn(page, P.DRAWER, "Quantity on the invoice", "10");
  await drawerHas("Why received differs");
  assert.equal(await page.evaluate("document.querySelector('[data-testid=correct-check]').disabled"), true, "100 received against 10 needs a reason");
  await P.fillIn(page, P.DRAWER, "Quantity received", "10");
  await page.waitFor(`!document.querySelector(${js(P.DRAWER)}).innerText.includes("Why received differs")`, { label: "no reason needed" });
  await check();
  const line = (await admin.get(`/corrections/invoices/${typedId}`)).lines[0];
  const preview = await admin.post("/corrections/preview", { invoiceId: typedId, rowId: line.rowId, invoiceQty: 10, receivedQty: 10 });
  assert.deepEqual(await previewRows(), expectedRows(preview));
  assert.deepEqual(await previewRows(), [[GREEN, "105 → 15", "$6.00"]]);
  assert.deepEqual(await moneyShown(), { "Invoice total": "$600.00 → $60.00", "Still owed": "$600.00 → $60.00" });
  await shot("corrections-quantity");
  // Typing something else takes the figures away until it is checked again.
  await P.fillIn(page, P.DRAWER, "Unit price", "6.5");
  await page.waitFor("!document.querySelector('[data-testid=correct-preview]')", { label: "figures of something else are gone" });
  await P.fillIn(page, P.DRAWER, "Unit price", "6.00");
  await settled();
  assert.equal(await save("Typed 100 instead of 10"), `${GREEN} corrected. On the invoice 100 → 10, Received 100 → 10. Stock: ${GREEN} 105 → 15.`);
  assert.equal(await stockOf(GREEN), 15);
  assert.equal((await admin.get(`/invoices/${typedId}`)).openCents, 6000);
  await page.waitFor(`document.querySelector('table[aria-label=Corrections]')?.innerText.includes("Typed 100")`, { label: "the correction listed" });
  const [listed] = await P.rowsOf(page, "Corrections");
  assert.match(listed, new RegExp(`\\| E2E Admin \\| ${GREEN} \\| On the invoice 100 → 10 Received 100 → 10 \\| ${GREEN} −90 \\| Typed 100 instead of 10$`));
  await shot("corrections-quantity-done");
});

test("counted wrong, and the stock already fixed by hand: the panel says so, and the stock is left alone", async () => {
  await admin.app("PUT", "/products", { sku: GREEN, quantity: 13, expectedQuantity: 15 });
  await openLine(typedId, GREEN);
  await P.fillIn(page, P.DRAWER, "Quantity received", "8");
  await drawerHas("Why received differs");
  await P.selectIn(page, P.DRAWER, "Why received differs", "Counting error");
  await check();
  assert.match(await P.textOf(page, "[data-testid=correct-hand-changes]"), new RegExp(`${GREEN} 15 → 13, .*E2E Admin`));
  assert.deepEqual((await previewRows())[0][1], "13 → 11");
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=correct-money]')"), false, "the bill doesn't change");
  await shot("corrections-hand-changes");
  await tick("Change the stock");
  await page.waitFor("document.querySelector('[data-testid=correct-preview] tbody td:nth-child(2)').innerText.trim() === '13'", { label: "the stock left alone" });
  await settled();
  assert.match(await save("Two were missing from the box"), /Received 10 → 8\. The stock was left as it was\.$/);
  assert.equal(await stockOf(GREEN), 13);
  const [line] = (await admin.get(`/corrections/invoices/${typedId}`)).lines;
  assert.deepEqual([line.expectedQty, line.receivedQty, line.differenceReason], [10, 8, "counting_error"]);
});

test("a paid invoice: a higher price leaves it paid, unless the admin ticks that the difference is owed", async () => {
  await openLine(paidId, GREY);
  await P.fillIn(page, P.DRAWER, "Unit price", "6.50");
  await check();
  assert.deepEqual(await moneyShown(), { "Invoice total": "$60.00 → $65.00", Paid: "$60.00", "Still owed": "$0.00" });
  await tick(`The extra $5.00 is owed to ${VENDOR}`);
  await page.waitFor("document.querySelector('[data-testid=correct-money]').innerText.includes('$0.00 → $5.00')", { label: "owed now" });
  await settled();
  await shot("corrections-paid-owed");
  await tick(`The extra $5.00 is owed to ${VENDOR}`);
  await page.waitFor("!document.querySelector('[data-testid=correct-money]').innerText.includes('$5.00\\n') && !document.querySelector('[data-testid=correct-money]').innerText.includes('→ $5.00')", { label: "kept as paid" });
  await settled();
  await save("The bill said 6.50");
  const invoice = await admin.get(`/invoices/${paidId}`);
  assert.deepEqual([invoice.status, invoice.openCents, invoice.totalCents, invoice.needsResync], ["paid", 0, 6500, false]);
  // Lower than the $60.00 paid: it stays paid, and the panel says where the $10.00 paid too much goes.
  await openLine(paidId, GREY);
  await P.fillIn(page, P.DRAWER, "Unit price", "5");
  await check();
  assert.match(await P.textOf(page, "[data-testid=correct-money]"), new RegExp(`The invoice stays paid\\. If ${VENDOR} owes you the \\$10\\.00, record it as a vendor credit\\.`));
  await shot("corrections-paid-lower");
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
