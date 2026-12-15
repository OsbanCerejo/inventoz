"use strict";

// End-to-end: the main menu's sections (Dec 10, 2026). Orders holds Marketplace Orders and HBA Orders, Fulfilment holds
// Whatnot and TikTok Fulfillment (and Returns, Dec 14), and Utilities (Customer Service, Brands, Label Generator, SKU Merge, Audit Log) sits
// between Analytics and Tools. A link shows only for people with its own menu key, whichever section it is in; admins
// see every link, and a section with no link for the person is not shown at all.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

const ADMIN = { email: "e2e-menu-admin@example.test", password: "e2e-Menu-admin-1" };
const STAFF = { email: "e2e-menu-staff@example.test", password: "e2e-Menu-staff-1" };

let stack;
let page;

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
  await page.waitFor("!!document.querySelector('nav ul.navbar-nav > li')", { label: "the menu" });
};

/** The menu bar left to right: plain links and section buttons. */
const menuBar = () =>
  page.evaluate("[...document.querySelectorAll('nav ul.navbar-nav > li')].map((li) => li.querySelector('a, button').innerText.trim())");

const sectionButton = (label) =>
  `[...document.querySelectorAll('nav [data-nav-dropdown] > button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`;

/** Opens a section and returns the links inside it, top to bottom. */
const openSection = async (label) => {
  await page.evaluate(`${sectionButton(label)}.click()`);
  await page.waitFor(`${sectionButton(label)}.getAttribute('aria-expanded') === 'true'`, { label: `${label} open` });
  return page.evaluate("[...document.querySelectorAll('nav .dropdown-menu.show a')].map((a) => a.innerText.trim())");
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Menu Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      // Staff with one link in each of four sections, and nothing from Products or Analytics.
      await P.createUser(db, {
        name: "E2E Menu Staff",
        email: STAFF.email,
        password: STAFF.password,
        grants: ["menu.hbaOrders", "menu.tiktokFulfillment", "menu.brands", "brands.view", "menu.pricelist"],
      });
    },
  });
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("an admin sees every section in order, each with its links", async () => {
  await signInAs(ADMIN);
  assert.deepEqual(await menuBar(), ["Products", "Orders", "Fulfilment", "Analytics", "Utilities", "Tools"]);

  assert.deepEqual(await openSection("Orders"), ["Marketplace Orders", "HBA Orders"]);
  assert.deepEqual(await openSection("Fulfilment"), ["Whatnot Fulfillment", "TikTok Fulfillment", "Returns"]);
  assert.deepEqual(await openSection("Utilities"), ["Customer Service", "Brands", "Label Generator", "SKU Merge", "Audit Log"]);
  await page.screenshot(path.join(__dirname, ".build", "main-menu-utilities.png"));
  assert.deepEqual(await openSection("Tools"), [
    "Invoice Tracker",
    "Sales Tracker",
    "Price Scanner",
    "Packing",
    "PriceList",
    "Inventory Checklist",
    "Daily Checklist",
    "Barcode Scan",
  ]);
  const analytics = await openSection("Analytics");
  assert.ok(analytics.includes("TikTok Fulfillment Analytics") && !analytics.includes("TikTok Fulfillment"), JSON.stringify(analytics));

  // A link closes the section, and the section stays underlined while one of its pages is open.
  await openSection("Utilities");
  await page.evaluate("[...document.querySelectorAll('nav .dropdown-menu.show a')].find((a) => a.innerText.trim() === 'Brands').click()");
  await page.waitFor("location.pathname === '/brands'", { label: "Brands page" });
  await page.waitFor("!document.querySelector('nav .dropdown-menu.show')", { label: "section closed" });
  await page.waitFor(`getComputedStyle(${sectionButton("Utilities")}).borderBottomColor === "rgb(15, 23, 42)"`, { label: "Utilities underlined" });
  assert.equal(await page.evaluate(`getComputedStyle(${sectionButton("Tools")}).borderBottomColor`), "rgba(0, 0, 0, 0)");
});

test("staff see only the links they have, in the new sections; empty sections are left out", async () => {
  await signInAs(STAFF);
  assert.deepEqual(await menuBar(), ["Orders", "Fulfilment", "Utilities", "Tools"]);
  assert.deepEqual(await openSection("Orders"), ["HBA Orders"]);
  assert.deepEqual(await openSection("Fulfilment"), ["TikTok Fulfillment"]);
  assert.deepEqual(await openSection("Utilities"), ["Brands"], "no Audit Log: admins only");
  assert.deepEqual(await openSection("Tools"), ["PriceList"]);

  // Escape closes an open section.
  await page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await page.waitFor("!document.querySelector('nav .dropdown-menu.show')", { label: "closed by Escape" });

  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
});
