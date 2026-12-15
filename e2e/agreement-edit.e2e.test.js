"use strict";

// End-to-end: editing a vendor agreement in place (Dec 14). Real browser, real backend. A vendor on Net 30 from the
// invoice date with two invoices still owing (one partly paid): Edit on the agreement, change it to Net 45, give a
// reason, and the drawer shows which invoices get which new due dates before anything is saved. Saving moves them;
// the paid part keeps its date. Dec 15: Delete on a Net 60 recorded by mistake shows the same, then removes it. Vendor and
// amounts are invented.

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
let enterInvoice;
const ids = {};

const openLines = async (invoiceId) =>
  (await admin.get(`/invoices/${invoiceId}`)).obligations.filter((o) => o.openCents > 0).map((o) => [o.dueDate, o.openCents / 100]);
const buttonDisabled = (label) =>
  page.evaluate(`(() => { const b = [...document.querySelectorAll('.MuiDrawer-paper button')].find((x) => x.innerText.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null; })()`);

/** Opens the vendor's Terms and credit tab and waits for that row: the table's title shows before its rows load. */
const openTerms = async (rowText) => {
  await page.goto(`${stack.appUrl}/purchasing/vendors/${ids.vendor}/terms`);
  await page.waitFor(
    `[...document.querySelectorAll('table[aria-label="Agreement history"] tbody tr')].some((row) => row.innerText.includes(${JSON.stringify(rowText)}))`,
    { label: `agreement row "${rowText}"` }
  );
};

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

  enterInvoice = async (number, orderDate, totalCents) => {
    const id = await F.createInvoice(sequelize, { vendorId: ids.vendor, number, orderDate, totalCents });
    await ledger.captureTerms({ requestId: F.rid("cap"), invoiceId: id }, F.ADMIN);
    return id;
  };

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
  await openTerms("Payment terms");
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

test("Delete: a Net 60 recorded by mistake shows what changes, then leaves the list and its invoice goes back to Net 45", async () => {
  await admin.post(`/vendors/${ids.vendor}/agreements`, { kind: "terms", effectiveFrom: "2026-12-03", termsJson: { schemaVersion: 1, type: "net", netDays: 60, basis: "invoice_date" } });
  const c = await enterInvoice("50212", "2026-12-06", 70000);
  assert.deepEqual(await openLines(c), [["2027-02-04", 700]]);
  await openTerms("Net 60 from invoice date");
  await P.clickInRow(page, "Agreement history", "Net 60 from invoice date", "Delete");
  await page.waitForText("Nothing is deleted yet.");
  await page.waitForText("From Dec 3, 2026 on, the agreement before it applies instead: Net 45 from invoice date.");
  await page.waitForText("1 invoice gets new due dates");
  await page.waitForText("Now: $700.00 due Feb 4, 2027");
  await page.waitForText("After: $700.00 due Jan 20, 2027");
  assert.equal(await buttonDisabled("Delete agreement"), true, "no reason yet");
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${width}`);
  }
  await page.resize(1366, 900);
  await P.fillIn(page, P.DRAWER, "Why you're deleting it", "Net 60 was never agreed");
  await P.shot(page, "agreement-delete-preview");
  assert.equal((await admin.get(`/vendors/${ids.vendor}/agreements`)).length, 2, "nothing deleted by the preview");
  await P.clickIn(page, P.DRAWER, "Delete agreement");
  await P.waitDrawerClosed(page);
  await page.waitForText("Agreement deleted. 1 invoice got new due dates.");
  await page.waitFor(`!document.querySelector('table[aria-label="Agreement history"]').innerText.includes("Net 60")`, { label: "the deleted agreement leaves the list" });
  await P.shot(page, "agreement-after-delete");
  assert.deepEqual(await openLines(c), [["2027-01-20", 700]]);
  const list = await admin.get(`/vendors/${ids.vendor}/agreements`);
  assert.deepEqual(list.map((a) => [a.terms.netDays, a.effectiveTo, a.status]), [[45, null, "active"]]);
});
