"use strict";

// End-to-end: editing a vendor agreement in place (Dec 14). Real browser, real backend. A vendor on Net 30 from the
// invoice date with two invoices still owing (one partly paid): Edit on the agreement, change it to Net 45, give a
// reason, and the drawer shows which invoices get which new due dates before anything is saved. Saving moves them;
// the paid part keeps its date. Vendor and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-owner@example.test", password: "e2e-Owner-password-1" };

let stack;
let page;
let admin;
const ids = {};

const openLines = async (invoiceId) =>
  (await admin.get(`/invoices/${invoiceId}`)).obligations.filter((o) => o.openCents > 0).map((o) => [o.dueDate, o.openCents / 100]);
const buttonDisabled = (label) =>
  page.evaluate(`(() => { const b = [...document.querySelectorAll('.MuiDrawer-paper button')].find((x) => x.innerText.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null; })()`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Owner", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors"], "write", "permitted");
      await P.setAuthority(db, "service");
    },
  });
  const F = require(path.join(BACKEND, "test", "purchasing", "ledger", "support", "fixtures"));
  const sequelize = stack.db.sequelize;
  const ledger = F.makeLedger(sequelize, { today: "2026-12-14" });
  ids.vendor = await F.createVendor(sequelize, { name: "Harbor Fragrance Supply" });
  await F.addTermsAgreement(sequelize, ids.vendor, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  ids.a = await F.createInvoice(sequelize, { vendorId: ids.vendor, number: "50210", orderDate: "2026-12-05", totalCents: 120000 });
  ids.b = await F.createInvoice(sequelize, { vendorId: ids.vendor, number: "50211", orderDate: "2026-12-01", totalCents: 100000 });
  for (const id of [ids.a, ids.b]) {
    // eslint-disable-next-line no-await-in-loop
    await ledger.captureTerms({ requestId: F.rid("cap"), invoiceId: id }, F.ADMIN);
  }
  await ledger.recordPayment({ requestId: F.rid("pay"), vendorId: ids.vendor, amountCents: 40000, date: "2026-12-10", allocations: [{ invoiceId: ids.b, amountCents: 40000 }] }, F.ADMIN);

  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await page.goto(`${stack.appUrl}/login`);
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("Edit: Net 30 → Net 45 shows which invoices move before saving, then moves them", async () => {
  assert.deepEqual(await openLines(ids.a), [["2027-01-04", 1200]]);
  assert.deepEqual(await openLines(ids.b), [["2026-12-31", 600]]);
  await page.goto(`${stack.appUrl}/purchasing/vendors/${ids.vendor}/terms`);
  await page.waitForText("Agreement history");
  await P.clickInRow(page, "Agreement history", "Payment terms", "Edit");
  await page.waitForText("Edit agreement");
  await P.fillIn(page, P.DRAWER, "Days", "45");
  assert.equal(await buttonDisabled("Continue"), true, "no reason yet");
  await P.fillIn(page, P.DRAWER, "Why it changes", "The vendor always gave us Net 45");
  await P.clickIn(page, P.DRAWER, "Continue");
  await page.waitForText("2 invoices get new due dates");
  await page.waitForText("Terms: Net 30 from invoice date → Net 45 from invoice date");
  await page.waitForText("After: $1,200.00 due Jan 19, 2027");
  await page.waitForText("After: $600.00 due Jan 15, 2027");
  // Nothing is saved by the preview.
  assert.deepEqual(await openLines(ids.a), [["2027-01-04", 1200]]);
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${width}`);
  }
  await page.resize(1366, 900);
  await P.shot(page, "agreement-edit-preview");
  await P.clickIn(page, P.DRAWER, "Save changes");
  await P.waitDrawerClosed(page);
  await page.waitForText("Agreement saved. 2 invoices got new due dates.");
  await page.waitForText("Net 45 from invoice date");
  assert.deepEqual(await openLines(ids.a), [["2027-01-19", 1200]]);
  assert.deepEqual(await openLines(ids.b), [["2027-01-15", 600]]);
  const list = await admin.get(`/vendors/${ids.vendor}/agreements`);
  assert.equal(list.length, 1, "edited in place, no new agreement");
  assert.equal(list[0].terms.netDays, 45);
});
