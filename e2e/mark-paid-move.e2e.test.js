"use strict";

// End-to-end: Release 2 part 9 in a real browser against the real backend, after the payment move.
// - "Move to another invoice" (FB-013): a payment put on the wrong invoice is moved, in part, to the right one from
//   the invoice page; both invoices, the payment page and the Invoice Tracker window show where it went.
// - "Mark paid" (FB-012): one click pays everything open on an invoice, dated today, with an optional method and
//   reference; the Invoice Tracker shows it paid.
// Every check compares the screen with the API's own answer. Vendors, invoices and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Cobalt Coast Fragrances";
const WRONG = "CC-4001";
const RIGHT = "CC-4002";

let stack;
let page;
let admin;
const ids = {};
let payment;
const js = (s) => JSON.stringify(s);
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shown = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;

const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const detail = (id) => admin.get(`/invoices/${id}`);
const openInvoicePage = async (id, number) => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${id}`);
  await page.waitForText(`Invoice ${number}`);
  await page.waitFor("[...document.querySelectorAll('table')].some((t) => t.getAttribute('aria-label') === 'Schedule')", { label: "the schedule" });
};
// The payment log box inside the Invoice Tracker's invoice window.
const LOG = `(() => { const h = [...document.querySelectorAll('[role=dialog] .MuiTypography-subtitle2')].find((x) => x.innerText.trim() === 'Payment Log'); return h ? h.closest('.MuiPaper-root') : null; })()`;
const logText = () => page.evaluate(`(${LOG} || { innerText: '' }).innerText`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  const create = async (invoiceNumber, quantity, paymentDueBy) =>
    (
      await it("POST", "", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-11-05",
        items: [{ sku: "E2E-ROSE-100", quantity, unitPrice: 10 }],
        miscellaneousAmount: 0,
        shippingAmount: 0,
        paymentStatus: "credit",
        paymentDueBy,
      })
    ).id;
  ids.wrong = await create(WRONG, 30, "2026-12-20"); // $300
  ids.right = await create(RIGHT, 50, "2026-12-28"); // $500

  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-9", reason: "browser test of mark paid and move" });
  assert.equal(move.applied, true, JSON.stringify(move));

  // A $200 wire meant for CC-4002, recorded on CC-4001 by mistake.
  const { vendorId } = await detail(ids.wrong);
  ids.vendor = vendorId;
  payment = (await admin.post("/payments", { requestId: P.requestKey(), vendorId, amountCents: 20000, method: "wire", reference: "WIRE-3301", allocations: [{ invoiceId: ids.wrong, amountCents: 20000 }] })).transaction;

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("Move from the invoice page: $150 of the wire goes to CC-4002, $50 stays, and CC-4001 shows where it went", async () => {
  await openInvoicePage(ids.wrong, WRONG);
  await P.clickInRow(page, "Payments and credits applied", payment.number, `Move ${payment.number} to another invoice`);
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the move panel" });
  const drawer = await P.textOf(page, P.DRAWER);
  assert.ok(drawer.includes(`${payment.number}: ${P.money(20000)} on ${WRONG}`), drawer);
  await P.selectIn(page, P.DRAWER, "Move to invoice", `${RIGHT} · ${P.money(50000)} open`);
  // The amount starts at all of it; $150 is moved.
  assert.equal(await page.evaluate(`[...document.querySelector(${js(P.DRAWER)}).querySelectorAll('input')].map((i) => i.value).includes('200.00')`), true);
  await P.fillIn(page, P.DRAWER, "Amount", "150");
  await P.fillIn(page, P.DRAWER, "Reason", "Wire was for CC-4002");
  await P.clickIn(page, P.DRAWER, `Move ${P.money(15000)}`);
  await P.waitDrawerClosed(page);
  await page.waitForText(`Moved to ${RIGHT} ${shown(todayNY())}`);

  const rows = await P.rowsOf(page, "Payments and credits applied");
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows[0].includes(P.money(20000)) && rows[0].includes(`Moved to ${RIGHT}`), rows[0]);
  assert.ok(rows[1].includes(P.money(5000)) && rows[1].includes("Applied"), rows[1]);

  const wrong = await detail(ids.wrong);
  const right = await detail(ids.right);
  assert.equal(wrong.appliedCents, 5000);
  assert.equal(right.appliedCents, 15000);
  assert.deepEqual(
    right.applications.map((a) => [a.transactionNumber, a.amountCents, a.status, a.movedFrom && a.movedFrom.invoiceNumber]),
    [[payment.number, 15000, "active", WRONG]]
  );
  await P.shot(page, "r2-9-moved-from-invoice");
});

test("the payment page lists both invoices, with the move", async () => {
  await page.goto(`${stack.appUrl}/purchasing/payments/${payment.id}`);
  await page.waitForText(`Moved from ${WRONG}`);
  const rows = await P.rowsOf(page, "Applied to");
  assert.equal(rows.length, 3, JSON.stringify(rows));
  assert.ok(rows.some((r) => r.startsWith(WRONG) && r.includes(`Moved to ${RIGHT}`)), JSON.stringify(rows));
  assert.ok(rows.some((r) => r.startsWith(RIGHT) && r.includes(P.money(15000)) && r.includes(`Moved from ${WRONG}`)), JSON.stringify(rows));
  assert.ok(rows.some((r) => r.startsWith(WRONG) && r.includes(P.money(5000)) && r.includes("Applied") && !r.includes("Moved")), JSON.stringify(rows));
  assert.equal(await P.kpi(page, "Unapplied"), P.money(0));
  await P.shot(page, "r2-9-payment-page");
});

test("the Invoice Tracker window of CC-4001 shows the moved part as removed, with the reason", async () => {
  const inv = await it("GET", `/${ids.wrong}`);
  assert.equal(inv.totalPaid, 50);
  assert.equal(inv.paymentStatus, "partial");
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText(WRONG);
  const ok = await page.evaluate(`(() => { const r = [...document.querySelectorAll('tbody tr')].find((x) => x.innerText.includes(${js(WRONG)})); if (!r) return false; r.click(); return true; })()`);
  assert.ok(ok, "invoice row");
  await page.waitFor(`(${LOG} || { innerText: '' }).innerText.includes('Moved to invoice ${RIGHT}')`, { label: "the payment log shows the move" });
  const text = await logText();
  assert.ok(text.includes(`Removed from this invoice on ${todayNY()}: Moved to invoice ${RIGHT}: Wire was for CC-4002`), text);
  assert.ok(text.includes("Remaining: $250.00"), text);
});

test("Mark paid on CC-4002: one payment for the $350 still open, dated today, with the method and reference given", async () => {
  await openInvoicePage(ids.right, RIGHT);
  await page.clickText("Mark paid", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the mark paid panel" });
  const drawer = await P.textOf(page, P.DRAWER);
  assert.ok(drawer.includes(`Records one payment of ${P.money(35000)}, dated today (${shown(todayNY())})`), drawer);
  await P.selectIn(page, P.DRAWER, "Method", "Check");
  await P.fillIn(page, P.DRAWER, "Reference", "Check 7781");
  await P.clickIn(page, P.DRAWER, `Mark paid: ${P.money(35000)}`);
  await P.waitDrawerClosed(page);
  await page.waitFor("![...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Mark paid')", { label: "the Mark paid button goes away" });

  const d = await detail(ids.right);
  assert.equal(d.status, "paid");
  assert.equal(d.openCents, 0);
  const paid = d.applications.find((a) => a.amountCents === 35000);
  const txn = await admin.get(`/payments/${paid.transactionId}`);
  assert.equal(txn.date, todayNY());
  assert.equal(txn.method, "check");
  assert.equal(txn.reference, "Check 7781");
  assert.equal(txn.reason, "Marked paid in Purchasing");
  const inv = await it("GET", `/${ids.right}`);
  assert.equal(inv.paymentStatus, "paid");
  assert.equal(inv.remainingBalance, 0);
  await P.shot(page, "r2-9-marked-paid");
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
