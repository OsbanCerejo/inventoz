"use strict";

// End-to-end: decision R2-4 in a real browser against the real backend. When an invoice's typed due date and its
// vendor's terms in Purchasing give different dates, nothing picks one by itself: the screen says so and a person
// chooses. Before the payment move that happens in Purchasing's "Set up schedule" (an archived invoice included, so
// it can't hold up the move); after it, in the Invoice Tracker's new-invoice window, which asks before anything is
// saved. Every check compares the screen with the API or the database. Vendors, invoices and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const { addTermsAgreement } = require(path.join(BACKEND, "test", "purchasing", "ledger", "support", "fixtures"));

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Cedar Lane Perfumery"; // net 30 from the invoice date
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" };
const SKU = "E2E-CEDAR-50";
const js = (s) => JSON.stringify(s);

let stack;
let page;
let admin;
const ids = {};
const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const one = async (sql, replacements) => (await stack.db.sequelize.query(sql, { replacements, type: "SELECT" }))[0] || null;
const fieldsOf = (invoiceNumber) =>
  one("SELECT id, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy FROM invoiceTrackerInvoices WHERE invoiceNumber = :n", { n: invoiceNumber });
const sourceOf = async (invoiceId) => (await one("SELECT source FROM invoiceTerms WHERE invoiceId = :id", { id: invoiceId }))?.source ?? null;
const DIALOG = "[data-testid=due-date-choice]";

/** Opens an MUI select (it listens for a mouse press, not a click) inside the open window and picks an option. */
const muiSelect = async (label, option) => {
  const ok = await page.evaluate(`(() => {
    const l = [...document.querySelectorAll('[role=dialog] label')].find((x) => x.innerText.trim() === ${js(label)});
    const c = l && l.closest('.MuiFormControl-root') && l.closest('.MuiFormControl-root').querySelector('[role=combobox], [role=button]');
    if (!c) return false; c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); return true; })()`);
  if (!ok) throw new Error(`No select "${label}"`);
  await page.waitFor(`[...document.querySelectorAll('[role=option]')].some((o) => o.innerText.trim() === ${js(option)})`, { label: `option ${option}` });
  await page.clickText(option, { exact: true });
  await page.waitFor(`!document.querySelector('[role=listbox]')`, { label: "the option list closed" });
};

/** Fills the Invoice Tracker's new-invoice window as an employee would: a credit invoice with a typed due date. */
const enterInvoice = async ({ number, orderDate, dueDate }) => {
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  // The button appears once the user's permissions have loaded; on a busy machine that can take a moment.
  await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New Invoice')", { label: "the New Invoice button" });
  await page.clickText("New Invoice", { exact: true });
  await page.waitFor("!!document.querySelector('[role=dialog]')", { label: "the new-invoice window" });
  await P.pickVendor(page, "Vendor Name", VENDOR);
  await page.fill("Invoice Number", number);
  await page.fill("Order Date", orderDate);
  await muiSelect("Payment Status", "Credit");
  await page.fill("Payment Due By", dueDate);
  await page.clickText("Add Item Row", { exact: true });
  await page.waitFor("[...document.querySelectorAll('[role=dialog] label')].some((l) => l.innerText.trim() === 'SKU *')", { label: "an item line" });
  await page.fill("SKU", SKU);
  // The SKU is looked up when the field loses focus.
  await page.evaluate(`(() => { const l = [...document.querySelectorAll('[role=dialog] label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === 'SKU'); document.getElementById(l.htmlFor).dispatchEvent(new FocusEvent('focusout', { bubbles: true })); })()`);
  await page.waitFor(
    `(() => { const l = [...document.querySelectorAll('[role=dialog] label')].find((x) => x.innerText.trim() === 'Item Name'); const i = l && document.getElementById(l.htmlFor); return !!i && i.value.includes('Cedar Smoke'); })()`,
    { label: "the item name looked up" }
  );
  await page.fill("Quantity", "5");
  await page.fill("Price", "10");
};

