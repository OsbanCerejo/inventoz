"use strict";

// End-to-end: paying for the shipping of an invoice (Dec 16, docs/purchasing/build/SHIPPING-PAYMENTS.md), in a real
// browser against the real backend, with payments and invoice entry moved to Purchasing as in production.
// - "Add shipping": a new driver paid by Zelle; a trip for two invoices, to pay later and then paid from the page.
// - A name close to one on file asks which one it is.
// - The shipper's own bill: what it is for, and nothing about receiving or editing.
// - "Remove" cancels the payment and takes it off the page.
// - "Pay shipping": the shipping on the vendor's own bill, apart from its goods.
// Vendors, invoices and amounts are invented.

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
let first; // SFW-8001, $1,000.00
let second; // SFW-8002, $600.00
let third; // SFW-8003, $2,000.00 of which $150.00 shipping
const js = (s) => JSON.stringify(s);
const detail = (id) => admin.get(`/invoices/${id}`);
const shot = async (name) => {
  await P.sleep(400);
  return P.shot(page, name);
};
const addInvoice = async (invoiceNumber, billTotalCents, shippingCents = 0) => {
  const out = await admin.post("/invoices", { vendorId, invoiceNumber, orderDate: "2026-12-10", shippingCents, miscellaneousCents: 0, billTotalCents, lines: [] });
  return out.invoice.id;
};
const openInvoice = async (id, number) => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${id}`);
  await page.waitForText(`Invoice ${number}`);
  await page.waitFor("!!document.querySelector('section[aria-label=\"Schedule\"]')", { label: "the invoice's schedule" });
};
const drawerSays = (text) => page.waitFor(`(document.querySelector(${js(P.DRAWER)})?.innerText || "").includes(${js(text)})`, { label: `the panel says ${text}` });
const shippingSays = (text) => page.waitFor(`(document.querySelector('section[aria-label="Shipping"]')?.innerText || "").includes(${js(text)})`, { label: `Shipping says ${text}` });
/** Types into a picker of the panel and chooses the option with this text. */
const choose = async (label, typed, option) => {
  // Focused first, as when someone clicks into it: an unfocused picker drops what is typed.
  await page.evaluate(`document.getElementById([...document.querySelectorAll(${js(`${P.DRAWER} label`)})].find((l) => l.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)}).htmlFor).focus()`);
  await P.fillIn(page, P.DRAWER, label, typed);
  const found = `[...document.querySelectorAll('[role=option]')].find((o) => o.innerText.includes(${js(option)}))`;
  await page.waitFor(`!!${found}`, { label: `the option ${option}` });
  await page.evaluate(`${found}.click()`);
};
const radio = (label) =>
  page.evaluate(`[...document.querySelectorAll(${js(`${P.DRAWER} label`)})].find((l) => l.innerText.trim() === ${js(label)}).querySelector('input').click()`);
const addShipping = async () => {
  await page.clickText("Add shipping", { exact: true });
  await drawerSays("Who shipped it");
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "reports", "vendors", "receiving"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  const entered = await admin.app("POST", "/invoice-tracker", {
    vendorName: VENDOR,
    invoiceNumber: "SFW-6001",
    orderDate: "2026-12-01",
    items: [{ sku: "E2E-ROSE-100", quantity: 1, unitPrice: 25 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  vendorId = entered.vendorId;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-SHIP-MOVE", reason: "browser test of shipping payments" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opened = await createInvoiceEntryOpening({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-SHIP-OPEN", reason: "browser test of shipping payments" });
  assert.equal(opened.applied, true, JSON.stringify(opened));
  first = await addInvoice("SFW-8001", 100000);
  second = await addInvoice("SFW-8002", 60000);
  third = await addInvoice("SFW-8003", 200000, 15000);

  page = await launch({ width: 1366, height: 900 });
  // The pickers keep what is typed only while they have the focus, which a window in the background doesn't give.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("a new driver paid by Zelle: added on the invoice, paid, and the vendor's own invoice stays as it was", async () => {
  await openInvoice(first, "SFW-8001");
  await addShipping();
  await choose("Who shipped it", "Miguel Deliveries", 'Add "Miguel Deliveries"');
  await P.fillIn(page, P.DRAWER, "Amount", "125");
  await P.fillIn(page, P.DRAWER, "Note (optional)", "Two pallets");
  await shot("ship-1-add-form");
  await P.clickIn(page, P.DRAWER, "Save shipping");
  await P.waitDrawerClosed(page);
  await shippingSays("Miguel Deliveries");

  const d = await detail(first);
  assert.equal(d.openCents, 100000);
  const [o] = d.shipping.others;
  const text = await P.textOf(page, 'section[aria-label="Shipping"]');
  assert.match(text, new RegExp(`Zelle · .*${o.payments[0].number}`));
  assert.match(text, /Two pallets/);
  assert.match(text, /\$125\.00/);
  assert.match(text, /Paid/);
  assert.equal(await P.kpi(page, "Open"), P.money(100000));
  await shot("ship-2-invoice-page");
});

test("one trip for two invoices, to pay later: $63 and $62, then paid from the page", async () => {
  await openInvoice(first, "SFW-8001");
  await addShipping();
  await choose("Who shipped it", "Corner Van", 'Add "Corner Van"');
  await P.fillIn(page, P.DRAWER, "Amount", "125");
  await radio("Pay later");
  await drawerSays("Pay by (optional)");
  await choose("Also for another invoice (optional)", "SFW-8002", "SFW-8002");
  const part = (n) => page.evaluate(`document.querySelector(${js(`${P.DRAWER} input[aria-label="Part for ${n}"]`)}).value`);
  await page.waitFor(`!!document.querySelector(${js(`${P.DRAWER} input[aria-label="Part for SFW-8002"]`)})`, { label: "the parts" });
  assert.deepEqual([await part("SFW-8001"), await part("SFW-8002")], ["63.00", "62.00"]);
  await shot("ship-3-two-invoices");
  await P.clickIn(page, P.DRAWER, "Save shipping");
  await P.waitDrawerClosed(page);
  await shippingSays("also for SFW-8002");
  await shot("ship-4-to-pay");

  await page.evaluate(`document.querySelector('[aria-label="Pay Corner Van"]').click()`);
  await drawerSays("Pay invoice SHIP-SFW-8001");
  await page.waitFor(`[...document.querySelectorAll(${js(`${P.DRAWER} button`)})].some((b) => b.innerText.trim() === "Record $125.00" && !b.disabled)`, { label: "the open bills are loaded" });
  await P.clickIn(page, P.DRAWER, "Record $125.00");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!document.querySelector('[aria-label="Pay Corner Van"]')`, { label: "nothing left to pay" });
  const other = (await detail(second)).shipping.others[0];
  assert.deepEqual([other.shareCents, other.sharePaidCents, other.payments[0].method], [6200, 6200, "zelle"]);
});

