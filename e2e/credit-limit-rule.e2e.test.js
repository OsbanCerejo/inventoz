"use strict";

// End-to-end: "Credit limit decides what is due" switched on and used (docs/purchasing/build/CREDIT-BUCKET-PLAN.md,
// Part B). Real browser, real backend. The owner's example: ABC Supply, limit $50,000, Net 30 from the order date,
// invoice 123 for $29,000 (Dec 4) and invoice 2 for $65,000 (Dec 9). Switched on in Settings with a reason; the
// Overview and the invoice show what is over the limit; a payment put on invoice 2 goes oldest first and the form
// says where; "this invoice only" keeps it there with the vendor's reason. Vendors and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-owner@example.test", password: "e2e-Owner-password-1" };
const SWITCH = "[data-testid=credit-limit-switch]";
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "order_date" };

let stack;
let page;
let admin;
const ids = {};

const fillD = (label, value) => P.fillIn(page, P.DRAWER, label, value);
const openLines = async (invoiceId) =>
  (await admin.get(`/invoices/${invoiceId}`)).obligations.filter((o) => o.openCents > 0).map((o) => [o.dueDate, o.openCents / 100, o.dueDateSource]);
const appsOf = async (transactionId) =>
  (
    await stack.db.sequelize.query(
      `SELECT i.invoiceNumber, SUM(a.amount) AS amt, MAX(a.pinReason) AS pinReason FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
        WHERE a.transactionId = :transactionId AND a.status = 'active' GROUP BY i.invoiceNumber ORDER BY i.invoiceNumber`,
      { replacements: { transactionId }, type: "SELECT" }
    )
  ).map((r) => [r.invoiceNumber, Math.round(Number(r.amt)), r.pinReason]);
const lastPayment = async () => (await admin.get(`/payments?vendorId=${ids.abc}&type=payment`)).items.reduce((a, b) => (b.id > a.id ? b : a));
const tick = async (label) => {
  const ok = await page.evaluate(`(() => {
    const l = [...document.querySelectorAll('.MuiDrawer-paper label')].find((x) => x.innerText.trim() === ${JSON.stringify(label)});
    const box = l && l.querySelector('input[type=checkbox]'); if (!box) return false; box.click(); return true; })()`);
  if (!ok) throw new Error(`no tick box "${label}"`);
};
const buttonDisabled = (label) =>
  page.evaluate(`(() => { const b = [...document.querySelectorAll('.MuiDrawer-paper button')].find((x) => x.innerText.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null; })()`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Owner", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.setFlags(db, ["overview", "invoices", "payments", "reports", "vendors"], "write", "permitted");
      await P.setAuthority(db, "service");
    },
  });
  const F = require(path.join(BACKEND, "test", "purchasing", "ledger", "support", "fixtures"));
  const sequelize = stack.db.sequelize;
  const ledger = F.makeLedger(sequelize, { today: "2026-12-09" });
  const invoice = async (vendorId, number, orderDate, dollars) => {
    const id = await F.createInvoice(sequelize, { vendorId, number, orderDate, totalCents: dollars * 100 });
    await ledger.captureTerms({ requestId: F.rid("cap"), invoiceId: id }, F.ADMIN);
    return id;
  };
  ids.abc = await F.createVendor(sequelize, { name: "ABC Supply" });
  await F.addTermsAgreement(sequelize, ids.abc, NET30);
  await F.addFacility(sequelize, ids.abc, { limitCents: 5000000 });
  ids.i123 = await invoice(ids.abc, "123", "2026-12-04", 29000);
  ids.i2 = await invoice(ids.abc, "2", "2026-12-09", 65000);

  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await page.goto(`${stack.appUrl}/login`);
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("Settings: switching on needs a reason, then invoice 2's $44,000 over the limit is due on its order date", async () => {
  await page.goto(`${stack.appUrl}/purchasing/settings`);
  await page.waitFor(`!!document.querySelector(${JSON.stringify(SWITCH)})`, { label: "credit limit switch" });
  assert.ok((await P.textOf(page, SWITCH)).includes("Switched off"));
  await P.clickIn(page, SWITCH, "Switch on");
  await page.waitForText("Switch on: credit limit decides what is due");
  assert.equal(await buttonDisabled("Switch on"), true, "no reason yet");
  await fillD("Reason", "Start using ABC's credit limit");
  await P.clickIn(page, P.DRAWER, "Switch on");
  await P.waitDrawerClosed(page);
  await page.waitForText("Switched on. 1 invoice has new dates ($44,000.00 over the limit, due on order dates).");
  assert.ok((await P.textOf(page, SWITCH)).includes("Last changed"), "the reason is shown");
  await P.shot(page, "credit-rule-switched-on");
  assert.deepEqual(await openLines(ids.i2), [
    ["2026-12-09", 44000, "credit_limit"],
    ["2027-01-08", 21000, "terms"],
  ]);
  assert.deepEqual(await openLines(ids.i123), [["2027-01-03", 29000, "terms"]]);
});