const dialogText = () => P.textOf(page, DIALOG);
const dialogButtons = () =>
  page.evaluate(`(() => { const d = document.querySelector(${js(DIALOG)}); const root = d && d.closest('[role=dialog]'); return root ? [...root.querySelectorAll('button')].map((b) => b.textContent.trim()) : []; })()`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: SKU, brand: "Test Brand", itemName: "Cedar Smoke", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);

  // Entered in the Invoice Tracker before the move, as today; the vendor's terms are then set in Purchasing.
  const create = async (invoiceNumber, paymentDueBy) =>
    (
      await it("POST", "", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-11-02", // net 30 → Dec 2
        items: [{ sku: SKU, quantity: 10, unitPrice: 10 }],
        miscellaneousAmount: 0,
        shippingAmount: 0,
        paymentStatus: "credit",
        paymentDueBy,
      })
    ).id;
  ids.typed = await create("CL-01", "2026-11-20");
  ids.archived = await create("CL-02", "2026-11-25");
  await it("DELETE", `/${ids.archived}`);
  ids.vendor = (await one("SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.typed })).vendorId;
  await addTermsAgreement(stack.db.sequelize, ids.vendor, NET30);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("before the move, Purchasing says the two dates don't agree and sets up only the one chosen", async () => {
  const detail = await admin.get(`/invoices/${ids.typed}`);
  assert.equal(detail.scheduled, false);
  assert.deepEqual(detail.dueDateChoice, {
    typedDueDate: "2026-11-20",
    termsLabel: "Net 30 from invoice date",
    termsDueDates: [{ kind: "single", dueDate: "2026-12-02", dueNote: null }],
  });

  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.typed}`);
  await page.waitForText("Invoice CL-01");
  await page.waitFor("!!document.querySelector('[data-testid=due-date-conflict]')", { label: "the due-date note" });
  assert.equal(
    (await P.textOf(page, "[data-testid=due-date-conflict]")).replace(/\s+/g, " ").trim(),
    "This invoice has no payment schedule in Purchasing yet. Its due date in the Invoice Tracker (Nov 20, 2026) and the vendor's terms (Net 30 from invoice date: Dec 2, 2026) don't agree. Setting it up asks which one to use."
  );
  await page.clickText("Set up schedule", { exact: true });
  await page.waitForText("Choose which one the schedule uses.");
  const confirmDisabled = () =>
    page.evaluate(`(() => { const b = [...document.querySelectorAll('.MuiDrawer-paper button')].find((x) => x.innerText.trim() === 'Set up schedule'); return b ? b.disabled : null; })()`);
  assert.equal(await confirmDisabled(), true, "nothing chosen yet, so it can't be set up");
  await page.clickText("The date typed in the Invoice Tracker: Nov 20, 2026", { exact: true });
  assert.equal(await page.evaluate("!!document.querySelector('.MuiDrawer-paper').innerText.includes(\"The vendor's terms (Net 30 from invoice date): Dec 2, 2026\")"), true);
  assert.equal(await confirmDisabled(), false);
  await P.sleep(500); // let the panel finish sliding in
  await P.shot(page, "r2-4-purchasing-choice");
  await P.clickIn(page, P.DRAWER, "Set up schedule");
  await P.waitDrawerClosed(page);
  await page.waitFor("!document.querySelector('[data-testid=due-date-conflict]')", { label: "the note gone" });

  const after = await admin.get(`/invoices/${ids.typed}`);
  assert.equal(after.scheduled, true);
  assert.equal(after.termsSource, "legacy_due_date");
  assert.deepEqual(after.obligations.map((o) => o.dueDate), ["2026-11-20"]);
  assert.equal(after.dueDateChoice ?? null, null);
  await page.waitForText("Nov 20, 2026");
});

test("an archived invoice can have its due date chosen too, so it doesn't hold up the move", async () => {
  const plan = await require(path.join(BACKEND, "modules", "purchasing", "ledger", "public")).createPaymentMove({ sequelize: stack.db.sequelize }).plan();
  const waiting = plan.items.filter((i) => i.blockers.length);
  assert.deepEqual(
    waiting.map((i) => [i.invoiceNumber, i.blockers]),
    [["CL-02", ["Its due date needs a choice: the typed due date is 2026-11-25; the vendor's terms (Net 30 from invoice date) give 2026-12-02. Choose it in Purchasing first (Set up schedule on the invoice)."]]]
  );

  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.archived}`);
  await page.waitForText("Invoice CL-02");
  await page.waitFor("!!document.querySelector('[data-testid=archived-note]') && !!document.querySelector('[data-testid=due-date-conflict]')", { label: "the archived and due-date notes" });
  await page.clickText("Set up schedule", { exact: true });
  await page.waitForText("Choose which one the schedule uses.");
  await page.clickText("The vendor's terms (Net 30 from invoice date): Dec 2, 2026", { exact: true });
  await P.clickIn(page, P.DRAWER, "Set up schedule");
  await P.waitDrawerClosed(page);
  const after = await admin.get(`/invoices/${ids.archived}`);
  assert.equal(after.termsSource, "vendor_default");
  assert.deepEqual(after.obligations.map((o) => o.dueDate), ["2026-12-02"]);
  // Still archived: nothing on it can be paid, credited or held from here.
  const shown = await page.evaluate("[...document.querySelectorAll('button')].map((b) => b.innerText.trim())");
  ["Pay this invoice", "Mark paid", "Record credit", "Place hold", "Change schedule"].forEach((b) => assert.ok(!shown.includes(b), `${b} is shown`));
});

