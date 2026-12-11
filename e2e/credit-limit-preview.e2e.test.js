"use strict";

// End-to-end: the credit-limit preview in Purchasing Settings (docs/purchasing/build/CREDIT-BUCKET-PLAN.md, Part A).
// Real browser, real backend. The owner's example: ABC Supply, limit $50,000, Net 30 from the order date, invoice 123
// for $29,000 (Dec 4) and invoice 2 for $65,000 (Dec 9). Plus XYZ Trading with an advance not yet on an invoice. The
// screen is compared with the API's own answer, and nothing may change. Vendors and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-owner@example.test", password: "e2e-Owner-password-1" };
const PANEL = "[data-testid=credit-limit-preview]";
const NET30 = { schemaVersion: 1, type: "net", netDays: 30, basis: "order_date" };

let stack;
let page;
let admin;

const snapshot = async () => {
  const [rows] = await stack.db.sequelize.query(
    `SELECT (SELECT COUNT(*) FROM invoiceObligations) AS lineCount,
            (SELECT GROUP_CONCAT(CONCAT(id, ':', status, ':', COALESCE(dueDate, ''), ':', amount) ORDER BY id) FROM invoiceObligations) AS dueLines,
            (SELECT COUNT(*) FROM vendorApplications) AS applications,
            (SELECT COUNT(*) FROM purchasingEvents) AS events`
  );
  return JSON.stringify(rows[0]);
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Owner", email: ADMIN.email, password: ADMIN.password, role: "admin" });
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
  const abc = await F.createVendor(sequelize, { name: "ABC Supply" });
  await F.addTermsAgreement(sequelize, abc, NET30);
  await F.addFacility(sequelize, abc, { limitCents: 5000000 });
  await F.addCreditConfirmation(sequelize, abc, { amountCents: 1500000, on: "2026-12-09", source: "portal" });
  await invoice(abc, "123", "2026-12-04", 29000);
  await invoice(abc, "2", "2026-12-09", 65000);
  // Entered Nov 20: not counted (CB-8).
  const old = await invoice(abc, "OLD-1", "2026-11-15", 10000);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET createdAt = '2026-11-20 10:00:00' WHERE id = :id", { replacements: { id: old } });
  const xyz = await F.createVendor(sequelize, { name: "XYZ Trading" });
  await F.addTermsAgreement(sequelize, xyz, NET30);
  await F.addFacility(sequelize, xyz, { limitCents: 1000000 });
  await ledger.recordPayment({ requestId: F.rid("adv"), vendorId: xyz, amountCents: 100000, date: "2026-12-02" }, F.ADMIN);
  await invoice(xyz, "X1", "2026-12-03", 4000);

  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await page.goto(`${stack.appUrl}/login`);
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("the preview shows the owner's example: $44,000 of invoice 2 over the limit and due on Dec 9; nothing changes", async () => {
  const api = await admin.get("/settings/credit-limit-preview");
  const abc = api.vendors.find((v) => v.vendorName === "ABC Supply");
  assert.equal(abc.overCents, 4400000);
  const before = await snapshot();

  await page.goto(`${stack.appUrl}/purchasing/settings`);
  await page.waitFor(`!!document.querySelector(${JSON.stringify(PANEL)})`, { label: "credit limit panel" });
  assert.ok((await P.textOf(page, PANEL)).includes("oldest order date first"));
  await P.clickIn(page, PANEL, "Show preview");
  await page.waitFor("!!document.querySelector('[data-testid=credit-limit-summary]')", { label: "preview summary" });
  const summary = await P.textOf(page, "[data-testid=credit-limit-summary]");
  assert.ok(summary.includes("2 vendors have a credit limit; 2 would change."), summary);
  assert.ok(summary.includes(`${P.money(api.vendors.reduce((s, v) => s + v.overCents, 0))} would be over the limit`), summary);

  const rows = await P.rowsOf(page, "Vendors with a credit limit");
  const abcRow = rows.find((r) => r.startsWith("ABC Supply"));
  assert.ok(abcRow.includes("limit $50,000.00") && abcRow.includes("$94,000.00") && abcRow.includes("$44,000.00") && abcRow.includes("now $0.00"), abcRow);
  assert.ok(abcRow.includes("$15,000.00 available"), abcRow);
  assert.ok(abcRow.includes("Not counted: $10,000.00 entered before Dec 1"), abcRow);
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(300);
    // eslint-disable-next-line no-await-in-loop
    const inner = await page.evaluate("(() => { const box = document.querySelector('table[aria-label=\"Vendors with a credit limit\"]').parentElement; return box.scrollWidth - box.clientWidth; })()");
    // eslint-disable-next-line no-await-in-loop
    const widths = await page.evaluate("[...document.querySelectorAll('table[aria-label=\"Vendors with a credit limit\"] thead th')].map((th) => th.innerText.trim() + '=' + Math.round(th.getBoundingClientRect().width)).join(', ') + ' box=' + document.querySelector('table[aria-label=\"Vendors with a credit limit\"]').parentElement.clientWidth");
    // eslint-disable-next-line no-await-in-loop
    assert.ok(inner <= 1 && (await page.horizontalOverflow()) <= 1, `the vendor table fits at ${width} (${inner}): ${widths}`);
  }
  await page.resize(1366, 900);
  await page.evaluate("document.querySelector('[data-testid=credit-limit-preview]').scrollIntoView({ block: 'start' })");
  await P.sleep(200);
  await P.shot(page, "credit-preview-table");

  await P.clickInRow(page, "Vendors with a credit limit", "ABC Supply", "ABC Supply");
  await page.waitFor("!!document.querySelector('[data-testid=credit-preview-vendor]')", { label: "vendor details" });
  const drawer = await P.textOf(page, P.DRAWER);
  assert.ok(drawer.includes("ABC Supply: what would change"), drawer);
  assert.ok(drawer.includes("Dec 9: $44,000.00 (over the limit)"), drawer);
  assert.ok(drawer.includes("Jan 8: $21,000.00"), drawer);
  assert.ok(drawer.includes("Jan 3: $29,000.00"), drawer);
  assert.ok(drawer.includes("$44,000.00 doesn't fit, so it is due on the order date (Dec 9)."), drawer);
  assert.ok(drawer.includes("ABC Supply said $15,000.00 was available on Dec 9, 2026; Purchasing works out $0.00 today."), drawer);
  await P.sleep(400);
  assert.ok((await page.horizontalOverflow()) <= 1, "no sideways scroll with the panel open");
  await P.shot(page, "credit-preview-drawer");
  await P.clickIn(page, P.DRAWER, "Close");
  await P.waitDrawerClosed(page);

  await P.clickInRow(page, "Vendors with a credit limit", "XYZ Trading", "XYZ Trading");
  await page.waitFor("!!document.querySelector('[data-testid=credit-preview-vendor]')", { label: "XYZ details" });
  const xyz = await P.textOf(page, P.DRAWER);
  assert.ok(/\(advance of \$1,000\.00, Dec 2\) goes onto X1 \(\$1,000\.00\)/.test(xyz), xyz);
  await P.clickIn(page, P.DRAWER, "Close");
  await P.waitDrawerClosed(page);

  assert.equal(await snapshot(), before, "the preview changed nothing");
});

test("no uncaught page errors", () => {
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
