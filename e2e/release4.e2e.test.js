"use strict";

// End-to-end: Release 4 (invoice entry in Purchasing) in a real browser against the real backend. Two invoices are
// entered in the Invoice Tracker before the payment move, as employees did (one has started receiving); then the
// payment move and the opening step run as in production (their real modules). Every check compares the screen with
// the API's own answer.
// - R4-1: an invoice added in Purchasing's form is the Invoice Tracker's invoice too, with the same total.
// - R4-4: after receiving starts, the form locks the vendor, lines, shipment and item check, and the rest can be fixed;
//   a save over someone else's newer save is refused and the form offers to load it.
// - R4-3: archive is refused while a payment is on the invoice; without, archive and restore from the invoice page.
// - R4-5: an invoice file added in Purchasing is the Invoice Tracker's invoice file; removing it removes it there too.
// - The Invoice Tracker asks before adding a vendor whose name is close to an existing one, and after receiving
//   starts it locks only the vendor, lines, shipment and item check.
// Vendors, invoices, products and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Lakeside Perfume Supply";

let stack;
let page;
let admin;
let vendorId;
let receivingId; // receiving started before the opening
let paidId; // has a $50 payment
let newId; // added through Purchasing's form
const js = (s) => JSON.stringify(s);
const todayNY = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const write = (p, body = {}) => admin.post(p, body, { "Idempotency-Key": P.requestKey() });
const entry = (id) => admin.get(`/invoices/${id}/entry`);
// Screenshots after MUI's label and button animations (about 200 ms) have finished.
const shot = async (name) => {
  await P.sleep(400);
  return P.shot(page, name);
};
const LINE = (n) => `[aria-label="Invoice lines"] > [role=listitem]:nth-child(${n})`;
const fieldDisabled = (root, label) =>
  page.evaluate(`(() => { const scope = document.querySelector(${js(root)}); const l = scope && [...scope.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)});
    const el = l && (l.htmlFor ? document.getElementById(l.htmlFor) : null); return el ? el.disabled : null; })()`);
