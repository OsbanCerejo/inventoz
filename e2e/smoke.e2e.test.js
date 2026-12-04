"use strict";

// End-to-end: the real backend and a production build of the frontend in headless Chrome.
// Proves the Invoice Tracker works as today and Purchasing stays hidden until the owner enables it.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const CLERK = { email: "e2e-clerk@example.test", password: "e2e-Clerk-password-1" };

before(async () => {
  stack = await start({
    seed: async (db) => {
      await db.User.create({ name: "E2E Admin", username: "e2e_admin", email: ADMIN.email, password: ADMIN.password, role: "admin", isActive: true });
      const clerk = await db.User.create({ name: "E2E Clerk", username: "e2e_clerk", email: CLERK.email, password: CLERK.password, role: "listing", isActive: true });
      // The clerk may use the Invoice Tracker, exactly as an employee with that permission does today.
      const [perms] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` IN ('invoiceTracker.view','invoiceTracker.edit','invoiceTracker.create','menu.invoiceTracker')");
      for (const p of perms) {
        // eslint-disable-next-line no-await-in-loop
        await db.sequelize.query("INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) VALUES (?, ?, 1, NOW(), NOW())", {
          replacements: [clerk.id, p.id],
        });
      }
      await db.Products.create({ sku: "E2E-ROSE-100", brand: "Test Brand", itemName: "Rose Oud", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", quantity: 4 });
      const vendor = await db.InvoiceTrackerVendor.create({ name: "Northwind Fragrance Supply", normalizedName: "northwind fragrance supply" });
      const inv = await db.InvoiceTrackerInvoice.create({ vendorId: vendor.id, vendorName: vendor.name, invoiceNumber: "E2E-INV-1001", orderDate: "2026-11-20" });
      await db.InvoiceTrackerInvoiceItem.create({ invoiceId: inv.id, sku: "E2E-ROSE-100", itemName: "Rose Oud", quantity: 3, unitPrice: 41.5 });
    },
  });
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("an employee signs in and the Invoice Tracker works as today", async () => {
  await login(page, stack.appUrl, CLERK);
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText("E2E-INV-1001");
  assert.ok((await page.text()).includes("Northwind Fragrance Supply"));
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
});

test("Purchasing is hidden for everyone until an area is enabled, even for admins", async () => {
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("isn't enabled for your account");
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, ADMIN);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("isn't enabled for your account");
});

test("when the owner enables an area for admins, the admin sees it and the clerk still doesn't", async () => {
  await stack.db.sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'read', audience = 'admins' WHERE area IN ('overview','vendors')");
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Purchasing");
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Vendors')", { label: "Vendors tab" });
  const tabs = await page.evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => t.innerText.trim())");
  assert.ok(tabs.includes("Overview") && tabs.includes("Vendors"));
  assert.ok(!tabs.includes("Payments"), "areas still off stay hidden");

  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, CLERK);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("isn't enabled for your account");
});

test("the UI-kit gallery does not exist in the production build", async () => {
  await page.goto(`${stack.appUrl}/purchasing-ui-kit`);
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(!(await page.text()).includes("Purchasing UI kit"));
});

test("warehouse tablet width: no sideways scrolling on the Invoice Tracker or Purchasing", async () => {
  await page.resize(1024, 768);
  await page.goto(`${stack.appUrl}/invoice-tracker`);
  await page.waitForText("E2E-INV-1001");
  assert.ok((await page.horizontalOverflow()) <= 1);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("Purchasing");
  assert.ok((await page.horizontalOverflow()) <= 1);
  await page.resize(1366, 900);
});

test("no uncaught page errors during these flows", () => {
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
