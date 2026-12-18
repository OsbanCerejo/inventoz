"use strict";

// End-to-end: Change SKU release 1 (Dec 18, 2026; docs/sku-change/SKU-CHANGE-PLAN.md) in a real browser against the
// real backend (side effects off). Only the owner sees it. The owner changes one SKU: the preview counts every record,
// the labels carry the new SKU, and nothing can be saved before the steps are ticked and a reason is given. Afterwards
// the old SKU is nowhere: not in the product list, not on the product's page, not in the history. Then a pasted list
// with two products that swap SKUs and a line that can't be done. Screenshots go to
// e2e/.build/screenshots/change-sku-*.png. Every name, SKU and number is invented.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const OWNER = { name: "E2E Sku Owner", email: "e2e-sku-owner@example.test", password: "e2e-Sku-owner-1" };
const ADMIN = { name: "E2E Sku Admin", email: "e2e-sku-admin@example.test", password: "e2e-Sku-admin-1" };

const OLD = "THO-FR-US-00012";
const NEW = "THO-FR-SE-00012";
const A = "THO-FR-SE-00101";
const B = "THO-FR-SE-00102";
const LINKED = "THO-FR-SE-00103";

// Stands in for the Listing Management app's own database, which Inventoz only reads.
const LM_DB = `${new URL(process.env.TEST_DATABASE_URL).pathname.slice(1).replace(/_test$/, "")}_lm_test`;

let stack;
let page;
const js = (s) => JSON.stringify(s);
const sql = (query, replacements = {}) => stack.db.sequelize.query(query, { replacements, type: "SELECT" });
const at = (id) => `[data-testid=${js(id)}]`;
const there = (id) => page.waitFor(`!!document.querySelector(${js(at(id))})`, { label: id, timeout: 30000 });
const textAt = (id) => P.textOf(page, at(id));

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
};
const type = async (id, value) => {
  const ok = await page.evaluate(`(() => {
    const el = document.querySelector(${js(at(id))}); if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  if (!ok) throw new Error(`No field ${id}`);
};
const enabled = (id) => page.evaluate(`(() => { const b = document.querySelector(${js(at(id))}); return !!b && !b.disabled; })()`);
const click = async (id) => {
  await page.waitFor(`(() => { const b = document.querySelector(${js(at(id))}); return !!b && !b.disabled; })()`, { label: `${id} ready` });
  await page.evaluate(`document.querySelector(${js(at(id))}).click()`);
};
const openPage = async () => {
  await page.goto(`${stack.appUrl}/change-sku`);
  await there("sku-from");
};

before(async () => {
  stack = await start({
    backendEnv: { LISTING_MGMT_DB: LM_DB },
    seed: async (db) => {
      await db.sequelize.query(`DROP DATABASE IF EXISTS \`${LM_DB}\``);
      await db.sequelize.query(`CREATE DATABASE \`${LM_DB}\``);
      await db.sequelize.query(`CREATE TABLE \`${LM_DB}\`.managed_products (sku VARCHAR(255) NOT NULL PRIMARY KEY)`);
      await db.sequelize.query(`INSERT INTO \`${LM_DB}\`.managed_products VALUES (:sku)`, { replacements: { sku: LINKED } });
      const owner = await P.createUser(db, { ...OWNER, role: "admin" });
      await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.id } });
      await P.createUser(db, { ...ADMIN, role: "admin" });
      await db.sequelize.query("INSERT INTO Brands (brand, abbreviation, nextNumber) VALUES ('Test House', 'THO', '13')");
      const common = { brand: "Test House", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", condition: "Sealed" };
      const product = (sku, itemName, quantity) => db.Products.create({ ...common, sku, itemName, quantity });
      await product(OLD, "Amber Night", 14);
      await product(A, "Cedar Day", 3);
      await product(B, "Cedar Evening", 5);
      await product(LINKED, "Rose Dawn", 2);
      await db.ProductDetails.create({ sku: OLD, description: "A warm scent" });
      await db.Listings.create({ sku: OLD, ebayBuy4LessToday: 4 });
      await db.Logs.create({ timestamp: new Date(), type: "Product", action: "create", entityType: "product", entityId: OLD, userId: String(owner.id), changes: [{ sku: OLD }], newState: { sku: OLD, quantity: 14 }, metaData: {} });
      const sale = (sku, orderId) =>
        db.sequelize.query(
          `INSERT INTO marketplaceSales (sku, orderId, quantity, marketplace, storeId, storeName, saleDate, approvedAt, createdAt, updatedAt)
           VALUES (:sku, :orderId, 1, 'ebay', 1, 'Buy4LessToday', CURDATE(), NOW(), NOW(), NOW())`,
          { replacements: { sku, orderId } }
        );
      await sale(OLD, "E2E-1");
      await sale(OLD, "E2E-2");
      await sale(A, "E2E-A");
      await sale(B, "E2E-B");
    },
  });
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) {
    await stack.db.sequelize.query(`DROP DATABASE IF EXISTS \`${LM_DB}\``);
    await stack.stop();
  }
});

