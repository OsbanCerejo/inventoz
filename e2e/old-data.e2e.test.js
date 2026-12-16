"use strict";

// End-to-end: Release 5.1, "Show old data" (decisions OD-1 to OD-11), in a real browser against the real backend. An
// admin hides old data (entered before Dec 8 2026) in Purchasing Settings with a reason; the invoice list, a search,
// the Overview and an old invoice's own page are checked against the API; then it is shown again and the old invoice
// comes back with its "Before Dec 8" tag. Vendors, invoices and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Larkspur Lane Scents";

let stack;
let page;
let admin;
const ids = {};
const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const invoiceRows = async () => ((await P.rowsOf(page, "Invoices")) || []).filter((r) => /LL-(OLD|NEW)-\d/.test(r));
const openList = async (query = "") => {
  await page.goto(`${stack.appUrl}/purchasing/invoices?vendorId=${ids.vendor}${query}`);
  await page.waitForText("Invoices");
};
const openSettingsPanel = async () => {
  await page.goto(`${stack.appUrl}/purchasing/settings`);
  await page.waitFor("!!document.querySelector('[data-testid=old-data-setting]')", { label: "the Old data panel" });
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-LARK-50", brand: "Test Brand", itemName: "Larkspur Dew", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors", "reports"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);

  const create = async (invoiceNumber, quantity) =>
    (
      await it("POST", "", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-11-05",
        items: [{ sku: "E2E-LARK-50", quantity, unitPrice: 10 }],
        miscellaneousAmount: 0,
        shippingAmount: 0,
        paymentStatus: "unpaid",
      })
    ).id;
  ids.old = await create("LL-OLD-1", 12); // $120, entered in the Invoice Tracker before Dec 8
  ids.new = await create("LL-NEW-1", 9); // $90, entered from Dec 8 on
  await stack.db.sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = '2026-11-20 10:00:00' WHERE id = :id", { replacements: { id: ids.old } });

  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-OD", reason: "browser test of old data" });
  assert.equal(move.applied, true, JSON.stringify(move));
  ids.vendor = (await admin.get(`/invoices/${ids.new}`)).vendorId;
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("shown at first: both invoices listed, the old one tagged 'Before Dec 8'", async () => {
  assert.deepEqual((await admin.get("/features")).oldData, { hidden: false, before: "2026-12-08" });
  await openList();
  await page.waitForText("LL-OLD-1");
  const rows = await invoiceRows();
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows.find((r) => r.includes("LL-OLD-1")).includes("Before Dec 8"), JSON.stringify(rows));
  assert.ok(!rows.find((r) => r.includes("LL-NEW-1")).includes("Before Dec 8"), JSON.stringify(rows));
  assert.equal(await P.textOf(page, "[data-testid=old-data-hidden]"), "");
});

test("an admin hides old data in Settings; it needs a reason and is recorded", async () => {
  await openSettingsPanel();
  assert.match(await P.textOf(page, "[data-testid=old-data-setting]"), /Old data shown/);
  await page.clickText("Hide old data", { exact: true });
  await page.waitFor(`!!document.querySelector(${JSON.stringify(P.DRAWER)})`, { label: "the side panel" });
  const saveButton = () =>
    page.evaluate(`(() => { const b = [...document.querySelectorAll('${P.DRAWER} button')].find((x) => x.textContent.trim() === 'Hide old data'); return b ? b.disabled : null; })()`);
  assert.equal(await saveButton(), true, "no reason yet: can't save");
  await P.fillIn(page, P.DRAWER, "Reason", "Clean slate in Purchasing from Dec 8");
  await page.waitFor(`(() => { const b = [...document.querySelectorAll('${P.DRAWER} button')].find((x) => x.textContent.trim() === 'Hide old data'); return b && !b.disabled; })()`, {
    label: "save enabled",
  });
  await P.sleep(500); // let the side panel finish sliding in
  await P.shot(page, "r5-1-hide-old-data");
  await P.clickIn(page, P.DRAWER, "Hide old data");
  await page.waitForText("Old data is hidden.");
  await P.waitDrawerClosed(page);
  await page.waitFor("document.querySelector('[data-testid=old-data-setting]').innerText.includes('Old data hidden')", { label: "panel says hidden" });
  assert.match(await P.textOf(page, "[data-testid=old-data-setting]"), /Clean slate in Purchasing from Dec 8/);
  await page.evaluate("document.querySelector('[data-testid=old-data-setting]').scrollIntoView({ block: 'center' })");
  await P.shot(page, "r5-1-settings-hidden");

  const [rows] = await stack.db.sequelize.query("SELECT reason, afterJson FROM purchasingSettingsAudit WHERE entityType = 'setting' ORDER BY id DESC LIMIT 1");
  assert.equal(rows[0].reason, "Clean slate in Purchasing from Dec 8");
  assert.equal(JSON.parse(typeof rows[0].afterJson === "string" ? rows[0].afterJson : JSON.stringify(rows[0].afterJson)).show, false);
  assert.deepEqual((await admin.get("/features")).oldData, { hidden: true, before: "2026-12-08" });
});

