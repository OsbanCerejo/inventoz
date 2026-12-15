"use strict";

// End-to-end: Returns release 1 (Dec 14, 2026; docs/returns/RETURNS-PLAN.md) in a real browser against the real
// backend (side effects off). A packer scans a return label, opens the box and adds what was in it: sealed bottles go
// straight back into stock, an opened one goes on the hold shelf. The same label scanned again is caught. A box with no
// label is saved to open later. The packer can't decide held items; a lead puts the opened bottle back under the
// Unsealed SKU, finds the return by its order number and undoes it with a reason. The stock and the Audit Log follow
// every step. Someone without Returns doesn't see it. Screenshots go to e2e/.build/screenshots/returns-*.png. Every
// name, SKU and number is invented.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const PACKER = { name: "E2E Returns Packer", email: "e2e-returns-packer@example.test", password: "e2e-Returns-packer-1" };
const LEAD = { name: "E2E Returns Lead", email: "e2e-returns-lead@example.test", password: "e2e-Returns-lead-1" };
const OTHER = { name: "E2E No Returns", email: "e2e-returns-none@example.test", password: "e2e-Returns-none-1" };
const ADMIN = { name: "E2E Returns Admin", email: "e2e-returns-admin@example.test", password: "e2e-Returns-admin-1" };

const SEALED = "E2E-RT-AMB-SE";
const UNSEALED = "E2E-RT-AMB-US";
const UPC = "012345678905";
const LABEL = "9400 1000 0000 0000 0000 01"; // a USPS-style return label as the scanner reads it
const ORDER = "E2E-ORDER-77";

let stack;
let page;
const js = (s) => JSON.stringify(s);

const stockOf = async (sku) =>
  Number((await stack.db.sequelize.query("SELECT quantity FROM Products WHERE sku = :sku", { replacements: { sku }, type: "SELECT" }))[0].quantity);
const logsOf = (sku) =>
  stack.db.sequelize.query("SELECT action, type, entityType FROM Logs WHERE entityId = :sku AND type = 'return' ORDER BY id", { replacements: { sku }, type: "SELECT" });

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
};

/** Opens an MUI select (it listens for a mouse press, not a click) by its label and picks an option. */
const muiSelect = async (label, option, scope = "body") => {
  const ok = await page.evaluate(`(() => {
    const l = [...document.querySelector(${js(scope)}).querySelectorAll('label')].find((x) => x.innerText.trim() === ${js(label)});
    const c = l && l.closest('.MuiFormControl-root') && l.closest('.MuiFormControl-root').querySelector('[role=combobox], [role=button]');
    if (!c) return false; c.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })); return true; })()`);
  if (!ok) throw new Error(`No select "${label}"`);
  await page.waitFor(`[...document.querySelectorAll('[role=option]')].some((o) => o.innerText.trim() === ${js(option)})`, { label: `option ${option}` });
  await page.evaluate(`[...document.querySelectorAll('[role=option]')].find((o) => o.innerText.trim() === ${js(option)}).click()`);
  await page.waitFor("!document.querySelector('[role=listbox]')", { label: "the option list closed" });
};

