"use strict";

// End-to-end: decision R2-3 in a real browser against the real backend. Invoices archived in the Invoice Tracker (its
// "Delete") are left out of what Purchasing shows as owed. One invoice is archived before the payment move (like the
// Lux America invoice on the Nov 30 copy); another after a payment split over it and a second invoice. The Overview,
// the invoice list, the archived invoice's own page, the payment form and the vendor statement are checked against
// the API. Vendors, invoices and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const { todayNY, addDays } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "dates"));

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Juniper Row Fragrances";

let stack;
let page;
let admin;
const ids = {};
const TODAY = todayNY();
const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const inDrawer = (label) => P.clickIn(page, P.DRAWER, label);
const buttons = () => page.evaluate("[...document.querySelectorAll('main button, button')].map((b) => b.innerText.trim()).filter(Boolean)");

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-JUNIPER-50", brand: "Test Brand", itemName: "Juniper Smoke", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors", "reports"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);

  const create = async (invoiceNumber, quantity, extra = {}) =>
    (
      await it("POST", "", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-11-05",
        items: [{ sku: "E2E-JUNIPER-50", quantity, unitPrice: 10 }],
        miscellaneousAmount: 0,
        shippingAmount: 0,
        paymentStatus: "unpaid",
        ...extra,
      })
    ).id;
  ids.old = await create("JR-1001", 15); // $150, unpaid, archived before the move
  ids.keep = await create("JR-1002", 20, { paymentStatus: "credit", paymentDueBy: addDays(TODAY, 10) }); // $200
  ids.later = await create("JR-1003", 9); // $90, archived after part of a payment went on it
  await it("DELETE", `/${ids.old}`);

  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-3", reason: "browser test of archived invoices" });
  assert.equal(move.applied, true, JSON.stringify(move));
  ids.vendor = (await admin.get(`/invoices/${ids.keep}`)).vendorId;
  const pay = await admin.post("/payments", {
    requestId: P.requestKey(),
    vendorId: ids.vendor,
    amountCents: 10000,
    method: "check",
    reference: "CHK-4410",
    allocations: [
      { invoiceId: ids.keep, amountCents: 4000 },
      { invoiceId: ids.later, amountCents: 6000 },
    ],
  });
  ids.payment = pay.transaction.number;
  await it("DELETE", `/${ids.later}`);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("the Overview's outstanding total leaves the archived invoices out", async () => {
  const dash = await admin.get("/dashboard");
  assert.equal(dash.outstandingCents, 16000); // JR-1002 $200 − $40 paid; not JR-1001's $150, not JR-1003's $30
  assert.equal((await admin.get("/reports/controls")).ok, true);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Outstanding");
  await page.waitFor(`(() => { const p = [...document.querySelectorAll('p')].find((x) => x.innerText.trim() === 'Outstanding'); return p && p.nextElementSibling && p.nextElementSibling.innerText.trim() === ${JSON.stringify(P.money(16000))}; })()`, {
    label: "Outstanding $160.00",
  });
  await page.waitForText("All integrity checks pass.");
});

test("the invoice list hides archived invoices; 'Only archived' shows them, marked Archived", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices?vendorId=${ids.vendor}`);
  await page.waitForText("JR-1002");
  let rows = await P.rowsOf(page, "Invoices");
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.ok(rows[0].includes("JR-1002"), rows[0]);
  await P.select(page, "Archived", "Only archived");
  await page.waitForText("JR-1001");
  rows = await P.rowsOf(page, "Invoices");
  assert.deepEqual(rows.map((r) => r.match(/JR-\d+/)[0]).sort(), ["JR-1001", "JR-1003"]);
  assert.ok(rows.every((r) => r.includes("Archived")), JSON.stringify(rows));
});

test("an archived invoice's page says why it isn't counted and offers nothing that would put money on it", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.old}`);
  await page.waitForText("Invoice JR-1001");
  await page.waitFor("!!document.querySelector('[data-testid=archived-note]')", { label: "the archived note" });
  assert.equal(
    (await P.textOf(page, "[data-testid=archived-note]")).trim(),
    "This invoice is archived in the Invoice Tracker, so it is left out of balances, aging and statements. Restore it there to pay it, credit it, put it on hold or change its schedule."
  );
  assert.equal(await P.kpi(page, "Open"), P.money(15000));
  const shown = await buttons();
  ["Pay this invoice", "Mark paid", "Record credit", "Place hold", "Change schedule"].forEach((b) => assert.ok(!shown.includes(b), `${b} is shown`));
  await P.shot(page, "r2-3-archived-invoice");
  // The server refuses too, whatever the screen shows.
  const res = await admin.raw("POST", `/invoices/${ids.old}/mark-paid`, { requestId: P.requestKey() });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "invoice_archived");
});

test("the payment form offers only the invoice that isn't archived", async () => {
  await page.goto(`${stack.appUrl}/purchasing/payments`);
  await page.waitForText("Payments and credits");
  await page.clickText("Record payment", { exact: true });
  await page.waitForText("Money we sent to the vendor.");
  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await page.waitFor(
    `(() => { const got = [...document.querySelectorAll(".MuiDrawer-paper label")].map((l) => l.innerText.trim()).filter((t) => t.startsWith("Apply to ")); return JSON.stringify(got) === ${JSON.stringify(JSON.stringify(["Apply to JR-1002"]))}; })()`,
    { label: "only JR-1002 to apply to" }
  );
  // A vendor was chosen, so closing asks first (unsaved-changes guard); nothing is saved.
  await inDrawer("Cancel");
  await page.clickText("Discard", { exact: true });
  await P.waitDrawerClosed(page);
});

test("the vendor statement: no archived invoice, the payment at its full amount, the archived part added back", async () => {
  const st = await admin.get(`/statements/vendors/${ids.vendor}`);
  assert.equal(st.closingBalanceCents, 16000);
  await page.goto(`${stack.appUrl}/purchasing/reports`);
  await page.waitForText("Vendor statement");
  await P.pickVendor(page, "Vendor for the statement", VENDOR);
  await page.waitFor("(document.querySelector('table[aria-label=\"Statement\"] tbody') || { innerText: '' }).innerText.includes('Part applied to archived invoices')", { label: "the statement" });
  const rows = await P.rowsOf(page, "Statement");
  assert.deepEqual(
    rows.map((r) => r.split(" | ").slice(1)),
    [
      ["Invoice", "JR-1002", `+${P.money(20000)}`, P.money(20000)],
      ["Payment", ids.payment, P.money(-10000), P.money(10000)],
      ["Part applied to archived invoices", ids.payment, `+${P.money(6000)}`, P.money(16000)],
    ]
  );
  await page.waitForText(`Closing balance ${P.money(16000)}`);
  await page.waitForText("Invoices archived in the Invoice Tracker aren't on it.");
  await page.evaluate("window.scrollTo({ top: document.querySelector('table[aria-label=\"Statement\"]').getBoundingClientRect().top + window.scrollY - 260, behavior: 'instant' })");
  await P.sleep(200);
  await P.shot(page, "r2-3-statement");
});

test("restored in the Invoice Tracker, JR-1001 is counted again", async () => {
  await it("PATCH", `/${ids.old}/restore`);
  assert.equal((await admin.get("/dashboard")).outstandingCents, 31000);
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.old}`);
  await page.waitForText("Invoice JR-1001");
  await page.waitForText("Pay this invoice");
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=archived-note]')"), false);
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