test("another admin doesn't see Change SKU, and the page refuses them", async () => {
  await signInAs(ADMIN);
  await page.goto(`${stack.appUrl}/sku-merge`);
  await page.clickText("Utilities");
  await page.waitForText("SKU Merge");
  assert.equal(await page.evaluate("[...document.querySelectorAll('a')].some((a) => a.innerText.trim() === 'Change SKU')"), false);
  await page.goto(`${stack.appUrl}/change-sku`);
  await there("sku-refused");
  assert.match(await textAt("sku-refused"), /Only the owner can change SKUs\./);
});

test("the owner sees what a change does, prints labels, and can only save with the steps ticked and a reason", async () => {
  await signInAs(OWNER);
  await page.goto(`${stack.appUrl}/products`);
  await page.waitForText("Utilities");
  await page.waitFor(
    `(() => { const b = [...document.querySelectorAll('button, a')].find((x) => x.innerText.trim().startsWith('Utilities')); if (b && ![...document.querySelectorAll('a')].some((a) => a.innerText.trim() === 'Change SKU')) b.click();
      return [...document.querySelectorAll('a')].some((a) => a.innerText.trim() === 'Change SKU'); })()`,
    { label: "Change SKU in the menu" }
  );
  await page.clickText("Change SKU", { exact: true });
  await there("sku-from");
  assert.equal(await enabled("sku-check"), false);

  await type("sku-from", OLD.toLowerCase());
  await type("sku-to", A.toLowerCase());
  await click("sku-check");
  await there("sku-error");
  assert.match(await textAt("sku-error"), /THO-FR-SE-00101 is already a product: Test House Cedar Day/);

  await type("sku-to", NEW.toLowerCase());
  await click("sku-check");
  await there("sku-change");
  const preview = await textAt("sku-preview");
  assert.match(preview, /THO-FR-US-00012\s*THO-FR-SE-00012/, "the new SKU in capitals");
  assert.match(preview, /Test House Amber Night 3\.4 oz · 14 in stock/);
  const counts = await textAt("sku-counts");
  assert.match(counts, /5 records/);
  for (const part of ["Details and listings 2", "Marketplace sales 2", "History entries 1"]) assert.ok(counts.includes(part), `${part} in ${counts}`);
  assert.match(await textAt("sku-listings"), /eBay Buy4LessToday \(2 orders in 90 days\)/);
  // ShipStation can't be reached from a test: the page says so instead of "None waiting".
  await page.waitFor(`/Couldn't be counted/.test((document.querySelector(${js(at("sku-waiting"))}) || {}).innerText || '')`, { label: "the orders couldn't be counted", timeout: 40000 });

  await click("sku-labels");
  await there("sku-label");
  assert.match(await textAt("sku-label"), /Amber Night/);
  assert.equal(await page.evaluate(`document.querySelector(${js(at("sku-label-copies"))}).value`), "14");
  assert.equal(await page.evaluate("document.querySelectorAll('[role=dialog] canvas.barcode-canvas').length"), 15, "the one shown and the 14 to print");
  await P.shot(page, "change-sku-labels");
  await page.clickText("Close", { exact: true });
  await page.waitFor("!document.querySelector('[role=dialog]')", { label: "the labels closed" });

  assert.equal(await enabled("sku-save"), false);
  await page.evaluate(`document.querySelector(${js(at("sku-steps"))}).click()`);
  assert.equal(await enabled("sku-save"), false, "a reason is needed too");
  await type("sku-reason", "The boxes are sealed");
  await P.shot(page, "change-sku-preview");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM Products WHERE sku = :s", { s: OLD }))[0].n, 1, "nothing changed so far");

  await click("sku-save");
  await there("sku-done");
  await there("sku-left-none");
  assert.match(await textAt("sku-left-none"), /THO-FR-US-00012 is nowhere in Inventoz any more\./);
  assert.match(await textAt("sku-past"), /Amber Night[\s\S]*The boxes are sealed/);
  await P.shot(page, "change-sku-done");
  assert.deepEqual(await sql("SELECT sku, quantity FROM Products WHERE itemName = 'Amber Night'"), [{ sku: NEW, quantity: "14" }]);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM marketplaceSales WHERE sku = :s", { s: NEW }))[0].n, 2);
  assert.equal((await sql("SELECT nextNumber FROM Brands"))[0].nextNumber, "13", "12 was below the brand's next number already");
});