test("a name close to one on file: use the one on file", async () => {
  await openInvoice(second, "SFW-8002");
  await addShipping();
  await choose("Who shipped it", "Miguel Deliveries LLC", 'Add "Miguel Deliveries LLC"');
  await P.fillIn(page, P.DRAWER, "Amount", "40");
  await P.clickIn(page, P.DRAWER, "Save shipping");
  await drawerSays("A similar name is on file");
  await shot("ship-5-similar-name");
  await P.clickIn(page, P.DRAWER, "Use Miguel Deliveries");
  await P.waitDrawerClosed(page);
  await shippingSays("Miguel Deliveries");
  assert.deepEqual((await admin.get("/shipping/shippers")).items.map((s) => s.name).sort(), ["Corner Van", "Miguel Deliveries"]);
});

test("the shipper's own bill, the list, and removing a charge", async () => {
  const bill = (await detail(second)).shipping.others.find((o) => o.vendorName === "Miguel Deliveries");
  await openInvoice(bill.billId, bill.billNumber);
  await page.waitForText("Shipping for invoice SFW-8002");
  const buttons = await page.evaluate("[...document.querySelectorAll('button, a')].map((b) => b.innerText.trim())");
  ["Edit invoice", "Add shipping", "Archive"].forEach((b) => assert.equal(buttons.includes(b), false, b));
  assert.equal(await page.evaluate(`!!document.querySelector('a[href="/purchasing/receiving/${bill.billId}"]')`), false, "no Receiving button");
  assert.ok(buttons.includes("Remove shipping"));
  await shot("ship-6-shippers-bill");

  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("Shipping for SFW-8001, SFW-8002");
  await shot("ship-7-invoice-list");

  await openInvoice(second, "SFW-8002");
  await page.evaluate(`document.querySelector('[aria-label="Remove shipping by Miguel Deliveries"]').click()`);
  await drawerSays(`This also cancels payment ${bill.payments[0].number} ($40.00).`);
  await P.fillIn(page, P.DRAWER, "Reason", "wrong amount");
  await shot("ship-8-remove");
  await P.clickIn(page, P.DRAWER, "Remove shipping");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!(document.querySelector('section[aria-label="Shipping"]')?.innerText || "").includes("Miguel Deliveries")`, { label: "taken off" });
});

test("Pay shipping: the shipping on the vendor's own bill, apart from its goods", async () => {
  await openInvoice(third, "SFW-8003");
  const rows = () => P.rowsOf(page, "Goods and shipping");
  await page.waitFor("!!document.querySelector('section[aria-label=\"Goods and shipping\"]')", { label: "goods and shipping" });
  assert.match((await rows())[1], /Shipping.*\$150\.00.*\$0\.00.*\$150\.00.*Unpaid/s);
  await page.clickText("Pay shipping", { exact: true });
  await drawerSays("Record $150.00");
  await P.selectIn(page, P.DRAWER, "Method", "Cash");
  await shot("ship-9-pay-shipping");
  await P.clickIn(page, P.DRAWER, "Record $150.00");
  await P.waitDrawerClosed(page);
  await page.waitFor(`(document.querySelector('section[aria-label="Payments and credits applied"]')?.innerText || "").includes("· Shipping")`, { label: "the shipping payment" });
  const after = await rows();
  assert.match(after[0], /Goods.*\$1,850\.00.*\$0\.00.*\$1,850\.00.*Unpaid/s);
  assert.match(after[1], /Shipping.*\$150\.00.*\$150\.00.*\$0\.00.*Paid/s);
  assert.equal((await detail(third)).openCents, 185000);
  await shot("ship-10-goods-and-shipping");
});
