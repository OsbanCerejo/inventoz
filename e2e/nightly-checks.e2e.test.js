"use strict";

// End-to-end: Release 2 part 8, the nightly integrity check, in a real browser against the real backend.
// Before any night has run, Reports says so and the Overview says nothing. After the payment move, four nights are
// run (the nightly job's own code, with the night injected): two pass, then the Invoice Tracker's payment fields of
// one invoice are changed behind the ledger's back (a simulated bug) and two fail. The Overview's line and the
// Reports table show the failure, since when, and its detail. Every check compares the screen with the API's answer.
// Vendors, invoices and amounts are invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const BACKEND = path.join(__dirname, "..", "backend");
const { todayNY, addDays } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "dates"));

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const VENDOR = "Harbor Light Perfumery";
const BROKEN = "HL-5001";

let stack;
let page;
let admin;
const ids = {};
const TODAY = todayNY();
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shown = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;
const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
const setStatus = (status) =>
  // A bug that bypassed the ledger's projection (the database guard lets a write through only with a new sequence number).
  stack.db.sequelize.query("UPDATE invoiceTrackerInvoices SET paymentStatus = :status, paymentProjectionSeq = paymentProjectionSeq + 1 WHERE id = :id", {
    replacements: { id: ids.broken, status },
  });
let runs;

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await db.Products.create({ sku: "E2E-AMBER-50", brand: "Test Brand", itemName: "Amber Dusk", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 0 });
      await P.setFlags(db, ["overview", "invoices", "payments", "vendors", "reports"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  const { createControlRuns } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  runs = (day) => createControlRuns({ sequelize: stack.db.sequelize, today: () => day, log: { log: () => {}, error: () => {} } });
  page = await launch({ width: 1366, height: 900 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("before any night has run: Reports says so, the Overview shows no nightly line", async () => {
  await page.goto(`${stack.appUrl}/purchasing/reports`);
  await page.waitForText("Nightly checks");
  await page.waitFor("!!document.querySelector('[data-testid=nightly-empty]')", { label: "the empty nightly panel" });
  assert.match(await P.textOf(page, "[data-testid=nightly-empty]"), /No nightly result yet/);
  // The Overview speaks of the checks only when something is wrong.
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("When it is due");
  await P.sleep(500);
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=nightly-summary], [data-testid=controls-failing]')"), false);
});

test("four nights after the move, the last two failing: the Overview says what fails and since when", async () => {
  const create = async (invoiceNumber, quantity, paymentDueBy) =>
    (
      await it("POST", "", {
        vendorName: VENDOR,
        invoiceNumber,
        orderDate: "2026-11-05",
        items: [{ sku: "E2E-AMBER-50", quantity, unitPrice: 10 }],
        miscellaneousAmount: 0,
        shippingAmount: 0,
        paymentStatus: "credit",
        paymentDueBy,
      })
    ).id;
  ids.broken = await create(BROKEN, 20, "2026-12-20");
  ids.other = await create("HL-5002", 30, "2026-12-28");
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const move = await createPaymentMove({ sequelize: stack.db.sequelize }).apply({ approvalRef: "E2E-R2-8", reason: "browser test of the nightly check" });
  assert.equal(move.applied, true, JSON.stringify(move));

  // Nights before today: the invoices have no payments, so the checks hold as of any night after their order date.
  assert.equal((await runs(addDays(TODAY, -3)).runNightly()).result, "passed");
  assert.equal((await runs(addDays(TODAY, -2)).runNightly()).result, "passed");
  await setStatus("unpaid");
  assert.equal((await runs(addDays(TODAY, -1)).runNightly()).result, "failed");
  assert.equal((await runs(TODAY).runNightly()).result, "failed");

  const api = await admin.get("/reports/controls/nightly");
  assert.equal(api.latest.runDate, TODAY);
  assert.equal(api.failingSince, addDays(TODAY, -1));

  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitFor("!!document.querySelector('[data-testid=nightly-summary]')", { label: "the nightly line" });
  const line = await P.textOf(page, "[data-testid=nightly-summary]");
  assert.equal(
    line.trim(),
    `Nightly check ${shown(TODAY)}: 1 check failing since ${shown(addDays(TODAY, -1))}: Invoice Tracker payment fields equal the ledger. See Reports.`
  );
  await page.waitForText("1 integrity check(s) failing. See Reports.");
  await P.shot(page, "r2-8-overview-nightly-failing");
});

test("Reports lists every night, newest first, with the failing check and its detail", async () => {
  await page.goto(`${stack.appUrl}/purchasing/reports`);
  await page.waitFor("!!document.querySelector('[data-testid=nightly-panel-summary]')", { label: "the nightly summary" });
  assert.match(await P.textOf(page, "[data-testid=nightly-panel-summary]"), new RegExp(`1 check failing since ${shown(addDays(TODAY, -1))}`));
  const rows = await P.rowsOf(page, "Nightly checks");
  assert.equal(rows.length, 4, JSON.stringify(rows));
  assert.deepEqual(
    rows.map((r) => r.split(" | ").slice(0, 2)),
    [
      [shown(TODAY), "Failed"],
      [shown(addDays(TODAY, -1)), "Failed"],
      [shown(addDays(TODAY, -2)), "Passed"],
      [shown(addDays(TODAY, -3)), "Passed"],
    ]
  );
  assert.ok(rows[0].includes("Invoice Tracker payment fields equal the ledger") && rows[0].includes(`${BROKEN} (paymentStatus)`), rows[0]);
  assert.ok(rows[3].split(" | ")[2] === "—", rows[3]);
  // An instant scroll (the page scrolls smoothly otherwise, and the picture would catch it moving).
  await page.evaluate("window.scrollTo({ top: document.querySelector('[data-testid=nightly-panel-summary]').getBoundingClientRect().top + window.scrollY - 120, behavior: 'instant' })");
  await P.sleep(200);
  await P.shot(page, "r2-8-reports-nightly");
});

test("once fixed, the live check passes at once; the nightly line stays red until the next night passes", async () => {
  await setStatus("credit");
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitFor("!!document.querySelector('[data-testid=nightly-summary]')", { label: "the nightly line" });
  assert.match(await P.textOf(page, "[data-testid=nightly-summary]"), /1 check failing/);
  await P.sleep(500);
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=controls-failing]')"), false);
  // The next night passes: the Overview says nothing again.
  assert.equal((await runs(addDays(TODAY, 1)).runNightly()).result, "passed");
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("When it is due");
  await P.sleep(500);
  assert.equal(await page.evaluate("!!document.querySelector('[data-testid=nightly-summary], [data-testid=controls-failing]')"), false);
});

test("no server errors and no uncaught page errors during these flows", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