test("the Overview and the invoice show what is over the limit", async () => {
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Over limit, due now: $44,000.00");
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.i2}`);
  await page.waitForText("Over the credit limit, due on the order date");
});

test("a payment put on invoice 2 goes oldest first, and the form says where", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.i2}`);
  await page.waitForText("Pay this invoice"); // the page loads its data after opening
  await page.clickText("Pay this invoice", { exact: true });
  await page.waitForText("This vendor has a credit limit of $50,000.00");
  await fillD("Amount paid", "44000.00");
  await page.waitForText("Invoice 123: $29,000.00 (paid in full)");
  await page.waitForText("Invoice 2: $15,000.00");
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(300);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${width}`);
  }
  await page.resize(1366, 900);
  await P.shot(page, "credit-rule-where-money-goes");
  await P.clickIn(page, P.DRAWER, `Record ${P.money(4400000)}`);
  await P.waitDrawerClosed(page);
  const pay = await lastPayment();
  assert.deepEqual(await appsOf(pay.id), [
    ["123", 29000, null],
    ["2", 15000, null],
  ]);
  assert.deepEqual(await openLines(ids.i123), []);
  assert.deepEqual(await openLines(ids.i2), [["2027-01-08", 50000, "terms"]]);
});

test("exactly at the limit: the Overview and the vendor's tabs say At limit, not near", async () => {
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("100% of $50,000.00");
  await page.waitForText("At limit");
  assert.equal(await page.evaluate("document.body.innerText.includes('Near limit')"), false);
  await P.shot(page, "credit-at-limit");
  await page.goto(`${stack.appUrl}/purchasing/vendors/${ids.abc}/financial`);
  await page.waitForText("At the credit limit: no credit is left.");
  await page.goto(`${stack.appUrl}/purchasing/vendors/${ids.abc}/terms`);
  await page.waitForText("100% of the limit");
});

test("this invoice only (vendor asked): a reason is required and the money stays on invoice 2", async () => {
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.i2}`);
  await page.waitForText("Pay this invoice"); // the page loads its data after opening
  await page.clickText("Pay this invoice", { exact: true });
  await page.waitForText("This vendor has a credit limit of $50,000.00");
  await tick("Pay this invoice only (vendor asked)");
  await page.waitForText("Why the vendor wants this paid first.");
  await fillD("Amount paid", "1000.00");
  await fillD("Apply to 2", "1000.00");
  assert.equal(await buttonDisabled(`Record ${P.money(100000)}`), true, "no reason yet");
  await fillD("Reason", "ABC needs invoice 2 paid for their supplier");
  await P.clickIn(page, P.DRAWER, `Record ${P.money(100000)}`);
  await P.waitDrawerClosed(page);
  const pay = await lastPayment();
  assert.deepEqual(await appsOf(pay.id), [["2", 1000, "ABC needs invoice 2 paid for their supplier"]]);
  assert.deepEqual(await openLines(ids.i2), [["2027-01-08", 49000, "terms"]]);
});

test("no uncaught page errors", () => {
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