const fieldValue = (root, label) =>
  page.evaluate(`(() => { const scope = document.querySelector(${js(root)}); const l = scope && [...scope.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)});
    const el = l && (l.htmlFor ? document.getElementById(l.htmlFor) : null); return el ? el.value : null; })()`);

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
  const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
  const base = (number) => ({
    vendorName: VENDOR,
    invoiceNumber: number,
    orderDate: "2026-12-01",
    items: [{ sku: "E2E-ROSE-100", quantity: 4, unitPrice: 25 }],
    miscellaneousAmount: 0,
    shippingAmount: 0,
  });
  // One invoice whose receiving has started: received, checked, and one row taken into stock.
  const rcv = await it("POST", "", base("LPS-1001"));
  receivingId = rcv.id;
  vendorId = rcv.vendorId;
  await it("PUT", `/${receivingId}`, { ...base("LPS-1001"), shipmentStatus: "received", receivedDate: "2026-12-04", itemCheckStatus: "verified", paymentStatus: "unpaid" });
  const review = await it("POST", `/${receivingId}/inbound-review`, {});
  for (const row of review.rows) {
    // eslint-disable-next-line no-await-in-loop
    await it("POST", `/${receivingId}/inbound-rows/resolve`, { rowId: row.id, actualQty: row.expectedQty });
  }
  await it("POST", `/${receivingId}/inbound-submit`, { rowIds: [review.rows[0].id] });
  paidId = (await it("POST", "", base("LPS-1002"))).id;

  // The payment move and the opening step, with their real modules, as the owner runs them in production.
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R4-MOVE", reason: "browser test of Release 4" });
  assert.equal(move.applied, true, JSON.stringify(move));
  const opened = await createInvoiceEntryOpening({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R4-OPEN", reason: "browser test of Release 4" });
  assert.equal(opened.applied, true, JSON.stringify(opened));
  await write("/payments", { vendorId, amountCents: 5000, method: "check", reference: "check 4410", allocations: [{ invoiceId: paidId, amountCents: 5000 }] });

  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("R4-1: an invoice added in Purchasing's form is the Invoice Tracker's invoice too, with the same total", async () => {
  assert.deepEqual(await admin.get("/invoice-entry"), { open: true, canCreate: true, canEdit: true, canArchive: true });
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("Invoices are added here or in the Invoice Tracker.");
  await page.clickText("New invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Add invoice")`, { label: "the form" });

  // Sent empty: nothing is saved, and the form says what to fix.
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitForText("Fix the highlighted fields, then save again.");
  await page.waitForText("Choose the vendor.");

  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await P.fillIn(page, P.DRAWER, "Invoice number", "LPS-4001");
  await P.fillIn(page, P.DRAWER, "Due date on the invoice", "2027-01-15");
  await P.fillIn(page, LINE(1), "Line 1 SKU", "E2E-ROSE-100");
  await P.fillIn(page, LINE(1), "Quantity", "2");
  await P.fillIn(page, LINE(1), "Unit price", "41.50");
  await P.clickIn(page, P.DRAWER, "Add line");
  await P.fillIn(page, LINE(2), "Line 2 SKU", "E2E-CEDAR-50");
  await P.fillIn(page, LINE(2), "Unit price", "18.25");
  await P.fillIn(page, P.DRAWER, "Shipping", "12.50");
  // Release 5.2: the bill's total is required; here the items add up to it.
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "113.75");
  await page.waitFor(`document.querySelector('[data-testid=form-total]').innerText === ${js(P.money(11375))}`, { label: "total $113.75" });
  await shot("r4-new-invoice-form");
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)", { label: "the new invoice's page" });
  newId = Number(await page.evaluate("location.pathname.split('/').pop()"));
  await page.waitForText("Invoice LPS-4001");

  const saved = await entry(newId);
  assert.equal(saved.vendorId, vendorId);
  assert.equal(saved.totalCents, 11375);
  assert.equal(saved.typedDueDate, "2027-01-15");
  assert.deepEqual(saved.lines.map((l) => [l.sku, l.quantity, l.unitPriceCents]), [["E2E-ROSE-100", 2, 4150], ["E2E-CEDAR-50", 1, 1825]]);
  const inTracker = await admin.app("GET", `/invoice-tracker/${newId}`);
  assert.equal(inTracker.invoiceNumber, "LPS-4001");
  assert.equal(Number(inTracker.totalAmount), 113.75);
  assert.equal(inTracker.vendorName, VENDOR);
});

test("R4-4: after receiving starts, the form locks the vendor and lines; the rest is fixed; a stale save is caught", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${receivingId}`);
  await page.waitForText("Invoice LPS-1001");
  await page.clickText("Edit invoice", { exact: true });
  await page.waitFor("!!document.querySelector('[data-testid=receiving-locks]')", { label: "the locked-fields note" });
  const note = await P.textOf(page, "[data-testid=receiving-locks]");
  assert.match(note, /vendor, item lines, shipment status and item check can.t change/);
  assert.equal(await fieldDisabled(LINE(1), "Line 1 SKU"), true);
  assert.equal(await fieldDisabled(P.DRAWER, "Vendor"), true);
  assert.equal(await fieldDisabled(P.DRAWER, "Notes"), false);
  assert.equal(await page.evaluate("[...document.querySelectorAll('.MuiDrawer-paper button')].some((b) => b.textContent.trim() === 'Add line')"), false);

  await P.fillIn(page, P.DRAWER, "Notes", "second box arrived");
  await P.fillIn(page, P.DRAWER, "Shipping", "20");
  await shot("r4-edit-after-receiving");
  await P.clickIn(page, P.DRAWER, "Save changes");
  await P.waitDrawerClosed(page);
  let saved = await entry(receivingId);
  assert.equal(saved.notes, "second box arrived");
  assert.equal(saved.shippingCents, 2000);
  assert.equal(saved.totalCents, 12000);

  // Someone else saves while the form is open: the save is refused and the form offers what is saved now.
  await page.clickText("Edit invoice", { exact: true });
  await page.waitFor("!!document.querySelector('[data-testid=receiving-locks]')", { label: "the form again" });
  await admin.raw("PUT", `/invoices/${receivingId}`, { notes: "changed elsewhere", expectedUpdatedAt: saved.updatedAt });
  await P.fillIn(page, P.DRAWER, "Notes", "my change");
  await P.clickIn(page, P.DRAWER, "Save changes");
  await page.waitForText("Someone saved this invoice after you opened it.");
  await P.clickIn(page, P.DRAWER, "Load the saved invoice");
  await page.waitFor("[...document.querySelectorAll('.MuiDrawer-paper textarea')].some((t) => t.value === 'changed elsewhere')", { label: "the saved notes loaded" });
  assert.equal(await fieldValue(P.DRAWER, "Notes"), "changed elsewhere");
  saved = await entry(receivingId);
  assert.equal(saved.notes, "changed elsewhere", "the refused save changed nothing");
  await P.clickIn(page, P.DRAWER, "Cancel");
  await P.waitDrawerClosed(page);
});

test("R4-3: archive is refused while a payment is on the invoice; without one, archive and restore from its page", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${paidId}`);
  await page.waitForText("Invoice LPS-1002");
  await page.clickText("Archive", { exact: true });
  await page.waitForText("Archive invoice");
  await P.clickIn(page, P.DRAWER, "Archive");
  await page.waitForText("This invoice has a $50.00 payment. Move or undo it first.");
  assert.equal((await entry(paidId)).isArchived, false);
  await P.clickIn(page, P.DRAWER, "Cancel");
  await P.waitDrawerClosed(page);

  await page.goto(`${stack.appUrl}/purchasing/invoices/${newId}`);
  await page.waitForText("Invoice LPS-4001");
  await page.clickText("Archive", { exact: true });
  await page.waitForText("Archive invoice");
  await P.fillIn(page, P.DRAWER, "Reason", "entered twice");
  await P.clickIn(page, P.DRAWER, "Archive");
  await P.waitDrawerClosed(page);
  await page.waitForText("This invoice is archived, so it is left out of balances");
  assert.equal((await entry(newId)).isArchived, true);
  assert.equal((await admin.call("GET", `/invoice-tracker/${newId}`)).status, 404, "the Invoice Tracker hides it with its archived invoices");
  const [[ev]] = await stack.db.sequelize.query("SELECT reason FROM purchasingEvents WHERE action = 'invoice.archived' AND invoiceId = :id", { replacements: { id: newId } });
  assert.equal(ev.reason, "entered twice");
  await shot("r4-archived");

  await page.clickText("Restore", { exact: true });
  await page.waitForText("Restore invoice");
  await P.clickIn(page, P.DRAWER, "Restore");
  await P.waitDrawerClosed(page);
  await page.waitFor("!document.querySelector('[data-testid=archived-note]')", { label: "the archived note gone" });
  assert.equal((await entry(newId)).isArchived, false);
});

test("R4-5: an invoice file added in Purchasing is the Invoice Tracker's invoice file; removing it removes it there too", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${newId}`);
  await page.waitForText("The invoice file, payment proofs and packing slips.");
  await page.clickText("Add file", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the add-file panel" });
  await P.selectIn(page, P.DRAWER, "Kind", "Invoice file");
  await P.chooseFile(page, "File", { name: "lps-4001.pdf", type: "application/pdf", content: "%PDF-1.4\n% LPS-4001 from the vendor\n%%EOF\n" });
  await P.clickIn(page, P.DRAWER, "Add file");
  await P.waitDrawerClosed(page);
  await page.waitFor("(() => { const t = [...document.querySelectorAll('table')].find((x) => x.getAttribute('aria-label') === 'Files'); return t && t.innerText.includes('lps-4001.pdf'); })()", { label: "the file listed" });
  let inTracker = await admin.app("GET", `/invoice-tracker/${newId}`);
  assert.equal(inTracker.invoiceAttachmentAvailable, true);
  assert.equal(inTracker.invoiceAttachmentOriginalName, "lps-4001.pdf");
  await shot("r4-files");

  await P.clickInRow(page, "Files", "lps-4001.pdf", "Remove lps-4001.pdf");
  await page.waitForText("Remove file");
  await P.fillIn(page, P.DRAWER, "Reason", "uploaded to the wrong invoice");
  await P.clickIn(page, P.DRAWER, "Remove");
  await P.waitDrawerClosed(page);
  await page.waitFor("(() => { const t = [...document.querySelectorAll('table')].find((x) => x.getAttribute('aria-label') === 'Files'); return t && !t.innerText.includes('lps-4001.pdf'); })()", { label: "the file gone" });
  inTracker = await admin.app("GET", `/invoice-tracker/${newId}`);
  assert.equal(inTracker.invoiceAttachmentAvailable, false);
});

