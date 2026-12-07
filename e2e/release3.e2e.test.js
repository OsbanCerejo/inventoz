"use strict";

// End-to-end: Release 3 (credits, refunds and holds) in a real browser against the real backend. The invoice is
// entered in the Invoice Tracker before the payment move, as employees did; then the move and the opening step run
// as in production (their real modules). Every check compares the screen with the API's own answer.
// - Decision R3-5 A: an admin undoes a refund from its page in two steps, with a reason; the amount goes back to the
//   credit, whose page lists the refund as undone.
// - Decision R3-1 B: the Invoice Tracker's invoice window says how much of what is paid is vendor credit.
// Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Bayview Scent Supply";
const NUMBER = "BSS-3001";

let stack;
let page;
let admin;
let invoiceId;
let vendorId;
let credit; // the $500 credit (API answer)
let refund; // the $350 refund recorded in error (API answer)
const js = (s) => JSON.stringify(s);
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const write = (p, body = {}) => admin.post(p, body, { "Idempotency-Key": P.requestKey() });

/** The status labels next to the page title that starts with `title`. */
const HEADER_CHIPS = "(title) => { const h = [...document.querySelectorAll('h2')].find((x) => x.innerText.trim().startsWith(title)); return h ? [...h.parentElement.children].filter((e) => e !== h).map((e) => e.innerText.trim()) : []; }";

// The payment log box inside the open Invoice Tracker window.
const LOG = `(() => { const h = [...document.querySelectorAll('[role=dialog] .MuiTypography-subtitle2')].find((x) => x.innerText.trim() === 'Payment Log'); return h ? h.closest('.MuiPaper-root') : null; })()`;
const logText = () => page.evaluate(`(${LOG} || { innerText: '' }).innerText`);
const waitLog = (text) => page.waitFor(`(${LOG} || { innerText: '' }).innerText.includes(${js(text)})`, { label: `payment log shows "${text}"` });

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "reports", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  // In the Invoice Tracker before the move: $1,000 with $200 paid when entered, due in 20 days.
  const created = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: NUMBER,
    orderDate: addDays(todayNY(), -10),
    items: [{ sku: "E2E-ROSE-100", quantity: 10, unitPrice: 100 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
    paymentStatus: "partial",
    paymentDueBy: addDays(todayNY(), 20),
    partialPaymentAmount: 200,
  });
  invoiceId = created.id;
  vendorId = (await admin.app("GET", `/invoice-tracker/${invoiceId}`)).vendorId;

  // The payment move and the opening step, with their real modules, as the owner runs them in production.
  const { createPaymentMove, createCreditsOpening } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R3-MOVE", reason: "browser test of Release 3" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opened = await createCreditsOpening({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R3-OPEN", reason: "browser test of Release 3" });
  assert.equal(opened.applied, true, JSON.stringify(opened));

  // A $500 credit for damaged goods, not applied yet, and a refund typed as $350 when the vendor sent $300.
  credit = (await write("/credits", { vendorId, amountCents: 50000, categoryCode: "damaged_goods", memoNumber: "CM-3001" })).transaction;
  refund = (await write("/refunds", { refundOfId: credit.id, amountCents: 35000, method: "check", reference: "check 7781" })).transaction;

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("R3-5: an admin undoes a refund in two steps; its amount goes back to the credit", async () => {
  await page.goto(`${stack.appUrl}/purchasing/payments/${refund.id}`);
  await page.waitForText(`Refund received ${refund.number}`);
  await page.waitForText(credit.number); // "Refund of" names the credit it came from
  await page.evaluate("window.__e2eDialogs = 0; window.confirm = () => { window.__e2eDialogs += 1; return true; }; window.alert = () => { window.__e2eDialogs += 1; };");
  await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Undo refund' && !b.disabled)", { label: "Undo refund button" });
  await page.clickText("Undo refund", { exact: true });
  await page.waitForText(`Undo refund ${refund.number}`);
  await P.fillIn(page, P.DRAWER, "Reason", "Typed $350, the vendor sent $300");
  await P.clickIn(page, P.DRAWER, "Continue");
  await page.waitForText(`${refund.number} for ${P.money(35000)} will be marked undone`);
  await page.waitForText(`${P.money(35000)} goes back to ${credit.number}`);
  assert.equal((await admin.get(`/payments/${refund.id}`)).status, "posted", "nothing happens before the second step");
  // The drawer sits wholly inside the window (once its slide-in has finished) and the page doesn't scroll sideways.
  await page.waitFor(
    "(() => { const d = [...document.querySelectorAll('.MuiDrawer-paper')].pop(); if (!d) return false; const r = d.getBoundingClientRect(); return r.left >= 0 && Math.round(r.right) <= window.innerWidth; })()",
    { label: "the drawer fully inside the window" }
  );
  assert.ok(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), "no sideways scrolling");
  await P.shot(page, "r3-undo-refund-confirm");
  await P.clickIn(page, P.DRAWER, "Confirm undo");
  await P.waitDrawerClosed(page);
  await page.waitFor(`(${HEADER_CHIPS})(${js(`Refund received ${refund.number}`)}).includes("Undone")`, { label: "Undone in the header" });
  await page.waitForText("The amount went back to");
  assert.equal(await page.evaluate("window.__e2eDialogs"), 0);
  // The button is gone once undone.
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Undo refund')"), false);

  const r = await admin.get(`/payments/${refund.id}`);
  assert.equal(r.status, "reversed");
  assert.equal(r.statusReason, "Typed $350, the vendor sent $300");
  const c = await admin.get(`/payments/${credit.id}`);
  assert.equal(c.unappliedCents, 50000);
  assert.equal(c.refundedCents, 0);

  // The credit's page lists the refund as undone, and shows the whole $500 unused again.
  await page.goto(`${stack.appUrl}/purchasing/payments/${credit.id}`);
  await page.waitForText(`Credit ${credit.number}`);
  await page.waitForText("Refunds");
  const text = await page.evaluate("document.body.innerText");
  assert.ok(text.includes(`${refund.number} · ${P.money(35000)}`) && /undone/.test(text), text);
  assert.ok(text.includes(P.money(50000)), text);
  await P.shot(page, "r3-credit-after-undo");
});

test("R3-1: the Invoice Tracker window says how much of what is paid is vendor credit", async () => {
  await write(`/payments/${credit.id}/allocations`, { allocations: [{ invoiceId, amountCents: 10000 }] });
  const inv = await admin.app("GET", `/invoice-tracker/${invoiceId}`);
  assert.equal(inv.vendorCreditApplied, 100);
  assert.equal(inv.totalPaid, 300);

  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText(NUMBER);
  const ok = await page.evaluate(`(() => { const r = [...document.querySelectorAll('tbody tr')].find((x) => x.innerText.includes(${js(NUMBER)})); if (!r) return false; r.click(); return true; })()`);
  assert.ok(ok, "invoice row");
  await waitLog("Includes a $100.00 vendor credit.");
  const text = await logText();
  assert.ok(text.includes("Paid: $300.00") && text.includes("Remaining: $700.00"), text);
  assert.ok(text.includes("Vendor credit"), text);
  const link = await page.evaluate(`(() => { const a = [...${LOG}.querySelectorAll('a')].find((x) => x.textContent.trim() === 'See Purchasing.'); return a ? a.getAttribute('href') : null; })()`);
  assert.equal(link, `/purchasing/invoices/${invoiceId}`);
  await P.shot(page, "r3-it-vendor-credit");
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
