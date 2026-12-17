"use strict";

// End-to-end: paying for the shipping of an invoice (Dec 16, docs/purchasing/build/SHIPPING-PAYMENTS.md), in a real
// browser against the real backend, with payments and invoice entry moved to Purchasing as in production.
// - "Add shipping": a new driver paid by Zelle; a trip for two invoices, to pay later and then paid from the page.
// - A name close to one on file asks which one it is.
// - The shipper's own bill: what it is for, and nothing about receiving or editing.
// - The Shipping tab (Dec 17): the shippers' invoices are there and not in Invoices; a new one with its own number and no
//   invoice, linked afterwards from the list, changed on its page, and linked from a vendor's invoice; the Overview's box.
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
const openShipping = async (id, number) => {
  await page.goto(`${stack.appUrl}/purchasing/shipping/${id}`);
  await page.waitForText(`Shipping invoice ${number}`);
  await page.waitFor("!!document.querySelector('section[aria-label=\"Schedule\"]')", { label: "the shipping invoice's schedule" });
};
const listed = async (caption) => (await P.rowsOf(page, caption)).join("\n");
const part = (n) => page.evaluate(`document.querySelector(${js(`${P.DRAWER} input[aria-label="Part for ${n}"]`)}).value`);
const hasPart = (n) => page.waitFor(`!!document.querySelector(${js(`${P.DRAWER} input[aria-label="Part for ${n}"]`)})`, { label: `the part for ${n}` });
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
  await hasPart("SFW-8002");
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
  // An old link to it under Invoices lands in Shipping.
  await page.goto(`${stack.appUrl}/purchasing/invoices/${bill.billId}`);
  await page.waitForText(`Shipping invoice ${bill.billNumber}`);
  await page.waitFor(`location.pathname === "/purchasing/shipping/${bill.billId}"`, { label: "moved to Shipping" });
  await page.waitForText("Shipping for invoice SFW-8002");
  const buttons = await page.evaluate("[...document.querySelectorAll('button, a')].map((b) => b.innerText.trim())");
  ["Edit invoice", "Add shipping", "Link a shipping invoice", "Archive"].forEach((b) => assert.equal(buttons.includes(b), false, b));
  assert.equal(await page.evaluate(`!!document.querySelector('a[href="/purchasing/receiving/${bill.billId}"]')`), false, "no Receiving button");
  assert.ok(buttons.includes("Remove shipping"));
  await shot("ship-6-shippers-bill");

  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("SFW-8002");
  assert.doesNotMatch(await listed("Invoices"), /SHIP-/);
  await shot("ship-7-invoice-list");
  await page.goto(`${stack.appUrl}/purchasing/shipping`);
  await page.waitForText("SHIP-SFW-8002");
  const rows = await listed("Shipping invoices");
  assert.match(rows, /SFW-8001 \(\$63\.00\)/);
  assert.match(rows, /SFW-8002 \(\$62\.00\)/);
  assert.doesNotMatch(rows, /SFW-8003/);
  assert.equal(await P.kpi(page, "Open"), "$0.00");
  await shot("ship-7b-shipping-list");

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

test("a new shipping invoice in the Shipping tab: its own number, linked to nothing, then linked from the list", async () => {
  await page.goto(`${stack.appUrl}/purchasing/shipping`);
  await page.waitForText("New shipping invoice");
  await page.clickText("New shipping invoice", { exact: true });
  await drawerSays("Who shipped it");
  await choose("Who shipped it", "Corner Van", "Corner Van");
  await P.fillIn(page, P.DRAWER, "Their invoice number (optional)", "CV-77");
  await P.fillIn(page, P.DRAWER, "Amount", "90");
  await radio("Pay later");
  await drawerSays("Pay by (optional)");
  await shot("ship-11-new-shipping-invoice");
  await P.clickIn(page, P.DRAWER, "Save shipping");
  await P.waitDrawerClosed(page);
  await page.waitForText("CV-77");
  assert.match(await listed("Shipping invoices"), /CV-77[\s\S]*Not linked[\s\S]*\$90\.00[\s\S]*Unpaid/);
  assert.equal(await P.kpi(page, "Open"), "$90.00");
  await shot("ship-12-not-linked");

  await page.evaluate(`document.querySelector('[aria-label="Link invoices to CV-77"]').click()`);
  await drawerSays("Shipping invoice CV-77, $90.00");
  await choose("Add an invoice it shipped", "SFW-8003", "SFW-8003");
  await drawerSays("$90.00");
  await shot("ship-13-link");
  await P.clickIn(page, P.DRAWER, "Save");
  await P.waitDrawerClosed(page);
  await page.waitFor(`!document.querySelector('[aria-label="Link invoices to CV-77"]')`, { label: "linked" });
  const [o] = (await detail(third)).shipping.others;
  assert.deepEqual([o.billNumber, o.shareCents, o.openCents], ["CV-77", 9000, 9000]);
});