test("Dec 10: a packing slip is added under Kind \"Packing slip\" and stays out of the Invoice Tracker", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${newId}`);
  await page.waitForText("The invoice file, payment proofs and packing slips.");
  await page.clickText("Add file", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)})`, { label: "the add-file panel" });
  await P.selectIn(page, P.DRAWER, "Kind", "Packing slip");
  await page.waitForText("It is kept here only; the Invoice Tracker doesn't show it.");
  await P.chooseFile(page, "File", { name: "lps-4001-packing.pdf", type: "application/pdf", content: "%PDF-1.4\n% LPS-4001 packing slip\n%%EOF\n" });
  await P.clickIn(page, P.DRAWER, "Add file");
  await P.waitDrawerClosed(page);
  await page.waitFor("(() => { const t = [...document.querySelectorAll('table')].find((x) => x.getAttribute('aria-label') === 'Files'); return t && t.innerText.includes('lps-4001-packing.pdf'); })()", { label: "the packing slip listed" });
  const rows = await P.rowsOf(page, "Files");
  assert.ok(rows.some((r) => r.includes("lps-4001-packing.pdf") && r.includes("Packing slip")), rows.join("\n"));
  const inTracker = await admin.app("GET", `/invoice-tracker/${newId}`);
  assert.equal(inTracker.invoiceAttachmentAvailable, false, "not the Invoice Tracker's invoice file");
  assert.ok(!inTracker.paymentProofs.some((p) => p.originalName === "lps-4001-packing.pdf"), "not a payment proof");
  await shot("dec10-packing-slip");

  await P.clickInRow(page, "Files", "lps-4001-packing.pdf", "Remove lps-4001-packing.pdf");
  await page.waitForText("The file is removed from this invoice. The file and the reason are kept for the history.");
  await P.fillIn(page, P.DRAWER, "Reason", "test file, not needed");
  await P.clickIn(page, P.DRAWER, "Remove");
  await P.waitDrawerClosed(page);
});