test("hidden: the list shows only the new invoice and says old data is hidden; a search for the old one says it hid one", async () => {
  await openList();
  await page.waitForText("LL-NEW-1");
  await page.waitFor("!!document.querySelector('[data-testid=old-data-hidden]')", { label: "hidden note" });
  const rows = await invoiceRows();
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.ok(rows[0].includes("LL-NEW-1"));
  assert.match(await P.textOf(page, "[data-testid=old-data-hidden]"), /Old data is hidden: invoices entered before Dec 8, 2026/);

  await openList("&q=LL-OLD");
  await page.waitFor("!!document.querySelector('[data-testid=old-data-search]')", { label: "search line" });
  assert.equal((await P.textOf(page, "[data-testid=old-data-search]")).trim(), "1 invoice from before Dec 8 matches; old data is hidden (Purchasing Settings).");
  assert.deepEqual(await invoiceRows(), []);
  assert.equal((await admin.get(`/invoices?vendorId=${ids.vendor}&q=LL-OLD`)).hiddenOld, 1);
});

test("hidden: the Overview counts only the new invoice, like the API", async () => {
  const dash = await admin.get("/dashboard");
  assert.equal(dash.outstandingCents, 9000);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitFor(`(() => { const p = [...document.querySelectorAll('p')].find((x) => x.innerText.trim() === 'Outstanding'); return p && p.nextElementSibling && p.nextElementSibling.innerText.trim() === ${JSON.stringify(P.money(9000))}; })()`, {
    label: "Outstanding $90.00",
  });
  // The owner took the note off the Overview (Dec 16); the lists and Reports still carry it.
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=old-data-hidden]')"), false);
});

test("hidden: the old invoice still opens from its link, marked old", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.old}`);
  await page.waitForText("Invoice LL-OLD-1");
  await page.waitFor("!!document.querySelector('[data-testid=old-record]')", { label: "old note" });
  assert.equal((await P.textOf(page, "[data-testid=old-record]")).trim(), "Entered before Dec 8. Old data is hidden in lists.");
  assert.equal(await P.kpi(page, "Open"), P.money(12000));
  await P.shot(page, "r5-1-old-invoice-by-link");
});

test("shown again from Settings: the old invoice is back in the list with its tag", async () => {
  await openSettingsPanel();
  await page.clickText("Show old data", { exact: true });
  await page.waitFor(`!!document.querySelector(${JSON.stringify(P.DRAWER)})`, { label: "the side panel" });
  await P.fillIn(page, P.DRAWER, "Reason", "Accounting needs the old invoices");
  await page.waitFor(`(() => { const b = [...document.querySelectorAll('${P.DRAWER} button')].find((x) => x.textContent.trim() === 'Show old data'); return b && !b.disabled; })()`, {
    label: "save enabled",
  });
  await P.clickIn(page, P.DRAWER, "Show old data");
  await page.waitForText("Old data is shown again.");
  await P.waitDrawerClosed(page);
  await openList();
  await page.waitForText("LL-OLD-1");
  const rows = await invoiceRows();
  assert.equal(rows.length, 2, JSON.stringify(rows));
  assert.ok(rows.find((r) => r.includes("LL-OLD-1")).includes("Before Dec 8"));
  assert.equal((await admin.get("/dashboard")).outstandingCents, 21000);
});
