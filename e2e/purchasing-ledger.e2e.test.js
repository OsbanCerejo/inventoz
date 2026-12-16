"use strict";

// End-to-end: Purchasing invoices, payments, credits, holds, Overview and Reports in a real browser against the
// real backend. Invoices are entered through the Invoice Tracker's own route, as employees do today. Every check
// compares the screen with the API's own answer. Vendors, invoices, products and amounts are invented.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const BUYER = { email: "e2e-ap-clerk@example.test", password: "e2e-Clerk-password-1" };
const VENDOR = "Lakeside Beauty Wholesale";

let stack;
let page;
let admin;
let today;
let vendorId;
const inv = {}; // invoice number → invoice id
const txn = {}; // name → transaction id

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
};
const inDrawer = (label) => P.clickIn(page, P.DRAWER, label);
const fillD = (label, value) => P.fillIn(page, P.DRAWER, label, value);
const write = (path, body = {}) => admin.post(path, body, { "Idempotency-Key": P.requestKey() });
const detail = (number) => admin.get(`/invoices/${inv[number]}`);
const openInvoice = async (number) => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${inv[number]}`);
  await page.waitForText(`Invoice ${number}`);
};
/** Waits until the headline tile shows `value` (the screen reloads after a save). */
const waitKpi = (label, value) =>
  page.waitFor(
    `(() => { const p = [...document.querySelectorAll('p')].find((x) => x.innerText.trim() === ${JSON.stringify(label)} && x.nextElementSibling); return p && p.nextElementSibling.innerText.trim() === ${JSON.stringify(value)}; })()`,
    { label: `${label} shows ${value}` }
  );

/** The status labels next to the page title that starts with `title`. */
const HEADER_CHIPS = "(title) => { const h = [...document.querySelectorAll('h2')].find((x) => x.innerText.trim().startsWith(title)); return h ? [...h.parentElement.children].filter((e) => e !== h).map((e) => e.innerText.trim()) : []; }";
const headerChips = (pg, title) => pg.evaluate(`(${HEADER_CHIPS})(${JSON.stringify(title)})`);

/** Waits until the payment or credit form lists exactly these invoices to apply to (not its loading placeholder). */
const waitApplyFields = (numbers) =>
  page.waitFor(
    `(() => { const got = [...document.querySelectorAll(".MuiDrawer-paper label")].map((l) => l.innerText.trim()).filter((t) => t.startsWith("Apply to ")).sort(); return JSON.stringify(got) === ${JSON.stringify(JSON.stringify(numbers.map((x) => `Apply to ${x}`).sort()))}; })()`,
    { label: `apply fields for ${numbers.join(", ")}` }
  );

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.createUser(db, {
        name: "E2E AP Clerk",
        email: BUYER.email,
        password: BUYER.password,
        grants: ["vendors.view", "payments.view", "payments.record", "payments.reverse", "credits.record", "holds.manage"],
      });
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 0 });
      await db.Products.create({ sku: "E2E-AMBER-50", brand: "Test Brand", itemName: "Amber Mist", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "reports", "vendors"], "write", "permitted");
      // Money writes are done in Purchasing for these tests (test database only).
      await P.setAuthority(db, "service");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  today = (await admin.get("/dashboard")).today;
  page = await launch({ width: 1366, height: 900 });
  await signInAs(ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("a vendor created in Purchasing gets invoices from the Invoice Tracker, and the invoice list shows them", async () => {
  await page.goto(`${stack.appUrl}/purchasing/vendors`);
  await page.waitForText("New vendor");
  await page.clickText("New vendor", { exact: true });
  await page.fill("Name", VENDOR);
  await inDrawer("Create vendor");
  await page.waitFor("/^\\/purchasing\\/vendors\\/\\d+$/.test(location.pathname)", { label: "vendor page" });
  vendorId = Number(await page.evaluate("location.pathname.split('/').pop()"));
  assert.equal((await admin.get(`/vendors/${vendorId}`)).name, VENDOR);

  // The vendor's terms (Net 30 from the invoice date), in force before the orders.
  await admin.post(`/vendors/${vendorId}/agreements`, {
    kind: "terms",
    effectiveFrom: addDays(today, -120),
    termsJson: { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" },
  });
  // Invoices typed in the Invoice Tracker for this vendor.
  const invoices = [
    ["LB-1001", -40, [["E2E-ROSE-100", 4, 25]], 0], // $100.00, due 10 days ago
    ["LB-1002", -5, [["E2E-AMBER-50", 2, 60]], 15], // $135.00
    ["LB-1003", -10, [["E2E-ROSE-100", 10, 30]], 0], // $300.00
    ["LB-1004", -20, [["E2E-AMBER-50", 5, 40]], 0], // $200.00
    ["LB-1005", -2, [["E2E-ROSE-100", 2, 40]], 0], // $80.00
  ];
  for (const [number, days, items, shipping] of invoices) {
    // eslint-disable-next-line no-await-in-loop
    const created = await admin.app("POST", "/invoice-tracker", {
      vendorId,
      invoiceNumber: number,
      orderDate: addDays(today, days),
      items: items.map(([sku, quantity, unitPrice]) => ({ sku, quantity, unitPrice })),
      shippingAmount: shipping,
      miscellaneousAmount: 0,
    });
    inv[number] = created.id;
  }

  await page.goto(`${stack.appUrl}/purchasing/invoices?vendorId=${vendorId}`);
  await page.waitForText("LB-1005");
  const api = await admin.get(`/invoices?vendorId=${vendorId}&pageSize=50`);
  assert.equal(api.total, 5);
  const rows = await P.rowsOf(page, "Invoices");
  assert.equal(rows.length, api.total);
  api.items.forEach((i) => {
    const row = rows.find((r) => r.includes(i.invoiceNumber));
    assert.ok(row, `${i.invoiceNumber} listed`);
    assert.ok(row.includes(VENDOR) && row.includes(P.money(i.totalCents)) && row.includes("No schedule yet"), row);
    assert.equal(i.status, "not_scheduled");
  });
  assert.deepEqual(
    api.items.map((i) => i.totalCents).sort((a, b) => a - b),
    [8000, 10000, 13500, 20000, 30000]
  );
  // The vendor filter shows the vendor by name.
  assert.ok(await page.evaluate(`[...document.querySelectorAll('input')].some((i) => i.value.startsWith(${JSON.stringify(VENDOR)}))`));
});

test("setting up the payment schedule uses the vendor's terms", async () => {
  await openInvoice("LB-1001");
  await page.waitForText("has no payment schedule in Purchasing yet");
  await page.clickText("Set up schedule", { exact: true });
  await page.waitForText("Set up payment schedule");
  await inDrawer("Set up schedule");
  await P.waitDrawerClosed(page);
  await waitKpi("Open", P.money(10000));
  const d = await detail("LB-1001");
  assert.equal(d.scheduled, true);
  assert.equal(d.termsSource, "vendor_default");
  assert.equal(d.obligations.length, 1);
  assert.equal(d.obligations[0].dueDate, addDays(today, -10), "Net 30 from the order date");
  assert.equal(d.openCents, 10000);
  assert.equal(d.overdueCents, 10000);
  assert.equal(await P.kpi(page, "Overdue"), P.money(d.overdueCents));
  assert.equal(await P.kpi(page, "Payable now"), P.money(d.payableNowCents));
  assert.ok((await page.text()).includes(d.termsLabel), "terms shown under the title");
  // The other invoices get their schedules the same way (through the API).
  for (const number of ["LB-1002", "LB-1003", "LB-1004", "LB-1005"]) {
    // eslint-disable-next-line no-await-in-loop
    await write(`/invoices/${inv[number]}/terms`);
  }
});

test("pay this invoice: the payment form opens filled in for it, and the invoice is paid", async () => {
  await openInvoice("LB-1001");
  await page.clickText("Pay this invoice", { exact: true });
  await page.waitForText("Pay invoice LB-1001");
  await waitApplyFields(["LB-1001", "LB-1002", "LB-1003", "LB-1004", "LB-1005"]);
  const values = await page.evaluate(`(() => {
    const d = document.querySelector('.MuiDrawer-paper');
    const field = (name) => { const l = [...d.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === name); return l && document.getElementById(l.htmlFor).value; };
    return { amount: field('Amount paid'), apply: field('Apply to LB-1001'), vendor: field('Vendor') }; })()`);
  // The vendor comes preselected with its code (before Dec 7 it read "Lakeside Beauty Wholesale ()").
  const code = (await admin.get(`/vendors/${vendorId}`)).vendorCode;
  assert.ok(code, "the vendor has a code");
  assert.deepEqual(values, { amount: "100.00", apply: "100.00", vendor: `${VENDOR} (${code})` });
  await P.selectIn(page, P.DRAWER, "Method", "Bank transfer"); // Dec 10
  await inDrawer(`Record ${P.money(10000)}`);
  await P.waitDrawerClosed(page);
  await waitKpi("Open", P.money(0));
  const d = await detail("LB-1001");
  assert.equal(d.status, "paid");
  assert.equal(d.openCents, 0);
  assert.equal(d.applications.length, 1);
  const payments = await admin.get(`/payments?vendorId=${vendorId}&type=payment`);
  assert.equal(payments.total, 1);
  assert.equal(payments.items[0].amountCents, 10000);
  assert.equal(payments.items[0].appliedCents, 10000);
  assert.equal(payments.items[0].method, "bank_transfer");
  txn.first = payments.items[0].id;
  const rows = await P.rowsOf(page, "Payments and credits applied");
  assert.ok(rows[0].includes(d.applications[0].transactionNumber) && rows[0].includes(P.money(10000)) && rows[0].includes("Applied"), rows[0]);
  assert.deepEqual(await headerChips(page, "Invoice LB-1001"), ["Paid"]);
});

test("one payment applied to two invoices", async () => {
  await page.goto(`${stack.appUrl}/purchasing/payments`);
  await page.waitForText("Payments and credits");
  await page.clickText("Record payment", { exact: true });
  await page.waitForText("Money we sent to the vendor.");
  await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
  await waitApplyFields(["LB-1002", "LB-1003", "LB-1004", "LB-1005"]);
  await fillD("Amount paid", "335.00");
  await fillD("Apply to LB-1002", "135.00");
  await fillD("Apply to LB-1004", "200.00");
  await page.waitForText(`Applied: ${P.money(33500)}`);
  await page.waitForText(`Kept as an advance: ${P.money(0)}`);
  await inDrawer(`Record ${P.money(33500)}`);
  await page.waitFor("/^\\/purchasing\\/payments\\/\\d+$/.test(location.pathname)", { label: "payment page" });
  const id = Number(await page.evaluate("location.pathname.split('/').pop()"));
  txn.two = id;
  const t = await admin.get(`/payments/${id}`);
  assert.equal(t.amountCents, 33500);
  assert.equal(t.appliedCents, 33500);
  assert.deepEqual(
    t.applications.map((a) => [a.invoiceNumber, a.amountCents]).sort(),
    [
      ["LB-1002", 13500],
      ["LB-1004", 20000],
    ]
  );
  await page.waitForText(`Payment ${t.number}`);
  assert.equal(await P.kpi(page, "Applied to invoices"), P.money(33500));
  assert.equal(await P.kpi(page, "Unapplied"), P.money(0));
  const rows = await P.rowsOf(page, "Applied to");
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.includes("LB-1002") && r.includes(P.money(13500))));
  assert.ok(rows.some((r) => r.includes("LB-1004") && r.includes(P.money(20000))));
  assert.equal((await detail("LB-1002")).status, "paid");
  assert.equal((await detail("LB-1004")).status, "paid");
});

test("a partial payment leaves the right open balance", async () => {
  await openInvoice("LB-1003");
  await page.clickText("Pay this invoice", { exact: true });
  await page.waitForText("Pay invoice LB-1003");
  await waitApplyFields(["LB-1003", "LB-1005"]);
  await fillD("Amount paid", "120.00");
  await fillD("Apply to LB-1003", "120.00");
  await inDrawer(`Record ${P.money(12000)}`);
  await P.waitDrawerClosed(page);
  await waitKpi("Open", P.money(18000));
  const d = await detail("LB-1003");
  assert.equal(d.openCents, 18000);
  assert.equal(d.appliedCents, 12000);
  assert.equal(d.status, "partially_paid");
  await page.goto(`${stack.appUrl}/purchasing/invoices?vendorId=${vendorId}`);
  await page.waitForText("LB-1003");
  const row = (await P.rowsOf(page, "Invoices")).find((r) => r.includes("LB-1003"));
  assert.ok(row.includes(P.money(18000)) && row.includes("Partly paid") && row.includes(P.money(12000)), row);
});

test("a vendor credit applied to an invoice lowers what is open", async () => {
  await openInvoice("LB-1005");
  await page.clickText("Record credit", { exact: true });
  await page.waitForText("A credit memo from the vendor lowers what we owe.");
  await waitApplyFields(["LB-1003", "LB-1005"]);
  await fillD("Credit amount", "30.00");
  await P.selectIn(page, P.DRAWER, "Category", "Pricing error");
  await fillD("Vendor's memo number", "CM-0077");
  await fillD("Apply to LB-1005", "30.00");
  await inDrawer(`Record ${P.money(3000)} credit`);
  await P.waitDrawerClosed(page);
  await waitKpi("Open", P.money(5000));
  const d = await detail("LB-1005");
  assert.equal(d.openCents, 5000);
  assert.equal(d.appliedByType.creditCents, 3000);
  const credits = await admin.get(`/payments?vendorId=${vendorId}&type=credit_memo`);
  assert.equal(credits.total, 1);
  assert.equal(credits.items[0].categoryCode, "pricing_error");
  assert.equal(credits.items[0].memoNumber, "CM-0077");
  assert.equal(credits.items[0].appliedCents, 3000);
  const row = (await P.rowsOf(page, "Payments and credits applied"))[0];
  assert.ok(row.includes(credits.items[0].number) && row.includes("Credit") && row.includes(P.money(3000)), row);
});

test("reversing a payment takes two steps without a browser dialog, and the invoice is open again", async () => {
  await page.goto(`${stack.appUrl}/purchasing/payments/${txn.first}`);
  const before = await admin.get(`/payments/${txn.first}`);
  await page.waitForText(`Payment ${before.number}`);
  await page.evaluate("window.__e2eDialogs = 0; window.confirm = () => { window.__e2eDialogs += 1; return true; }; window.alert = () => { window.__e2eDialogs += 1; };");
  await page.clickText("Reverse", { exact: true });
  await page.waitForText(`Reverse ${before.number}`);
  await fillD("Reason", "Bank returned the ACH");
  await inDrawer("Continue");
  await page.waitForText(`${before.number} for ${P.money(10000)} will be marked reversed`);
  await page.waitForText(`LB-1001 (${P.money(10000)})`);
  assert.equal((await admin.get(`/payments/${txn.first}`)).status, "posted", "nothing happens before the second step");
  await inDrawer("Confirm reversal");
  await P.waitDrawerClosed(page);
  await page.waitFor(`(${HEADER_CHIPS})(${JSON.stringify(`Payment ${before.number}`)}).includes("Reversed")`, { label: "reversed status in the header" });
  assert.equal(await page.evaluate("window.__e2eDialogs"), 0);
  const t = await admin.get(`/payments/${txn.first}`);
  assert.equal(t.status, "reversed");
  assert.equal(t.statusReason, "Bank returned the ACH");
  const d = await detail("LB-1001");
  assert.equal(d.openCents, 10000);
  assert.equal(d.status, "unpaid");
  await openInvoice("LB-1001");
  await waitKpi("Open", P.money(10000));
});

test("placing and releasing a hold changes what is payable now, not what is owed", async () => {
  await openInvoice("LB-1003");
  await waitKpi("Payable now", P.money(18000));
  await page.clickText("Place hold", { exact: true });
  await page.waitForText("A hold keeps an amount from being paid");
  await fillD("Amount to hold", "50.00");
  await P.selectIn(page, P.DRAWER, "Why", "Total disputed");
  await fillD("Notes", "Vendor billed 10 units; 8 arrived");
  await inDrawer("Place hold");
  await P.waitDrawerClosed(page);
  await waitKpi("Payable now", P.money(13000));
  let d = await detail("LB-1003");
  assert.equal(d.heldCents, 5000);
  assert.equal(d.payableNowCents, 13000);
  assert.equal(d.openCents, 18000, "what is owed doesn't change");
  assert.equal(await P.kpi(page, "Open"), P.money(18000));
  const hold = (await P.rowsOf(page, "Holds"))[0];
  assert.ok(hold.includes("Total disputed") && hold.includes(P.money(5000)) && hold.includes("On hold"), hold);

  await P.clickInRow(page, "Holds", "Total disputed", "Release hold Total disputed");
  await page.waitForText("The held amount can be paid again.");
  await fillD("Reason", "Vendor confirmed the total");
  await inDrawer("Release hold");
  await P.waitDrawerClosed(page);
  await waitKpi("Payable now", P.money(18000));
  d = await detail("LB-1003");
  assert.equal(d.heldCents, 0);
  assert.equal(d.allHolds[0].status, "released");
  assert.ok((await P.rowsOf(page, "Holds"))[0].includes("Released"));
});

test("Overview totals match the invoice list and the API", async () => {
  const dash = await admin.get("/dashboard");
  const list = await admin.get("/invoices?pageSize=200");
  // LB-1001 $100 (overdue) + LB-1003 $180 + LB-1005 $50 are open.
  assert.equal(dash.outstandingCents, 33000);
  assert.equal(list.totals.openCents, dash.outstandingCents);
  assert.equal(list.totals.overdueCents, dash.buckets.overdue);
  assert.equal(dash.buckets.overdue, 10000);

  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("When it is due");
  assert.equal(await P.kpi(page, "Outstanding"), P.money(dash.outstandingCents));
  assert.equal(await P.kpi(page, "Overdue"), P.money(dash.buckets.overdue));
  assert.equal(await P.kpi(page, "Payable now"), P.money(dash.payableNowCents));
  assert.equal(await P.kpi(page, "Unused credits and advances"), P.money(dash.creditsCents + dash.advancesCents));
  // The strip's six parts are the API's buckets and add up to what is outstanding.
  const strip = await page.evaluate("Object.fromEntries([...document.querySelectorAll('[data-testid=due-strip] [data-bucket]')].map((x) => [x.dataset.bucket, x.querySelector('dd').innerText.trim()]))");
  assert.deepEqual(strip, Object.fromEntries(Object.entries(dash.buckets).map(([b, cents]) => [b, P.money(cents)])));
  assert.equal(Object.values(dash.buckets).reduce((a, b) => a + b, 0), dash.outstandingCents);
  const vendorRow = (await P.rowsOf(page, "Balances by vendor")).find((r) => r.includes(VENDOR));
  assert.ok(vendorRow && vendorRow.includes(P.money(33000)) && vendorRow.includes(P.money(10000)), vendorRow);

  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  await page.waitForText("LB-1003");
  assert.equal(await P.kpi(page, "Open"), P.money(list.totals.openCents), "the list's open total equals Overview's outstanding");
  // The boxes add up to Open, and nothing is on hold here, so what is overdue is all that is due now.
  const s = list.summary;
  assert.deepEqual([s.openCents, s.dueNowCents, s.dueNowCents + s.next7Cents + s.laterCents + s.heldCents], [33000, 10000, 33000]);
  for (const [box, cents] of [["Due now", s.dueNowCents], ["Next 7 days", s.next7Cents], ["Later", s.laterCents], ["On hold", s.heldCents]]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await P.kpi(page, box), P.money(cents), box);
  }
});

test("aging report and integrity checks match the API", async () => {
  await page.goto(`${stack.appUrl}/purchasing/reports`);
  await page.waitFor("document.querySelectorAll('table[aria-label=\"Aging by vendor\"] tbody tr').length >= 1", { label: "aging rows" });
  const asOf = await page.evaluate("[...document.querySelectorAll('label')].find((l) => l.innerText.trim() === 'As of').control.value");
  const aging = await admin.get(`/reports/aging?asOf=${asOf}`);
  assert.equal(aging.totalCents, (await admin.get("/dashboard")).outstandingCents, "aging adds up to what is outstanding");
  const rows = await P.rowsOf(page, "Aging by vendor");
  assert.equal(rows.length, aging.vendors.length);
  const mine = aging.vendors.find((v) => v.vendorId === vendorId);
  const row = rows.find((r) => r.includes(VENDOR));
  aging.keys.forEach((k) => {
    if (mine.buckets[k]) assert.ok(row.includes(P.money(mine.buckets[k])), `${k} in ${row}`);
  });
  assert.equal(mine.buckets.a30, 10000, "LB-1001 is 1–30 days late");
  assert.ok((await P.footOf(page, "Aging by vendor")).endsWith(P.money(aging.totalCents)));

  const controls = await admin.get("/reports/controls");
  await page.waitFor("!!document.querySelector('[data-testid=controls-summary]')", { label: "integrity summary" });
  const summary = await P.textOf(page, "[data-testid=controls-summary]");
  if (controls.ok) assert.ok(summary.includes(`All ${controls.checks.length} checks pass`), summary);
  else controls.checks.filter((c) => !c.ok).forEach((c) => assert.ok(summary.includes(c.name), summary));
  const listed = await page.evaluate("document.querySelectorAll('ul[aria-label=\"Integrity checks\"] > li').length");
  assert.equal(listed, controls.checks.length);
});

test("exports download exactly the file the API serves", async () => {
  await page.goto(`${stack.appUrl}/purchasing/reports`);
  await page.waitForText("Download payments and credits");
  await P.captureDownloads(page);
  await page.clickText("Download payments and credits", { exact: true });
  await page.waitForText("Payments and credits downloaded.");
  const [payments] = await P.downloads(page);
  const api = await admin.call("GET", "/api/purchasing/exports/payments");
  assert.equal(api.status, 200);
  assert.equal(payments.text, api.body);
  assert.match(payments.name, /^payments-\d{4}-\d{2}-\d{2}\.csv$/);
  const all = await admin.get("/payments?type=payment&pageSize=100");
  assert.ok(all.total >= 3);
  all.items.forEach((t) => assert.ok(payments.text.includes(t.number), `${t.number} in the file`));

  const asOf = await page.evaluate("[...document.querySelectorAll('label')].find((l) => l.innerText.trim() === 'Aging as of').control.value");
  await P.captureDownloads(page);
  await page.clickText("Download aging", { exact: true });
  await page.waitForText("Aging downloaded.");
  const [agingFile] = await P.downloads(page);
  const apiAging = await admin.call("GET", `/api/purchasing/exports/aging?asOf=${asOf}`);
  assert.equal(agingFile.text, apiAging.body);
  assert.equal(agingFile.name, `aging-${asOf}.csv`);
});

test("money writes not moved to Purchasing yet: a calm banner, read-only forms, and the API refuses", async () => {
  await P.setAuthority(stack.db, "legacy_route");
  try {
    const refused = await admin.raw("POST", "/payments", { vendorId, amountCents: 1000, method: "ach" }, { "Idempotency-Key": P.requestKey() });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "not_moved_to_purchasing");
    const holdRefused = await admin.raw("POST", "/holds", { invoiceId: inv["LB-1003"], reason: "other" }, { "Idempotency-Key": P.requestKey() });
    assert.equal(holdRefused.body.code, "not_moved_to_purchasing");
    const before = (await admin.get(`/payments?vendorId=${vendorId}`)).total;

    // An admin sees it straight away: the banner, and the money buttons are disabled.
    await openInvoice("LB-1003");
    await page.waitForText("Payments are still recorded in the Invoice Tracker");
    assert.ok(await page.evaluate("!!document.querySelector('[data-testid=not-moved]')"));
    const disabled = await page.evaluate("Object.fromEntries([...document.querySelectorAll('button')].filter((b) => ['Pay this invoice', 'Place hold', 'Record credit'].includes(b.innerText.trim())).map((b) => [b.innerText.trim(), b.disabled]))");
    assert.deepEqual(disabled, { "Pay this invoice": true, "Record credit": true, "Place hold": true });
    await P.shot(page, "ledger-not-moved-invoice-1366");

    // Someone else finds out when the server refuses: the form turns read-only with the same calm banner.
    await signInAs(BUYER);
    await page.goto(`${stack.appUrl}/purchasing/payments`);
    await page.waitForText("Record payment");
    await page.clickText("Record payment", { exact: true });
    await page.waitForText("Money we sent to the vendor.");
    await P.pickVendorIn(page, P.DRAWER, "Vendor", VENDOR);
    await fillD("Amount paid", "10.00");
    await inDrawer(`Record ${P.money(1000)}`);
    await page.waitFor("!!document.querySelector('.MuiDrawer-paper [data-testid=not-moved]')", { label: "banner in the form" });
    const state = await page.evaluate(`(() => {
      const d = document.querySelector('.MuiDrawer-paper');
      const record = [...d.querySelectorAll('button')].find((b) => b.innerText.trim().startsWith('Record'));
      return { readOnly: !!d.querySelector('fieldset[disabled]'), recordDisabled: record.disabled, error: !!d.querySelector('[role=alert].MuiAlert-standardError') };
    })()`);
    assert.deepEqual(state, { readOnly: true, recordDisabled: true, error: false });
    assert.ok((await P.textOf(page, P.DRAWER)).includes("Payments are still recorded in the Invoice Tracker"));
    await P.shot(page, "ledger-not-moved-form-1366");
    await inDrawer("Cancel");
    await P.waitDrawerClosed(page);
    await page.waitFor("!!document.querySelector('[data-testid=not-moved]')", { label: "banner on the page" });
    assert.equal((await admin.get(`/payments?vendorId=${vendorId}`)).total, before, "nothing was saved");
  } finally {
    await P.setAuthority(stack.db, "service");
    await signInAs(ADMIN);
  }
});

test("no sideways scrolling at 1366 and tablet width (1024); screenshots", async () => {
  const pages = [
    ["overview", "/purchasing", "When it is due"],
    ["invoices", "/purchasing/invoices", "LB-1003"],
    ["invoice-detail", `/purchasing/invoices/${inv["LB-1003"]}`, "Invoice LB-1003"],
    ["payments", "/purchasing/payments", "Payments and credits"],
    ["payment-detail", `/purchasing/payments/${txn.two}`, "Applied to"],
    ["reports", "/purchasing/reports", "Integrity checks"],
  ];
  for (const [w, h] of [
    [1366, 900],
    [1024, 768],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    for (const [name, path, text] of pages) {
      // eslint-disable-next-line no-await-in-loop
      await page.goto(`${stack.appUrl}${path}`);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForText(text);
      // eslint-disable-next-line no-await-in-loop
      await P.sleep(500);
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await page.horizontalOverflow()) <= 1, `${name} at ${w}`);
      // Purchasing uses the whole window, and the Overview's vendor table shows every column without scrolling.
      // eslint-disable-next-line no-await-in-loop
      const box = await page.evaluate("(() => { const r = document.querySelector('.purchasing-page').getBoundingClientRect(); const t = document.querySelector('table').parentElement; return { left: Math.round(r.left), gap: Math.round(document.documentElement.clientWidth - r.right), hidden: t.scrollWidth - t.clientWidth, below: t.scrollHeight - t.clientHeight }; })()");
      assert.deepEqual([box.left, box.gap].map(Math.abs).filter((x) => x > 1), [], `${name} at ${w}: ${JSON.stringify(box)}`);
      if (name === "overview") assert.ok(box.hidden <= 1 && box.below <= 1, `vendor table at ${w}: ${JSON.stringify(box)}`);
      // eslint-disable-next-line no-await-in-loop
      await P.shot(page, `ledger-${name}-${w}`);
    }
    // The payment form at this width.
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/purchasing/invoices/${inv["LB-1003"]}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("Pay this invoice");
    // eslint-disable-next-line no-await-in-loop
    await page.clickText("Pay this invoice", { exact: true });
    // eslint-disable-next-line no-await-in-loop
    await waitApplyFields(["LB-1001", "LB-1003", "LB-1005"]);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `payment form at ${w}`);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `ledger-payment-form-${w}`);
  }
  await page.resize(1366, 900);
});

test("no uncaught page errors during these flows", () => {
  assert.deepEqual(page.errors, []);
});