test("the Invoice Tracker asks before adding a vendor with a similar name, and after receiving locks only some fields", async () => {
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText("LPS-1001");

  // After receiving started: the note, the vendor locked, the notes still editable.
  const opened = await page.evaluate(`(() => { const r = [...document.querySelectorAll('tbody tr')].find((x) => x.innerText.includes('LPS-1001')); if (!r) return false; r.click(); return true; })()`);
  assert.ok(opened, "invoice row");
  await page.waitFor("!!document.querySelector('[data-testid=receiving-locks]')", { label: "the tracker's locked-fields note" });
  const state = await page.evaluate(`(() => { const d = document.querySelector('[role=dialog]');
    const byLabel = (t) => { const l = [...d.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === t); return l && document.getElementById(l.htmlFor); };
    return { vendor: byLabel('Vendor Name').disabled, notes: byLabel('Notes').disabled, number: byLabel('Invoice Number').disabled }; })()`);
  assert.deepEqual(state, { vendor: true, notes: false, number: false });
  await shot("r4-tracker-after-receiving");
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText("LPS-1001");

  await page.clickText("New Invoice", { exact: true });
  await page.waitForText("Create Invoice");
  await page.clickText("Add Vendor", { exact: true });
  await page.waitFor("[...document.querySelectorAll('[role=dialog] h2')].some((h) => h.innerText.trim() === 'Add Vendor')", { label: "Add Vendor window" });
  const typed = await page.evaluate(`(() => { const d = [...document.querySelectorAll('[role=dialog]')].find((x) => [...x.querySelectorAll('h2')].some((h) => h.innerText.trim() === 'Add Vendor'));
    const input = d && d.querySelector('input'); if (!input) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${js(`${VENDOR} Inc`)});
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  assert.ok(typed);
  await page.clickText("Save Vendor", { exact: true });
  await page.waitForText("Is this a different vendor?");
  const listed = await P.textOf(page, "[data-testid=similar-vendors]");
  assert.ok(listed.includes(VENDOR), listed);
  const before = (await admin.get(`/vendors?q=${encodeURIComponent("Lakeside")}&status=all`)).items.length;
  assert.equal(before, 1, "nothing saved before the answer");
  await shot("r4-tracker-similar-vendor");
  await page.clickText("Yes, add a new vendor", { exact: true });
  await page.waitForText("Vendor added");
  const names = (await admin.get(`/vendors?q=${encodeURIComponent("Lakeside")}&status=all`)).items.map((v) => v.name).sort();
  assert.deepEqual(names, [VENDOR, `${VENDOR} Inc`]);
});

test("R2-4 in Purchasing's form: a typed due date that differs from the vendor's terms asks which one to use", async () => {
  const terms = (await admin.post("/vendors", { name: "Brightwater Scents", categoryCode: "distributor", vendorCode: "BWS01" })).vendor;
  await admin.post(`/vendors/${terms.id}/agreements`, { kind: "terms", effectiveFrom: "2026-01-01", termsJson: { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" } });
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("LPS-1001");
  await page.clickText("New invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Add invoice")`, { label: "the form" });
  await P.pickVendorIn(page, P.DRAWER, "Vendor", "Brightwater Scents");
  await P.fillIn(page, P.DRAWER, "Invoice number", "BWS-501");
  await P.fillIn(page, P.DRAWER, "Order date", "2026-12-01");
  await P.fillIn(page, P.DRAWER, "Due date on the invoice", "2027-01-15");
  await P.fillIn(page, LINE(1), "Line 1 SKU", "E2E-ROSE-100");
  await P.fillIn(page, LINE(1), "Unit price", "30");
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "30");

  // The first save is refused with both dates; the form asks, and "Add invoice" waits for the answer.
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("!!document.querySelector('[data-testid=due-date-choice]')", { label: "the due-date question" });
  const asked = await P.textOf(page, "[data-testid=due-date-choice]");
  assert.match(asked, /The due date on the invoice: Jan 15, 2027/);
  assert.match(asked, /The vendor's terms \(Net 30 from invoice date\): Dec 31, 2026/);
  const addDisabled = () => page.evaluate("[...document.querySelectorAll('.MuiDrawer-paper button')].find((b) => b.textContent.trim() === 'Add invoice').disabled");
  assert.equal(await addDisabled(), true);
  await shot("r2-4-purchasing-form-due-date-choice");

  // Changing the typed date withdraws the question: the dates it showed no longer apply.
  await P.fillIn(page, P.DRAWER, "Due date on the invoice", "2027-01-20");
  await page.waitFor("!document.querySelector('[data-testid=due-date-choice]')", { label: "the question withdrawn" });
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("!!document.querySelector('[data-testid=due-date-choice]')", { label: "the question again" });
  assert.match(await P.textOf(page, "[data-testid=due-date-choice]"), /The due date on the invoice: Jan 20, 2027/);

  await page.clickText("The due date on the invoice: Jan 20, 2027");
  assert.equal(await addDisabled(), false);
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)", { label: "the new invoice's page" });
  await page.waitForText("Invoice BWS-501");
  const id = Number(await page.evaluate("location.pathname.split('/').pop()"));
  // The refused saves wrote nothing: this save would have been refused as a duplicate otherwise.
  const detail = await admin.get(`/invoices/${id}`);
  assert.deepEqual(detail.obligations.filter((o) => o.status !== "superseded").map((o) => [o.dueDate, o.amountCents]), [["2027-01-20", 3000]]);
  assert.equal(detail.dueDateChoice ?? null, null, "nothing left to choose");
});

