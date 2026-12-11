"use strict";

// End-to-end: "Use the vendor's terms" (Dec 11). Real browser, real backend. Like the owner's invoice 72900: a vendor
// on "Net 15 from received date", an invoice ordered and received Dec 11 with Dec 28 typed on it and chosen over the
// terms. The invoice page offers "Use the vendor's terms", shows the date the terms give (Dec 26) before anything
// changes, needs a reason, and the schedule then comes from the vendor's terms. Vendor and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const ADMIN = { email: "e2e-owner@example.test", password: "e2e-Owner-password-1" };
const LABEL = "Use the vendor's terms";

let stack;
let page;
let admin;
const ids = {};

const openLines = async (invoiceId) =>
  (await admin.get(`/invoices/${invoiceId}`)).obligations.filter((o) => o.openCents > 0).map((o) => [o.dueDate, o.openCents / 100, o.dueDateSource]);
const buttonDisabled = (label) =>
  page.evaluate(`(() => { const b = [...document.querySelectorAll('.MuiDrawer-paper button')].find((x) => x.innerText.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null; })()`);
const pageHasButton = (label) =>
  page.evaluate(`[...document.querySelectorAll('main button, button')].some((x) => x.innerText.trim() === ${JSON.stringify(label)})`);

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
  const ledger = F.makeLedger(sequelize, { today: "2026-12-11" });
  ids.vendor = await F.createVendor(sequelize, { name: "Sunrise Scents Supply" });
  await F.addTermsAgreement(sequelize, ids.vendor, { schemaVersion: 1, type: "net", netDays: 15, basis: "received_date" });
  ids.inv = await F.createInvoice(sequelize, {
    vendorId: ids.vendor,
    number: "72900",
    orderDate: "2026-12-11",
    receivedDate: "2026-12-11",
    paymentDueBy: "2026-12-28",
    paymentStatus: "credit",
    totalCents: 1687200,
  });
  await ledger.captureTerms({ requestId: F.rid("cap"), invoiceId: ids.inv, dueDateChoice: "typed" }, F.ADMIN);

  admin = await P.apiClient(stack.apiUrl, ADMIN);
  page = await launch({ width: 1366, height: 900 });
  await page.goto(`${stack.appUrl}/login`);
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("an invoice on its typed due date: the panel shows the date the terms give, needs a reason, then the terms decide", async () => {
  assert.deepEqual(await openLines(ids.inv), [["2026-12-28", 16872, "legacy"]]);
  await page.goto(`${stack.appUrl}/purchasing/invoices/${ids.inv}`);
  await page.waitForText("(from the due date on the invoice)");
  await P.clickIn(page, "body", LABEL);
  await page.waitForText("The vendor's terms: Net 15 from received date");
  await page.waitForText("All of it, $16,872.00: due Dec 26, 2026");
  assert.equal(await buttonDisabled(LABEL), true, "no reason yet");
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${width}`);
  }
  await page.resize(1366, 900);
  await P.fillIn(page, P.DRAWER, "Reason", "Dec 28 was a typing mistake");
  await P.shot(page, "use-vendor-terms");
  await P.clickIn(page, P.DRAWER, LABEL);
  await P.waitDrawerClosed(page);
  await page.waitForText("(from the vendor's terms)");
  assert.deepEqual(await openLines(ids.inv), [["2026-12-26", 16872, "terms"]]);
  assert.equal(await pageHasButton(LABEL), false, "nothing to switch any more");
});
