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

test("the Overview's weekly chart: $44,000 overdue and the rest in its weeks, like the API; a column lists its vendors", async () => {
  const { payWeeks: w, outstandingCents } = await admin.get("/dashboard");
  assert.equal([w.overdue, ...w.weeks, w.later].reduce((s, p) => s + p.cents, 0) + w.noDateCents + w.heldCents, outstandingCents);
  assert.equal(w.overdue.cents, 4400000);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitFor("!!document.querySelector('[data-testid=pay-weeks]')", { label: "the weekly chart" });
  const drawn = await page.evaluate("[...document.querySelectorAll('[data-testid=pay-weeks] [data-week]')].map((x) => [x.dataset.week, Number(x.querySelector('[data-amount]').dataset.amount)])");
  assert.deepEqual(drawn, [["overdue", w.overdue.cents], ...w.weeks.map((x) => [x.from, x.cents]), ...(w.later.cents ? [["later", w.later.cents]] : [])]);
  assert.match(await P.textOf(page, "[data-week=overdue]"), /\$44,000\.00[^]*Overdue/);
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=pay-weeks-apart]')"), false, "nothing is on hold or undated");
  await page.evaluate("document.querySelector('[data-week=overdue]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))");
  await page.waitFor("[...document.querySelectorAll('[role=tooltip]')].some((t) => /Overdue: \\$44,000\\.00[^]*ABC Supply/.test(t.innerText))", { label: "the column's vendors" });
  await P.shot(page, "overview-weeks-tooltip");
});

test("the Overview's vendor table shows every column, with the over-limit words, on a tablet, a laptop and the owner's screen; a phone only fits the page", async () => {
  for (const [w, h] of [
    [390, 844],
    [1024, 768],
    [1366, 900],
    [1745, 1260],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/purchasing`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("Over limit, due now");
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(300);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `overview-over-limit-${w}`);
    // eslint-disable-next-line no-await-in-loop
    const hidden = await page.evaluate("(() => { const t = document.querySelector('table').parentElement; return [t.scrollWidth - t.clientWidth, t.scrollHeight - t.clientHeight]; })()");
    if (w >= 1024) assert.ok(hidden.every((x) => x <= 1), `at ${w}: ${hidden}`);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${w}`);
  }
  await page.resize(1366, 900);
});

/** The invoice list's rows as cells, once it shows exactly these invoices (in this order). */
const listed = async (numbers) => {
  await page.waitFor(`JSON.stringify([...document.querySelectorAll('table tbody tr')].map((r) => (r.querySelector('td a') || {}).textContent)) === ${JSON.stringify(JSON.stringify(numbers))}`, { label: `invoices ${numbers.join(", ") || "(none)"}` });
  return page.evaluate("[...document.querySelectorAll('table tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.trim().split(/\\s*\\n\\s*/)))");
};
const clickBox = (label) =>
  page.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.querySelector('p') && x.querySelector('p').innerText.trim() === ${JSON.stringify(label)}); if (!b) return false; b.click(); return true; })()`);
const tabs = () => page.evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => t.innerText.trim()).filter((t) => ['All', 'Open', 'Due now', 'Next 7 days', 'Later', 'On hold', 'Overdue'].includes(t))");

test("Invoices: $44,000 due now and $21,000 coming up are apart; the boxes add up and list their invoices", async () => {
  const days = (iso) => Math.round((Date.parse(iso) - Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()))) / 86400000);
  // This reads real dates; the seeded ones are Dec 9 (late) and January 2027 (still to come) while the test is new.
  const { summary } = await admin.get("/invoices");
  await page.goto(`${stack.appUrl}/purchasing/invoices`);
  let rows = await listed(["2", "123"]);
  if (days("2027-01-03") > 7) {
    assert.deepEqual(rows[0].slice(2, 6), [["$65,000.00"], ["$65,000.00"], ["$44,000.00", `Dec 9 (${-days("2026-12-09")} days late)`, "Over credit limit"], ["$21,000.00", `Jan 8 (in ${days("2027-01-08")} days)`]]);
    assert.deepEqual(rows[1].slice(2, 6), [["$29,000.00"], ["$29,000.00"], ["—"], ["$29,000.00", `Jan 3 (in ${days("2027-01-03")} days)`]]);
    assert.deepEqual([summary.openCents, summary.dueNowCents, summary.next7Cents, summary.laterCents], [9400000, 4400000, 0, 5000000]);
  }
  assert.equal(summary.dueNowCents + summary.next7Cents + summary.laterCents + summary.heldCents, summary.openCents);
  for (const [box, cents] of [["Open", summary.openCents], ["Due now", summary.dueNowCents], ["Next 7 days", summary.next7Cents], ["Later", summary.laterCents], ["On hold", summary.heldCents]]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await P.kpi(page, box), P.money(cents), box);
  }
  await P.shot(page, "invoices-due-columns");

  // Open, Later and On hold are opened from their box; their tab shows only while they are open.
  assert.deepEqual(await tabs(), ["All", "Due now", "Next 7 days", "Overdue"]);
  assert.equal(await clickBox("Due now"), true);
  await page.waitFor("location.search.includes('view=due_now')", { label: "the Due now view" });
  rows = await listed(["2"]);
  assert.equal(await P.kpi(page, "Open"), P.money(summary.openCents), "the boxes stay the same in a view");
  assert.equal(await page.evaluate("[...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => o.value === 'dueDate.asc')).value"), "dueDate.asc");
  assert.equal(await clickBox("Open"), true);
  // Due soonest first: invoice 2 (Dec 9) comes before 123 (Jan 3).
  await listed(["2", "123"]);
  assert.deepEqual(await tabs(), ["All", "Open", "Due now", "Next 7 days", "Overdue"]);
  assert.equal(await clickBox("On hold"), true);
  await page.waitForText("No invoices match. Clear the search or filters, or pick another view.");
  assert.deepEqual(await tabs(), ["All", "Due now", "Next 7 days", "On hold", "Overdue"]);
  for (const [w, h] of [
    [1024, 768],
    [390, 844],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/purchasing/invoices`);
    // eslint-disable-next-line no-await-in-loop
    await listed(["2", "123"]);
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(300);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `invoices-due-columns-${w}`);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${w}`);
  }
  await page.resize(1366, 900);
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