test("Dec 12: the vendor gave no invoice number: ticking the box shows the number that will be made, and saving makes it", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("LPS-1001");
  await page.clickText("New invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Add invoice")`, { label: "the form" });
  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await P.fillIn(page, P.DRAWER, "Invoice number", "typed first");
  await P.fillIn(page, P.DRAWER, "Order date", "2026-12-11");
  await page.clickText("The vendor gave no invoice number", { exact: true });
  await page.waitFor("(document.querySelector('[data-testid=made-up-number]') || {}).value === 'NONUM-2026-12-11'", { label: "the number that will be made" });
  await page.waitForText("Made when you save. If this vendor already has one with this order date, it ends in -2, -3 and so on.");
  await P.fillIn(page, LINE(1), "Line 1 SKU", "E2E-ROSE-100");
  await P.fillIn(page, LINE(1), "Unit price", "30");
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "30");
  assert.ok((await page.horizontalOverflow()) <= 1, "no sideways scroll");
  await shot("no-invoice-number-form");
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)", { label: "the new invoice's page" });
  await page.waitForText("Invoice NONUM-2026-12-11");
  const id = Number(await page.evaluate("location.pathname.split('/').pop()"));
  assert.equal((await entry(id)).invoiceNumber, "NONUM-2026-12-11");
  assert.equal((await admin.app("GET", `/invoice-tracker/${id}`)).invoiceNumber, "NONUM-2026-12-11", "the same number in the Invoice Tracker");

  // The vendor's next one with that order date: -2. Unticking gives the typed number back, and it is needed again.
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("NONUM-2026-12-11");
  await page.clickText("New invoice", { exact: true });
  await page.waitFor(`!!document.querySelector(${js(P.DRAWER)}) && document.querySelector(${js(P.DRAWER)}).innerText.includes("Add invoice")`, { label: "the form" });
  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await P.fillIn(page, P.DRAWER, "Order date", "2026-12-11");
  await page.clickText("The vendor gave no invoice number", { exact: true });
  await page.waitFor("!!document.querySelector('[data-testid=made-up-number]')", { label: "ticked" });
  await page.clickText("The vendor gave no invoice number", { exact: true });
  await page.waitFor("!document.querySelector('[data-testid=made-up-number]')", { label: "unticked" });
  await P.fillIn(page, LINE(1), "Line 1 SKU", "E2E-ROSE-100");
  await P.fillIn(page, LINE(1), "Unit price", "30");
  await P.fillIn(page, P.DRAWER, "Invoice total (from the bill)", "30");
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitForText('Enter the invoice number, or tick "The vendor gave no invoice number".');
  await page.clickText("The vendor gave no invoice number", { exact: true });
  await P.clickIn(page, P.DRAWER, "Add invoice");
  await page.waitFor("/^\\/purchasing\\/invoices\\/\\d+$/.test(location.pathname)", { label: "the second invoice's page" });
  await page.waitForText("Invoice NONUM-2026-12-11-2");
});
