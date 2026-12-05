"use strict";

// End-to-end: decision R2-5 (owner, Dec 4) in a real browser against the real backend. A paid invoice is given
// items it had that weren't entered (the Invoice Tracker's retroactive items button) after the payment move. It
// stays paid; Purchasing flags it as "total changed" and asks what to do. The employee keeps it as paid with a
// reason, adds stock for an item added later that was received but never counted, undoes the decision, and then
// adds the difference to what's owed. The Invoice Tracker's window shows each state.
// Every check compares the screen with the API's own answer or the database. Vendors, invoices, products and amounts
// are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Lantern Bay Perfumery";
const NUMBER = "LBP-3001";
const ROSE = "E2E-ROSE-100";
const CEDAR = "E2E-CEDAR-50";
const AMBER = "E2E-AMBER-30";
const REGION = '[aria-label="Total changed"]';

let stack;
let page;
let admin;
let invoiceId;
const js = (s) => JSON.stringify(s);

const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const detail = () => admin.get(`/invoices/${invoiceId}`);
const laterItems = () => admin.get(`/receiving/invoices/${invoiceId}/later-items`);
const stock = async () => {
  const [rows] = await stack.db.sequelize.query("SELECT sku, quantity FROM Products WHERE sku IN (:skus) ORDER BY sku", { replacements: { skus: [ROSE, CEDAR, AMBER] } });
  return Object.fromEntries(rows.map((r) => [r.sku, Number(r.quantity)]));
};
/** Receives every waiting row of the invoice at the quantity on the invoice (as the inbound screen does). */
const receiveAll = async (opts = {}) => {
  const review = await it("POST", `/${invoiceId}/inbound-review`, opts);
  const waiting = review.rows.filter((r) => r.resolutionStatus !== "inbounded");
  for (const row of waiting) {
    // eslint-disable-next-line no-await-in-loop
    await it("POST", `/${invoiceId}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty });
  }
  await it("POST", `/${invoiceId}/inbound-submit`, { rowIds: waiting.map((r) => r.id) });
};

// The payment log box inside the Invoice Tracker's invoice window.
const LOG = `(() => { const h = [...document.querySelectorAll('[role=dialog] .MuiTypography-subtitle2')].find((x) => x.innerText.trim() === 'Payment Log'); return h ? h.closest('.MuiPaper-root') : null; })()`;
const logText = () => page.evaluate(`(${LOG} || { innerText: '' }).innerText`);
const waitLog = (text) => page.waitFor(`(${LOG} || { innerText: '' }).innerText.includes(${js(text)})`, { label: `payment log shows "${text}"` });
const openWindow = async () => {
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText(NUMBER);
  const ok = await page.evaluate(`(() => { const r = [...document.querySelectorAll('tbody tr')].find((x) => x.innerText.includes(${js(NUMBER)})); if (!r) return false; r.click(); return true; })()`);
  assert.ok(ok, "invoice row");
  await page.waitFor(`!!${LOG}`, { label: "the invoice window with its payment log" });
};
const openInvoicePage = async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${invoiceId}`);
  await page.waitForText(NUMBER);
  await page.waitForText("Items added later");
  await page.waitFor("[...document.querySelectorAll('table')].some((t) => t.getAttribute('aria-label') === 'Items added later' && t.querySelectorAll('tbody tr').length > 0)", { label: "the items added later, loaded" });
};
const regionText = () => P.textOf(page, REGION);
// A timestamp as the screens show its day: the local date (an item added at 10 PM in New York on Dec 4 is "Dec 4").
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const localDay = (iso) => {
  const d = new Date(iso);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: ROSE, brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 5 });
      await db.Products.create({ sku: CEDAR, brand: "Test Brand", itemName: "Cedar Mist", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await db.Products.create({ sku: AMBER, brand: "Test Brand", itemName: "Amber Night", sizeOz: "1", sizeMl: "30", category: "Fragrance", quantity: 7 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  // Entered, paid and received in the Invoice Tracker as employees do today: 10 Rose at $10 ($100), paid Oct 15.
  const form = {
    vendorName: VENDOR,
    invoiceNumber: NUMBER,
    orderDate: "2026-10-02",
    items: [{ sku: ROSE, quantity: 10, unitPrice: 10 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
    paymentStatus: "paid",
    paymentDate: "2026-10-15",
  };
  invoiceId = (await it("POST", "", form)).id;
  await it("PUT", `/${invoiceId}`, { ...form, shipmentStatus: "received", receivedDate: "2026-10-20", itemCheckStatus: "verified" });
  await receiveAll({ skipQuantityOnInbound: false });
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 15 });

  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-5", reason: "browser test of a changed total" });
  assert.equal(move.applied, true, JSON.stringify(move));

  // After the move: reopened, and items it had that weren't entered: 2 Cedar at $18.25 and 3 Amber at $30
  // (+$126.50). Received the usual way; the invoice is record-only from then on, so no stock is added.
  await it("POST", `/${invoiceId}/reopen`);
  await it("POST", `/${invoiceId}/items/retroactive`, {
    items: [
      { sku: CEDAR, itemName: "Cedar Mist", quantity: 2, unitPrice: 18.25 },
      { sku: AMBER, itemName: "Amber Night", quantity: 3, unitPrice: 30 },
    ],
  });
  await receiveAll();
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 0, [ROSE]: 15 });

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("the Invoice Tracker window: still paid, with a note that the total changed and Purchasing decides", async () => {
  const inv = await it("GET", `/${invoiceId}`);
  assert.equal(inv.paymentStatus, "paid");
  assert.equal(inv.remainingBalance, 0);
  assert.equal(inv.totalChangeAwaitingDecision, 126.5);
  assert.equal(inv.keptNotOwed, 0);

  await openWindow();
  await waitLog("The total changed by +$126.50 (items added later)");
  const text = await logText();
  assert.ok(text.includes("Someone with Purchasing access decides whether it should"), text);
  assert.ok(!text.includes("isn't owed"), text);
  await P.shot(page, "r2-5-it-before-decision");
});

test("Purchasing's invoice page asks what should happen, and lists the items added later", async () => {
  const d = await detail();
  assert.equal(d.status, "paid");
  assert.equal(d.totalCents, 22650);
  assert.equal(d.scheduledCents, 10000);
  assert.equal(d.needsResync, true);
  // The invoice's items in the order entered; the original Rose line isn't marked.
  assert.deepEqual(
    d.items.map((i) => [i.sku, !!i.addedLater]),
    [
      [ROSE, false],
      [CEDAR, true],
      [AMBER, true],
    ]
  );

  await openInvoicePage();
  await page.waitFor(`!!document.querySelector(${js(REGION)})`, { label: "the total-changed panel" });
  const text = await regionText();
  assert.ok(text.includes("The total changed. What should happen?"), text);
  assert.ok(text.includes(`The invoice now totals ${P.money(22650)}, but its schedule is for ${P.money(10000)}: +${P.money(12650)}`), text);
  assert.ok(text.includes("It stays paid until you decide."), text);
  assert.ok(text.includes(`2 × ${CEDAR}`) && text.includes(`3 × ${AMBER}`), text);
  assert.ok(text.includes("Keep it as paid") && text.includes(`Add ${P.money(12650)} to what's owed`), text);

  const rows = await P.rowsOf(page, "Items added later");
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows[0].includes(AMBER) && rows[0].includes("Received, not in stock"), rows[0]);
  assert.ok(rows[1].includes(CEDAR) && rows[1].includes("Received, not in stock"), rows[1]);
  // Dates of when items were added are the local day, not the UTC one.
  const addedDay = localDay(d.items.find((i) => i.sku === CEDAR).addedLaterAt);
  assert.ok(rows[1].includes(`| ${addedDay} |`), `${rows[1]} (expected ${addedDay})`);
  assert.ok((await P.textOf(page, "main") || await P.textOf(page, "body")).includes(`Added later ${addedDay}`), addedDay);
  await P.shot(page, "r2-5-purchasing-total-changed");
});

test("Keep it as paid, with a reason: the question goes away and the decision is listed", async () => {
  await P.clickIn(page, REGION, "Keep it as paid");
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the keep drawer" });
  const drawer = await P.textOf(page, P.DRAWER);
  assert.ok(drawer.includes(`${P.money(12650)} isn't added to what's owed`), drawer);
  await P.fillIn(page, P.DRAWER, "Why isn't it owed?", "Free samples from the vendor, not billed");
  await P.clickIn(page, P.DRAWER, "Keep it as paid");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!document.querySelector(${js(REGION)})`, { label: "the total-changed panel goes away" });
  await page.waitForText("Changes to the total");

  const rows = await P.rowsOf(page, "Changes to the total");
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.ok(rows[0].includes(`+${P.money(12650)} | ${P.money(22650)} | Free samples from the vendor, not billed | Not owed`), rows[0]);
  assert.ok(rows[0].includes("E2E Admin"), rows[0]);

  const d = await detail();
  assert.equal(d.status, "paid");
  assert.equal(d.needsResync, false);
  assert.equal(d.keptCents, 12650);
  assert.equal(d.scheduledCents, 10000);
  assert.deepEqual(
    d.keptDifferences.map((k) => [k.amountCents, k.status, k.reason]),
    [[12650, "active", "Free samples from the vendor, not billed"]]
  );
  await P.shot(page, "r2-5-purchasing-kept");
});

test("Add to stock for one item added later: stock goes up by what was received, once", async () => {
  await P.clickInRow(page, "Items added later", CEDAR, `Add 2 ${CEDAR} to stock`);
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the add-stock drawer" });
  const drawer = await P.textOf(page, P.DRAWER);
  assert.ok(drawer.includes(`2 × ${CEDAR}: stock 0 → 2`), drawer);
  assert.ok(drawer.includes("This can't be undone here"), drawer);
  await P.clickIn(page, P.DRAWER, "Add to stock");
  await P.waitDrawerClosed(page);
  await page.waitFor(
    `(() => { const t = [...document.querySelectorAll('table')].find((x) => x.getAttribute('aria-label') === 'Items added later');
      const r = t && [...t.querySelectorAll('tbody tr')].find((x) => x.innerText.includes(${js(CEDAR)}));
      return !!r && r.innerText.includes('Added 2 on'); })()`,
    { label: "Cedar shows its stock added" }
  );

  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 2, [ROSE]: 15 });
  const later = await laterItems();
  assert.deepEqual(
    later.rows.map((r) => [r.sku, r.state, r.stockAddedQty, r.stockNow]),
    [
      [AMBER, "not_in_stock", null, 7],
      [CEDAR, "stock_added", 2, 2],
    ]
  );
  const rows = await P.rowsOf(page, "Items added later");
  assert.ok(rows[0].includes("Received, not in stock") && rows[0].includes("Add to stock"), rows[0]);
  assert.ok(!rows[1].includes("Add to stock"), rows[1]);
  // Only one item is left to add, so the "Add all" button is gone.
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => /^Add all \\d+ received to stock$/.test(b.textContent.trim()))"), false);
  await P.shot(page, "r2-5-purchasing-stock-added");
});

test("the Invoice Tracker window after the decision: still paid, and says how much of the total isn't owed", async () => {
  const inv = await it("GET", `/${invoiceId}`);
  assert.equal(inv.paymentStatus, "paid");
  assert.equal(inv.totalChangeAwaitingDecision, null);
  assert.equal(inv.keptNotOwed, 126.5);

  await openWindow();
  await waitLog("$126.50 of this invoice's total isn't owed (decided in Purchasing, with the reason there).");
  assert.ok(!(await logText()).includes("The total changed by"));
  await P.shot(page, "r2-5-it-after-decision");
});

test("Undo, with a reason: the question comes back and the decision stays in the history", async () => {
  await openInvoicePage();
  await page.waitForText("Changes to the total");
  await P.clickInRow(page, "Changes to the total", "Not owed", `Undo keeping ${P.money(12650)} out of what's owed`);
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the undo drawer" });
  await P.fillIn(page, P.DRAWER, "Reason", "The vendor will bill these after all");
  await P.clickIn(page, P.DRAWER, "Undo");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!!document.querySelector(${js(REGION)})`, { label: "the total-changed panel comes back" });

  const rows = await P.rowsOf(page, "Changes to the total");
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.ok(rows[0].includes("Undone "), rows[0]);
  assert.ok(!rows[0].includes("Not owed"), rows[0]);

  const d = await detail();
  assert.equal(d.status, "paid");
  assert.equal(d.needsResync, true);
  assert.equal(d.keptCents, 0);
  assert.deepEqual(
    d.keptDifferences.map((k) => [k.status, k.cancelReason]),
    [["cancelled", "The vendor will bill these after all"]]
  );
});

test("Add the difference to what's owed: the invoice becomes partly paid, in both screens", async () => {
  await P.clickIn(page, REGION, `Add ${P.money(12650)} to what's owed`);
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the sync drawer" });
  await P.clickIn(page, P.DRAWER, "Update what's owed");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!document.querySelector(${js(REGION)})`, { label: "the total-changed panel goes away" });

  const d = await detail();
  assert.equal(d.needsResync, false);
  assert.equal(d.scheduledCents, 22650);
  assert.equal(d.openCents, 12650);
  assert.equal(d.status, "partially_paid");

  const inv = await it("GET", `/${invoiceId}`);
  assert.equal(inv.paymentStatus, "partial");
  assert.equal(inv.totalPaid, 100);
  assert.equal(inv.remainingBalance, 126.5);
  assert.equal(inv.totalChangeAwaitingDecision, null);
  assert.equal(inv.keptNotOwed, 0);

  await openWindow();
  await waitLog("Remaining: $126.50");
  const text = await logText();
  assert.ok(!text.includes("The total changed by") && !text.includes("isn't owed"), text);
  // Stock was added once and only for Cedar.
  assert.deepEqual(await stock(), { [AMBER]: 7, [CEDAR]: 2, [ROSE]: 15 });
  await P.shot(page, "r2-5-it-owed");
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
