"use strict";

// End-to-end: the Invoice Tracker's invoice window before and after the payment move (Release 2), in a real browser
// against the real backend. Before the move the payment log works as today (trash icon, payment fields editable).
// After the move the payments are Purchasing's: the payment fields are locked, Add Payment and Mark Paid save in
// Purchasing, and the trash icon is replaced by "Cancel in Purchasing" (decision R2-1 B), where someone allowed to
// reverse payments cancels it with a reason, and the Invoice Tracker then shows it as removed.
// Every check compares the screen with the API's own answer. Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Harbor Scent Traders";
const NUMBER = "HST-2001";

let stack;
let page;
let admin;
let invoiceId;
let oldRowId;
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const js = (s) => JSON.stringify(s);

// The payment log box inside the open invoice window.
const LOG = `(() => { const h = [...document.querySelectorAll('[role=dialog] .MuiTypography-subtitle2')].find((x) => x.innerText.trim() === 'Payment Log'); return h ? h.closest('.MuiPaper-root') : null; })()`;
const logText = () => page.evaluate(`(${LOG} || { innerText: '' }).innerText`);
const waitLog = (text) => page.waitFor(`(${LOG} || { innerText: '' }).innerText.includes(${js(text)})`, { label: `payment log shows "${text}"` });
const clickLog = async (label) => {
  const ok = await page.evaluate(`(() => { const root = ${LOG}; if (!root) return false;
    const el = [...root.querySelectorAll('button, a')].find((e) => e.textContent.replace(/\\s+/g, ' ').trim() === ${js(label)});
    if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
  if (!ok) throw new Error(`Nothing labelled "${label}" in the payment log`);
};
const fillLog = async (label, value) => {
  const ok = await page.evaluate(`(() => { const root = ${LOG}; if (!root) return 'no log';
    const l = [...root.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)});
    const el = l && document.getElementById(l.htmlFor); if (!el) return 'no field';
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  if (ok !== true) throw new Error(`fill "${label}" in the payment log: ${ok}`);
};
/** Facts about the open window that the employee sees. */
const windowState = () =>
  page.evaluate(`(() => {
    const root = ${LOG};
    const status = [...document.querySelectorAll('[role=dialog] label')].find((l) => l.innerText.trim() === 'Payment Status');
    const links = root ? [...root.querySelectorAll('a')].map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href') })) : [];
    return {
      statusDisabled: !!status && status.classList.contains('Mui-disabled'),
      trashIcons: root ? root.querySelectorAll('svg[data-testid=DeleteIcon]').length : -1,
      buttons: root ? [...root.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
      links,
      lockedHint: document.querySelector('[role=dialog]').innerText.includes('Changed in Purchasing'),
    }; })()`);
const openWindow = async () => {
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText(NUMBER);
  const ok = await page.evaluate(`(() => { const r = [...document.querySelectorAll('tbody tr')].find((x) => x.innerText.includes(${js(NUMBER)})); if (!r) return false; r.click(); return true; })()`);
  assert.ok(ok, "invoice row");
  await page.waitFor(`!!${LOG}`, { label: "the invoice window with its payment log" });
};
const invoice = () => admin.app("GET", `/invoice-tracker/${invoiceId}`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  // Entered in the Invoice Tracker as employees do today: $100 partly paid ($20 when entered), then a $10 payment
  // with a note in the payment log.
  const created = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: NUMBER,
    orderDate: "2026-11-02",
    items: [{ sku: "E2E-ROSE-100", quantity: 10, unitPrice: 10 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
    paymentStatus: "partial",
    paymentDueBy: "2026-12-20",
    partialPaymentAmount: 20,
  });
  invoiceId = created.id;
  await admin.app("POST", `/invoice-tracker/${invoiceId}/partial-payments`, { amount: 10, paymentDate: "2026-11-10", notes: "check 1001" });
  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("before the move the invoice window works as today: trash icon, editable payment status, no Purchasing links", async () => {
  assert.equal((await admin.app("GET", "/invoice-tracker/payment-mode")).paymentsInPurchasing, false);
  const inv = await invoice();
  assert.equal(inv.paymentStatus, "partial");
  assert.equal(inv.paymentsInPurchasing, undefined);
  assert.equal(inv.partialPayments.length, 2);
  assert.equal(inv.totalPaid, 30);
  oldRowId = inv.partialPayments.find((p) => p.notes === "check 1001").id;

  await openWindow();
  await waitLog("check 1001");
  const s = await windowState();
  assert.equal(s.statusDisabled, false);
  assert.equal(s.trashIcons, 2);
  assert.deepEqual(s.links, []);
  assert.ok(!s.buttons.includes("Mark Paid"));
  assert.equal(s.lockedHint, false);
  assert.ok(!(await logText()).includes("Payments are recorded in Purchasing"));
});

test("the move runs", async () => {
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const result = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-IT", reason: "browser test of the Invoice Tracker after the move" });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal((await admin.app("GET", "/invoice-tracker/payment-mode")).paymentsInPurchasing, true);
});

test("after the move: the payment fields are locked, the old payment shows with its note, and the trash icon is a Cancel in Purchasing link", async () => {
  const inv = await invoice();
  await openWindow();
  await waitLog("Payments are recorded in Purchasing");
  await waitLog("check 1001");
  const s = await windowState();
  assert.equal(s.statusDisabled, true);
  assert.equal(s.trashIcons, 0);
  assert.equal(s.lockedHint, true);
  assert.deepEqual(s.links, [
    { text: "Open in Purchasing", href: `/purchasing/invoices/${invoiceId}` },
    ...inv.ledgerPayments.map((p) => ({ text: "Cancel in Purchasing", href: p.purchasingUrl })),
  ]);
  assert.equal(inv.ledgerPayments.length, 2);
  assert.ok(inv.ledgerPayments.every((p) => p.type === "legacy_settlement"));
  assert.ok(s.buttons.includes("Mark Paid") && s.buttons.includes("Add Payment"));
  const text = await logText();
  assert.ok(text.includes("check 1001 · by E2E Admin"), text);
  assert.ok(text.includes("$20.00") && text.includes("$10.00"), text);
  assert.ok(text.includes("Paid: $30.00") && text.includes("Remaining: $70.00"), text);
  await P.shot(page, "it-after-move-window");

  // The old trash route is refused with the link (no change).
  const del = await admin.call("DELETE", `/invoice-tracker/${invoiceId}/partial-payments/${oldRowId}`);
  assert.equal(del.status, 409);
  assert.equal(del.body.code, "cancel_in_purchasing");
  assert.equal((await invoice()).totalPaid, 30);
  assert.equal(del.body.details.purchasingInvoiceUrl, `/purchasing/invoices/${invoiceId}`);
});

test("Add Payment saves a payment in Purchasing, dated today by default", async () => {
  await clickLog("Add Payment");
  await fillLog("Amount", "20");
  await fillLog("Notes", "wire 2002");
  await clickLog("Save");
  await waitLog("wire 2002");
  await waitLog("Remaining: $50.00");
  const inv = await invoice();
  assert.equal(inv.totalPaid, 50);
  assert.equal(inv.remainingBalance, 50);
  assert.equal(inv.paymentStatus, "partial");
  const added = inv.ledgerPayments.find((p) => p.note === "wire 2002");
  assert.ok(added, JSON.stringify(inv.ledgerPayments));
  assert.equal(added.type, "payment");
  assert.equal(added.paymentDate, todayNY());
  assert.equal(added.amount, 20);
});

test("Mark Paid pays the rest in Purchasing and the invoice shows as paid", async () => {
  await clickLog("Mark Paid");
  await waitLog("Records a payment of the remaining $50.00");
  await clickLog("Mark Paid");
  await waitLog("Remaining: $0.00");
  const inv = await invoice();
  assert.equal(inv.paymentStatus, "paid");
  assert.equal(inv.totalPaid, 100);
  assert.equal(inv.remainingBalance, 0);
  assert.equal(inv.ledgerPayments.filter((p) => p.status === "active").length, 4);
  const s = await windowState();
  assert.ok(!s.buttons.includes("Add Payment") && !s.buttons.includes("Mark Paid"), JSON.stringify(s.buttons));
});

test("Cancel in Purchasing opens the old payment there; reversing it with a reason shows it as removed in the Invoice Tracker", async () => {
  const ok = await page.evaluate(`(() => { const root = ${LOG};
    const row = [...root.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Cancel in Purchasing' && a.parentElement.innerText.includes('check 1001'));
    if (!row) return false; row.click(); return true; })()`);
  assert.ok(ok, "Cancel in Purchasing link of the old payment");
  await page.waitFor("/^\\/purchasing\\/payments\\/\\d+$/.test(location.pathname)", { label: "the payment's page in Purchasing" });
  await page.waitForText("From the Invoice Tracker");
  await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Reverse' && !b.disabled)", { label: "Reverse button" });
  await page.clickText("Reverse", { exact: true });
  await P.fillIn(page, P.DRAWER, "Reason", "Entered twice by mistake");
  await P.clickIn(page, P.DRAWER, "Continue");
  await P.clickIn(page, P.DRAWER, "Confirm reversal");
  await page.waitForText("Reversed on");

  const inv = await invoice();
  assert.equal(inv.totalPaid, 90);
  assert.equal(inv.remainingBalance, 10);
  assert.equal(inv.paymentStatus, "partial");
  const old = inv.ledgerPayments.find((p) => p.note === "check 1001");
  assert.equal(old.type, "legacy_settlement");
  assert.equal(old.status, "reversed");
  assert.equal(old.reversalReason, "Entered twice by mistake");

  await openWindow();
  await waitLog("Removed from this invoice");
  const text = await logText();
  assert.ok(text.includes(`Removed from this invoice on ${old.reversedOn}: Entered twice by mistake`), text);
  assert.ok(text.includes("Remaining: $10.00"), text);
  const s = await windowState();
  // Only the three payments still on the invoice can be cancelled; the removed one stays in the history.
  assert.equal(s.links.filter((l) => l.text === "Cancel in Purchasing").length, 3);
  assert.ok(s.buttons.includes("Mark Paid") && s.buttons.includes("Add Payment"));
  await P.shot(page, "it-after-move-removed");
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