const byTestId = (id) => `[data-testid=${js(id)}]`;
const typeInto = async (testId, value) => {
  const ok = await page.evaluate(`(() => {
    const el = document.querySelector(${js(byTestId(testId))}); if (!el) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true })); el.focus(); return true; })()`);
  if (!ok) throw new Error(`No field ${testId}`);
};
const enterIn = async (testId) => {
  await page.evaluate(`document.querySelector(${js(byTestId(testId))}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
};
const clickTestId = async (testId) => {
  await page.waitFor(`(() => { const b = document.querySelector(${js(byTestId(testId))}); return !!b && !b.disabled; })()`, { label: `${testId} ready` });
  await page.evaluate(`document.querySelector(${js(byTestId(testId))}).click()`);
};
const message = () => P.textOf(page, byTestId("returns-message"));

/** Adds one line in the open box: scan (UPC or SKU), condition, how many. */
const addItem = async (scan, condition, quantity) => {
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-product-search"))})`, { label: "the item scan field" });
  await typeInto("returns-product-search", scan);
  await enterIn("returns-product-search");
  await page.waitFor("[...document.querySelectorAll('.MuiAlert-message')].some((a) => a.innerText.includes(' in stock now'))", { label: `product ${scan} picked` });
  await clickTestId(`returns-condition-${condition}`);
  await typeInto("returns-quantity", String(quantity));
  const before = await message();
  await clickTestId("returns-add-item");
  await page.waitFor(`(() => { const m = document.querySelector(${js(byTestId("returns-message"))}); return !!m && m.innerText !== ${js(before)}; })()`, {
    label: "the item added",
  });
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { ...PACKER, grants: ["returns.create", "menu.returns"] });
      await P.createUser(db, { ...LEAD, grants: ["returns.view", "returns.edit", "menu.returns"] });
      await P.createUser(db, { ...OTHER, grants: ["menu.brands", "brands.view"] });
      await P.createUser(db, { ...ADMIN, role: "admin" });
      const common = { brand: "Test House", itemName: "Amber Night", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", averagePrice: 21.5 };
      await db.Products.create({ ...common, sku: SEALED, condition: "Sealed", upc: UPC, quantity: 5 });
      await db.Products.create({ ...common, sku: UNSEALED, condition: "Unsealed", quantity: 0 });
    },
  });
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("a packer scans a label, opens the box: sealed bottles go back into stock, an opened one waits on the hold shelf", async () => {
  await signInAs(PACKER);
  await page.goto(`${stack.appUrl}/returns`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-scan-label"))})`, { label: "the label scan field" });

  await typeInto("returns-scan-label", LABEL);
  await enterIn("returns-scan-label");
  await page.waitForText("New return");
  assert.ok((await page.text()).includes("USPS"), "the carrier is recognised from the label");
  await muiSelect("Channel (required)", "TikTok");
  await page.fill("Order number (optional)", ORDER);
  await page.fill("Buyer (optional)", "Jordan Example");
  await clickTestId("returns-open-now");
  await page.waitFor(`/^RET-\\d{5}$/.test((document.querySelector(${js(byTestId("returns-number"))}) || {}).innerText || '')`, { label: "the return number" });

  await addItem(UPC, "sealed", 2);
  assert.match(await message(), /2 × E2E-RT-AMB-SE put back into stock/);
  assert.equal(await stockOf(SEALED), 7, "two sealed bottles are back in stock at once");

  await addItem(SEALED, "opened", 1);
  assert.match(await message(), /hold shelf \(write RET-\d{5} on it\)/);
  assert.equal(await stockOf(SEALED), 7, "the opened bottle does not go into stock");
  await P.shot(page, "returns-box");

  await clickTestId("returns-finish");
  await page.waitForText("Return finished. Scan the next label.");
  assert.deepEqual((await logsOf(SEALED)).map((l) => l.action), ["restock"]);
});

test("the same label scanned again is caught and shows the first return", async () => {
  await typeInto("returns-scan-label", "9400100000000000000001");
  await enterIn("returns-scan-label");
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-already-received"))})`, { label: "the already-received warning" });
  const warning = await P.textOf(page, byTestId("returns-already-received"));
  assert.match(warning, /This label was already received\./);
  assert.match(warning, /RET-\d{5}/);
  assert.match(warning, /E2E Returns Packer/);
  assert.match(warning, /Done/);
});

test("a box with no label is saved to open later and shows in Waiting to open", async () => {
  await page.goto(`${stack.appUrl}/returns`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-scan-label"))})`, { label: "the label scan field" });
  await page.clickText("No tracking number (dropped off, label missing or damaged)");
  await page.waitForText("New return");
  await muiSelect("Why there is no tracking number", "Dropped off in person");
  await muiSelect("Channel (required)", "Unknown");
  await clickTestId("returns-open-later");
  await page.waitForText('It waits in "Waiting to open".');
  await page.clickText("Waiting to open");
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-waiting"))})`, { label: "the waiting list" });
  assert.match(await P.textOf(page, byTestId("returns-waiting")), /Dropped off in person/);
  assert.match(await P.textOf(page, byTestId("returns-summary")), /Waiting to open: 1/);
});

test("the packer can see the hold shelf but cannot decide", async () => {
  await page.goto(`${stack.appUrl}/returns?tab=hold`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-hold-shelf"))})`, { label: "the hold shelf" });
  const shelf = await P.textOf(page, byTestId("returns-hold-shelf"));
  assert.match(shelf, /Amber Night/);
  assert.match(shelf, /Opened, unused/);
  assert.ok((await page.text()).includes("A lead decides what happens to these items."));
  // Buttons show their text in capitals, so compare the text itself (textContent), not what is drawn.
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Decide').length"), 0);
});

test("a lead puts the opened bottle back under the Unsealed SKU", async () => {
  await signInAs(LEAD);
  await page.goto(`${stack.appUrl}/returns`);
  // A lead without "Receive" has no scan station and starts on the hold shelf.
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-hold-shelf"))})`, { label: "the hold shelf" });
  assert.ok(!(await page.evaluate(`!!document.querySelector(${js(byTestId("returns-tab-receive"))})`)), "no Receive tab");
  await page.clickText("Decide", { exact: true });
  await page.waitForText("Back into stock under another SKU");
  await page.clickText("Back into stock under another SKU");
  await page.waitForText(`Unsealed · ${UNSEALED}`);
  await page.clickText(`Unsealed · ${UNSEALED}`);
  await page.fill("Note (optional)", "Box opened, bottle full");
  await P.shot(page, "returns-decide");
  await clickTestId("returns-decide-save");
  await page.waitForText("Decision saved.");
  await page.waitForText("The hold shelf is empty.");
  assert.equal(await stockOf(UNSEALED), 1, "the bottle is in stock under the Unsealed SKU");
  assert.equal(await stockOf(SEALED), 7, "the Sealed SKU is unchanged");
});

test("the lead finds the return by its order number and undoes the decision with a reason", async () => {
  await page.goto(`${stack.appUrl}/returns?tab=search`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-search"))})`, { label: "the search field" });
  await typeInto("returns-search", ORDER);
  await enterIn("returns-search");
  await page.waitFor(`(document.querySelector(${js(byTestId("returns-results"))}) || { innerText: '' }).innerText.includes(${js(ORDER)})`, { label: "the result" });
  const rows = await P.textOf(page, byTestId("returns-results"));
  assert.match(rows, /TikTok/);
  assert.match(rows, /3 back in stock/, "two sealed at the station and one decided by the lead");
  await page.evaluate(`document.querySelector(${js(byTestId("returns-results"))}).querySelector('tbody a').click()`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-history"))})`, { label: "the return's page" });
  const history = await P.textOf(page, byTestId("returns-history"));
  assert.ok(history.includes(`Received, tracking ${LABEL}`), history);
  assert.match(history, /Added 2 × E2E-RT-AMB-SE, Sealed \/ new: Back in stock \(stock of E2E-RT-AMB-SE: 5 → 7\)/);
  assert.match(history, /Decided 1 × E2E-RT-AMB-SE: Back in stock under E2E-RT-AMB-US \(Box opened, bottle full\)/);
  await P.shot(page, "returns-page");

  // The Undo of the decided line (the sealed line has its own).
  const undo = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll(${js(byTestId("returns-items"))} + " tbody tr")].find((r) => r.innerText.includes("Back in stock as ${UNSEALED}"));
    const b = row && [...row.querySelectorAll("button")].find((x) => x.textContent.trim() === "Undo");
    if (!b) return false; b.click(); return true; })()`);
  assert.ok(undo, "the decided line has an Undo button");
  await page.waitForText("will be taken back out of stock on E2E-RT-AMB-US");
  await page.fill("Why? (required)", "Wrong SKU chosen");
  await page.evaluate("[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.trim() === 'Undo').click()");
  await page.waitForText("Undone: the item is back on the hold shelf.");
  assert.equal(await stockOf(UNSEALED), 0);
  await page.waitFor(`(document.querySelector(${js(byTestId("returns-history"))}) || { innerText: '' }).innerText.includes('Wrong SKU chosen')`, { label: "the undo in the history" });
  assert.deepEqual((await logsOf(UNSEALED)).map((l) => l.action), ["restock", "restock_undone"]);
});

test("the Audit Log shows the return lines for the product", async () => {
  await signInAs(ADMIN);
  await page.goto(`${stack.appUrl}/audit-log`);
  await page.waitFor("!!document.querySelector('input')", { label: "the SKU field" });
  await page.evaluate(`(() => { const el = document.querySelector('input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${js(UNSEALED)});
    el.dispatchEvent(new Event('input', { bubbles: true })); el.form.requestSubmit(); })()`);
  await page.waitForText("RETURNED TO STOCK");
  await page.waitForText("RETURN UNDONE");
});

test("someone without Returns doesn't see it in the menu or on Home, and the page stays closed", async () => {
  await signInAs(OTHER);
  await page.goto(`${stack.appUrl}/`);
  await page.waitFor("!!document.querySelector('nav')", { label: "the menu" });
  const links = await page.evaluate("[...document.querySelectorAll('nav a')].map((a) => a.innerText.trim())");
  assert.ok(!links.includes("Returns"));
  assert.ok(!(await page.text()).includes("Receive returned packages"));
  await page.goto(`${stack.appUrl}/returns`);
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(!(await page.evaluate(`!!document.querySelector(${js(byTestId("returns-tab-search"))})`)));
  const apiCalls = page.responses.filter((r) => r.url.startsWith(`${stack.apiUrl}/returns`) && r.status === 200);
  assert.ok(apiCalls.length > 0, "the earlier people used the Returns API");
});

test("warehouse tablet width: no sideways scrolling on the scan station or the hold shelf", async () => {
  await signInAs(PACKER);
  await page.resize(1024, 768);
  await page.goto(`${stack.appUrl}/returns`);
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-scan-label"))})`, { label: "the label scan field" });
  assert.ok((await page.horizontalOverflow()) <= 1);
  await page.goto(`${stack.appUrl}/returns?tab=hold`);
  // The undone bottle is back on the shelf.
  await page.waitFor(`!!document.querySelector(${js(byTestId("returns-hold-shelf"))})`, { label: "the hold shelf" });
  assert.match(await P.textOf(page, byTestId("returns-hold-shelf")), /Amber Night/);
  assert.ok((await page.horizontalOverflow()) <= 1);
  await P.shot(page, "returns-tablet");
  await page.resize(1366, 900);
});

test("no server errors and no uncaught page errors", () => {
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/favicon|Download the React DevTools/i.test(e)), []);
});
