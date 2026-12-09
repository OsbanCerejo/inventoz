"use strict";

// End-to-end: Release 5.2, the bill's total on every new invoice (decisions TT-1 to TT-8), in a real browser against
// the real backend, with the payment move and the invoice-entry opening run as in production. Every check compares
// the screen with the API's own answer.
// - TT-3: the form refuses a new invoice without the bill's total; TT-1: that total is what is owed, so a prepaid
//   invoice whose items are still to add is paid in full.
// - TT-2: before the shipment is received and checked the form and the invoice page only say "Items still to add";
//   once it is, the invoice page shows the alert, Overview counts it and the list's "Totals to check" shows it.
// - TT-5, TT-6: "Checked…" with a reason closes it; TT-8: the bill's total changes in the form with a reason, which
//   opens it again for the new amounts.
// Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Seaview Fragrance Wholesale";

let stack;
let page;
let admin;
let vendorId;
let invoiceId;
const js = (s) => JSON.stringify(s);
const write = (p, body = {}) => admin.post(p, body, { "Idempotency-Key": P.requestKey() });
const detail = () => admin.get(`/invoices/${invoiceId}`);
const LINE = (n) => `[aria-label="Invoice lines"] > [role=listitem]:nth-child(${n})`;
const shot = async (name) => {
  await P.sleep(400);
  return P.shot(page, name);
};
const openInvoice = async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${invoiceId}`);
  await page.waitForText("Invoice SFW-7001");
  await page.waitFor("!!document.querySelector('[data-testid=bill-total-panel]')", { label: "the bill total panel" });
};
const openEdit = async () => {
  await page.clickText("Edit invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Invoice total (from the bill)")`, {
    label: "the edit form",
  });
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await db.Products.create({ sku: "E2E-CEDAR-50", brand: "Test Brand", itemName: "Cedar Mist", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "reports", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  // The vendor comes from an invoice entered in the Invoice Tracker before the move, as employees did.
  const first = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: "SFW-6001",
    orderDate: "2026-12-01",
    items: [{ sku: "E2E-ROSE-100", quantity: 1, unitPrice: 25 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  vendorId = first.vendorId;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R52-MOVE", reason: "browser test of Release 5.2" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opened = await createInvoiceEntryOpening({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R52-OPEN", reason: "browser test of Release 5.2" });
  assert.equal(opened.applied, true, JSON.stringify(opened));

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("TT-3, TT-1: the form needs the bill's total; it is what is owed, so a prepaid invoice with items still to add is paid in full", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("SFW-6001");
  await page.clickText("New invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Add invoice")`, { label: "the form" });
  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await P.fillIn(page, P.DRAWER, "Invoice number", "SFW-7001");
  await P.fillIn(page, LINE(1), "Line 1 SKU", "E2E-ROSE-100");
  await P.fillIn(page, LINE(1), "Quantity", "3");
  await P.fillIn(page, LINE(1), "Unit price", "200");

  // Without the bill's total nothing is saved.
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitForText("Type the bill's total (what the vendor's invoice says).");
  assert.ok(await page.evaluate(`!!document.querySelector(${js(P.DRAWER)})`), "the form stays open");

  // A $1,000 bill with $600 of items typed so far.
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "1000");
  await page.waitFor("!!document.querySelector('[data-testid=form-bill-compare]')", { label: "the comparison line" });
  assert.equal(await P.textOf(page, "[data-testid=form-total]"), P.money(60000));
  assert.equal(await P.textOf(page, "[data-testid=form-bill-total]"), P.money(100000));
  assert.match(await P.textOf(page, "[data-testid=form-bill-compare]"), /^Items still to add: \$400\.00\. The bill's total is what is owed\./);
  await shot("r52-new-invoice-bill-total");
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)", { label: "the new invoice's page" });
  invoiceId = Number(await page.evaluate("location.pathname.split('/').pop()"));
  await openInvoice();

  const d = await detail();
  assert.equal(d.totalCents, 100000);
  assert.equal(d.scheduledCents, 100000);
  assert.equal(d.billTotal.state, "items_to_add");
  assert.equal(await P.kpi(page, "Total"), P.money(100000));
  assert.equal(await P.textOf(page, "[data-testid=bill-total-state]"), "Items still to add: $400.00. Checked again once the shipment is received and checked.");
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=totals-to-check]')"), false);

  // Prepaid: the whole $1,000 goes on it although only $600 of items are typed.
  await write("/payments", { vendorId, amountCents: 100000, method: "check", reference: "check 7001", allocations: [{ invoiceId, amountCents: 100000 }] });
  const paid = await detail();
  assert.deepEqual([paid.openCents, paid.status], [0, "paid"]);
});

test("TT-2: the items added and the shipment received and checked: the alert, the Overview count and the list's Totals to check", async () => {
  await openInvoice();
  await openEdit();
  await P.clickIn(page, P.DRAWER, "Add line");
  await P.fillIn(page, LINE(2), "Line 2 SKU", "E2E-CEDAR-50");
  await P.fillIn(page, LINE(2), "Quantity", "2");
  await P.fillIn(page, LINE(2), "Unit price", "190");
  await P.fillIn(page, P.DRAWER, "Shipping", "10");
  await P.selectIn(page, P.DRAWER, "Shipment", "Received");
  await P.fillIn(page, P.DRAWER, "Received on", "2026-12-08");
  await P.selectIn(page, P.DRAWER, "Item check", "Verified");
  await page.waitFor(`document.querySelector('[data-testid=form-total]').innerText === ${js(P.money(99000))}`, { label: "items $990.00" });
  assert.match(await P.textOf(page, "[data-testid=form-bill-compare]"), /^Items still to add: \$10\.00\./);
  await P.clickIn(page, P.DRAWER, "Save changes");
  await P.waitDrawerClosed(page);

  await page.waitFor("!!document.querySelector('[data-testid=totals-to-check]')", { label: "the totals alert" });
  const alert = await P.textOf(page, "[data-testid=totals-to-check]");
  assert.match(alert, /The totals don't match/);
  assert.match(alert, /Items, shipping and other charges come to \$990\.00, \$10\.00 less than the bill \(\$1,000\.00\)\./);
  const d = await detail();
  assert.deepEqual([d.billTotal.state, d.billTotal.differenceCents, d.totalCents, d.openCents], ["to_check", -1000, 100000, 0]);
  await shot("r52-invoice-totals-to-check");

  // Overview counts it and links to the list's "Totals to check".
  assert.equal((await admin.get("/dashboard")).totalsToCheck, 1);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitFor("!!document.querySelector('[data-testid=overview-totals-to-check]')", { label: "the Overview count" });
  assert.match(await P.textOf(page, "[data-testid=overview-totals-to-check]"), /1 invoice needs its totals checked/);
  await P.clickIn(page, "[data-testid=overview-totals-to-check]", "Show them");
  await page.waitFor("location.search.includes('view=totals_to_check')", { label: "the list's Totals to check" });
  await page.waitForText("SFW-7001");
  const rows = await P.rowsOf(page, "Invoices");
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.match(rows[0], /SFW-7001/);
  assert.match(rows[0], /Totals to check/);
  assert.deepEqual((await admin.get("/invoices?totals=to_check")).items.map((i) => i.invoiceId), [invoiceId]);
});

test("TT-5, TT-6: Checked with a reason closes the alert; TT-8: a new bill total with a reason opens it again", async () => {
  await openInvoice();
  await page.waitFor("!!document.querySelector('[data-testid=totals-to-check]')", { label: "the totals alert" });
  await P.clickIn(page, "[data-testid=totals-to-check]", "Checked…");
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Mark the totals checked")`, { label: "the Checked panel" });
  await P.fillIn(page, P.DRAWER, "Why does the difference stay?", "Vendor will credit the $10 short-shipped item");
  await P.clickIn(page, P.DRAWER, "Mark checked");
  await P.waitDrawerClosed(page);
  await page.waitFor("!document.querySelector('[data-testid=totals-to-check]')", { label: "the alert closed" });
  await page.waitFor(`document.querySelector('[data-testid=bill-total-state]').innerText === ${js("Checked: the $10.00 difference stays.")}`, { label: "checked" });
  const panel = await P.textOf(page, "[data-testid=bill-total-panel]");
  assert.match(panel, /Vendor will credit the \$10 short-shipped item \(E2E Admin,/);
  assert.match(panel, /Checked by E2E Admin: items \$990\.00 against a bill of \$1,000\.00/);
  assert.equal((await admin.get("/dashboard")).totalsToCheck, 0);
  await shot("r52-invoice-checked");

  // The bill's total changes in the form: a reason is required, and the new amounts are to check again.
  await openEdit();
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "1050");
  await page.waitForText("Why the bill's total changed");
  await P.clickIn(page, P.DRAWER, "Save changes");
  await page.waitForText("Say why the bill's total changed (5 to 500 characters).");
  await P.fillIn(page, P.DRAWER, "Why the bill's total changed", "Corrected bill: freight added");
  await P.clickIn(page, P.DRAWER, "Save changes");
  await P.waitDrawerClosed(page);
  await page.waitFor("!!document.querySelector('[data-testid=totals-to-check]')", { label: "the alert again" });
  assert.match(await P.textOf(page, "[data-testid=totals-to-check]"), /\$990\.00, \$60\.00 less than the bill \(\$1,050\.00\)/);
  await page.waitFor(`document.body.innerText.includes(${js("Bill total changed from $1,000.00 to $1,050.00 by E2E Admin")})`, { label: "the change in the history" });
  const d = await detail();
  assert.deepEqual([d.totalCents, d.scheduledCents, d.openCents, d.billTotal.state], [105000, 105000, 5000, "to_check"]);
  assert.equal(await P.kpi(page, "Total"), P.money(105000));
  assert.equal((await admin.get("/dashboard")).totalsToCheck, 1);
});