test("the rest of Inventoz shows the new SKU and has never heard of the old one", async () => {
  await page.goto(`${stack.appUrl}/products/${NEW}`);
  await page.waitForText("Amber Night");
  await page.waitForText("A warm scent");
  assert.equal((await page.text()).includes(OLD), false);
  await page.goto(`${stack.appUrl}/products/${OLD}`);
  await there("product-not-found");
  await page.goto(`${stack.appUrl}/products`);
  await page.waitForText(NEW);
  assert.equal((await page.text()).includes(OLD), false);
  // The Audit Log: the product's whole history under the new SKU, and nothing under the old one.
  const historyOf = async (sku) => {
    await page.goto(`${stack.appUrl}/audit-log`);
    await page.fill("SKU", sku);
    await page.clickText("Search", { exact: true });
    await page.waitForText(sku);
    return page.text();
  };
  assert.equal((await historyOf(NEW)).includes(OLD), false);
  const owner = await P.apiClient(stack.apiUrl, OWNER);
  const answer = async (sku) => (await owner.call("GET", `/logs/sku/${sku}`)).body.total;
  assert.deepEqual([await answer(NEW), await answer(OLD)], [1, 0]);
});

test("a pasted list: a swap is done in one go, and a line that can't be done says why", async () => {
  await openPage();
  await click("sku-mode-list");
  await there("sku-list");
  await type("sku-list", `Old SKU\tNew SKU\n${A}\t${B}\n${LINKED}\tTHO-FR-SE-00999\n${B}\t${A}\nTHO-FR-SE-00555\tTHO-FR-SE-00556`);
  await click("sku-check");
  await there("sku-lines");
  const lines = await textAt("sku-lines");
  assert.match(lines, /Together with THO-FR-SE-00102/);
  assert.match(lines, /Linked in Listing Management/);
  assert.match(lines, /No product has the SKU THO-FR-SE-00555/);
  await page.waitFor(`document.querySelectorAll(${js(at("sku-change"))}).length === 2`, { label: "both halves of the swap" });
  await page.evaluate(`document.querySelector(${js(at("sku-steps"))}).click()`);
  await type("sku-reason", "The two were mixed up");
  await P.shot(page, "change-sku-list");
  await click("sku-save");
  await there("sku-done");
  await page.waitFor("[...document.querySelectorAll('.MuiAlert-message')].filter((a) => a.innerText.includes('belongs to another product now')).length === 2", { label: "both belong to the other product", timeout: 30000 });
  assert.match(await textAt("sku-lines"), /Changed/);
  assert.deepEqual(await sql("SELECT sku, itemName, quantity FROM Products WHERE itemName LIKE 'Cedar%' ORDER BY sku"), [
    { sku: A, itemName: "Cedar Evening", quantity: "5" },
    { sku: B, itemName: "Cedar Day", quantity: "3" },
  ]);
  assert.deepEqual(await sql("SELECT sku, orderId FROM marketplaceSales WHERE orderId IN ('E2E-A', 'E2E-B') ORDER BY sku"), [
    { sku: A, orderId: "E2E-B" },
    { sku: B, orderId: "E2E-A" },
  ]);
  await click("sku-again");
  await page.waitFor(`(document.querySelector(${js(at("sku-list"))}) || {}).value === ''`, { label: "ready for the next one" });
});