test("linking from a vendor's invoice, and changing the links on the shipping invoice", async () => {
  await openInvoice(second, "SFW-8002");
  await shippingSays("Corner Van");
  await page.clickText("Link a shipping invoice", { exact: true });
  await drawerSays("Invoice SFW-8002");
  await choose("Shipping invoice", "CV-77", "CV-77");
  await hasPart("SFW-8002");
  assert.deepEqual([await part("SFW-8003"), await part("SFW-8002")], ["45.00", "45.00"]);
  await P.fillIn(page, P.DRAWER, "Part", "50");
  await drawerSays("$90.00");
  await shot("ship-14-link-from-invoice");
  assert.deepEqual([await part("SFW-8003"), await part("SFW-8002")], ["50", "40.00"]);
  await P.clickIn(page, P.DRAWER, "Link");
  await P.waitDrawerClosed(page);
  await shippingSays("CV-77");
  await shippingSays("also for SFW-8003");
  await shot("ship-15-linked");

  const bill = (await detail(second)).shipping.others.find((o) => o.billNumber === "CV-77");
  assert.deepEqual([bill.shareCents, bill.totalCents], [4000, 9000]);
  await openShipping(bill.billId, "CV-77");
  await page.waitForText("Shipping for invoices SFW-8003 ($50.00), SFW-8002 ($40.00)");
  await page.clickText("Link invoices", { exact: true });
  await hasPart("SFW-8003");
  assert.deepEqual([await part("SFW-8003"), await part("SFW-8002")], ["50.00", "40.00"]);
  await page.evaluate(`document.querySelector(${js(`${P.DRAWER} [aria-label="Remove SFW-8003"]`)}).click()`);
  await P.clickIn(page, P.DRAWER, "Save");
  await P.waitDrawerClosed(page);
  await page.waitForText("Shipping for invoice SFW-8002");
  assert.deepEqual((await detail(bill.billId)).shipping.forInvoices.map((f) => [f.invoiceNumber, f.amountCents]), [["SFW-8002", 9000]]);
  await shot("ship-16-shipping-invoice");
});

test("the Overview: shipping has its own box and is in no other total", async () => {
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Shipping to pay");
  assert.equal(await P.kpi(page, "Shipping to pay"), "$90.00");
  const d = await admin.get("/dashboard");
  assert.equal(d.vendors.some((v) => v.vendorName === "Corner Van"), false);
  assert.equal(await P.kpi(page, "Outstanding"), P.money(d.outstandingCents));
  await shot("ship-17-overview");
  const fits = () => page.evaluate("document.documentElement.scrollWidth <= window.innerWidth");
  // How many boxes are in each row: the new one never leaves another alone in a row.
  const rowsOfTiles = () =>
    page.evaluate(`(() => {
      const tile = [...document.querySelectorAll('button')].find((b) => b.innerText.startsWith('Shipping to pay'));
      const rows = {};
      [...tile.parentElement.children].forEach((c) => { const y = Math.round(c.getBoundingClientRect().top); rows[y] = (rows[y] || 0) + 1; });
      return Object.values(rows); })()`);
  assert.deepEqual(await rowsOfTiles(), [7]);
  await page.resize(1180, 900);
  await page.waitFor("window.innerWidth === 1180", { label: "a smaller window" });
  assert.deepEqual(await rowsOfTiles(), [4, 3]);
  await shot("ship-17b-overview-1180");
  for (const [w, h] of [[1180, 900], [390, 844]]) {
    await page.resize(w, h);
    for (const at of ["/purchasing", "/purchasing/shipping"]) {
      await page.goto(`${stack.appUrl}${at}`);
      await page.waitForText(at === "/purchasing" ? "Shipping to pay" : "CV-77");
      assert.equal(await fits(), true, `${at} at ${w}`);
      await shot(`ship-18-${w}-${at === "/purchasing" ? "overview" : "shipping"}`);
    }
  }
  await page.resize(1366, 900);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Shipping to pay");
  await page.clickText("Shipping to pay");
  await page.waitFor('location.pathname === "/purchasing/shipping"', { label: "the Shipping tab" });
  await page.waitForText("CV-77");
});