test("the move runs", async () => {
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-4", reason: "browser test of the due-date choice" });
  assert.equal(move.applied, true, JSON.stringify(move));
  // The Invoice Tracker follows what was chosen: CL-02's due date is now the terms' date.
  assert.equal((await fieldsOf("CL-01")).paymentDueBy, "2026-11-20");
  assert.equal((await fieldsOf("CL-02")).paymentDueBy, "2026-12-02");
});

test("after the move, a new invoice whose dates disagree asks first; going back saves nothing; the terms' date is used when chosen", async () => {
  await enterInvoice({ number: "CL-11", orderDate: "2026-12-01", dueDate: "2026-12-10" }); // net 30 → Dec 31
  await page.clickText("Create Invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(DIALOG)})`, { label: "the due-date question" });
  assert.equal(
    (await dialogText()).replace(/\s+/g, " ").trim(),
    `You typed Dec 10, 2026 as the due date. ${VENDOR}'s payment terms in Purchasing (Net 30 from invoice date) give Dec 31, 2026. ` +
      "Choose which one this invoice uses. Nothing is saved until you choose. If you choose the terms, the invoice's due date becomes theirs."
  );
  assert.deepEqual(await dialogButtons(), ["Back to the invoice", "Use the date typed (Dec 10, 2026)", "Use the vendor's terms (Dec 31, 2026)"]);
  await P.sleep(500); // let the window finish fading in
  await P.shot(page, "r2-4-invoice-tracker-choice");
  assert.equal(await fieldsOf("CL-11"), null, "nothing saved while the question is open");

  await page.clickText("Back to the invoice", { exact: true });
  await page.waitFor(`!document.querySelector(${js(DIALOG)})`, { label: "the question closed" });
  await page.waitForText("Create Invoice");
  assert.equal(await fieldsOf("CL-11"), null, "going back saves nothing");

  await page.clickText("Create Invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(DIALOG)})`, { label: "the due-date question again" });
  await page.clickText("Use the vendor's terms (Dec 31, 2026)", { exact: true });
  await page.waitForText("Invoice created");
  const saved = await fieldsOf("CL-11");
  assert.equal(saved.paymentDueBy, "2026-12-31");
  assert.equal(await sourceOf(saved.id), "vendor_default");
  assert.deepEqual((await admin.get(`/invoices/${saved.id}`)).obligations.map((o) => o.dueDate), ["2026-12-31"]);
});

test("choosing the date typed keeps it", async () => {
  await enterInvoice({ number: "CL-12", orderDate: "2026-12-01", dueDate: "2026-12-10" });
  await page.clickText("Create Invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(DIALOG)})`, { label: "the due-date question" });
  await page.clickText("Use the date typed (Dec 10, 2026)", { exact: true });
  await page.waitForText("Invoice created");
  const saved = await fieldsOf("CL-12");
  assert.equal(saved.paymentDueBy, "2026-12-10");
  assert.equal(await sourceOf(saved.id), "legacy_due_date");
  // Who chose, and what, is in the schedule's history.
  const ev = await one("SELECT afterJson FROM purchasingEvents WHERE invoiceId = :id AND action = 'schedule.changed' ORDER BY id DESC LIMIT 1", { id: saved.id });
  const payload = typeof ev.afterJson === "string" ? JSON.parse(ev.afterJson) : ev.afterJson;
  assert.equal(payload.dueDateChoice.choice, "typed");
  assert.equal(payload.dueDateChoice.typedDueDate, "2026-12-10");
});

test("a new invoice whose typed date is what the terms give saves without asking", async () => {
  await enterInvoice({ number: "CL-13", orderDate: "2026-12-01", dueDate: "2026-12-31" });
  await page.clickText("Create Invoice", { exact: true });
  await page.waitForText("Invoice created");
  assert.equal(await page.evaluate(`!!document.querySelector(${js(DIALOG)})`), false);
  assert.equal((await fieldsOf("CL-13")).paymentDueBy, "2026-12-31");
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
