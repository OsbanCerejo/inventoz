"use strict";

// End-to-end, permissions redesign checkpoint 3, against the real server (index.js) and the built app:
// - the owner switches a person over on the Access review page; that person's menu and pages change on their next
//   load (Packing goes, Products comes), today's ticks stop counting; switching back restores both;
// - the Users page shows each person's roles, gives a role with a preview first, and the ticks of someone switched
//   over are read-only;
// - the Roles tab previews who gains and loses before a role change is saved, and shows the role's history;
// - the Security history page lists the switch and the chain check passes.

const fs = require("fs");
const path = require("path");
const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
const OWNER = { email: "e2e-sw-owner@example.test", password: "e2e-Sw-owner-1" };
const STAFF = { email: "e2e-sw-staff@example.test", password: "e2e-Sw-staff-1" };
let staffId;
let ownerToken;
let shelfRoleId;

before(async () => {
  stack = await start({
    host: "localhost",
    seed: async (db) => {
      const owner = await db.User.create({ name: "E2E Sw Owner", username: "e2e_sw_owner", email: OWNER.email, password: OWNER.password, role: "admin", isActive: true });
      await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.id } });
      const staff = await db.User.create({ name: "E2E Sw Packer", username: "e2e_sw_staff", email: STAFF.email, password: STAFF.password, role: "packing", isActive: true });
      staffId = staff.id;
      const [perms] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` IN ('packing.view','barcodeScan.view','menu.packing')");
      for (const p of perms) {
        // eslint-disable-next-line no-await-in-loop
        await db.sequelize.query("INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) VALUES (?, ?, 1, NOW(), NOW())", {
          replacements: [staff.id, p.id],
        });
      }
    },
  });
  page = await launch({ width: 1366, height: 900 });
});

const DEBUG_DIR = process.env.E2E_DEBUG_DIR;
afterEach(async (t) => {
  if (!DEBUG_DIR || !page) return;
  const name = String(t.name).replace(/[^a-z0-9]+/gi, "-").slice(0, 40);
  await page.screenshot(path.join(DEBUG_DIR, `${name}.png`)).catch(() => {});
  fs.writeFileSync(path.join(DEBUG_DIR, `${name}.txt`), String(await page.text().catch(() => "")));
});
after(async () => {
  if (DEBUG_DIR && stack) fs.writeFileSync(path.join(DEBUG_DIR, "backend.log"), stack.logs.join(""));
  if (page) await page.close();
  if (stack) await stack.stop();
});

const api = async (method, p, { token, body } = {}) => {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${stack.apiUrl}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    json = text;
  }
  return { status: res.status, body: json };
};
const tokenOf = async ({ email, password }) => {
  const res = await api("POST", "/auth/login", { body: { email, password } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.token;
};
const signIn = async ({ email, password }) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await page.goto(`${stack.appUrl}/login`);
  await page.waitForText("Sign in");
  await page.fill("Email Address", email);
  await page.fill("Password", password);
  await page.clickText("Sign In", { exact: true });
  await page.waitFor("!location.pathname.startsWith('/login') && !!document.querySelector('nav')", { label: "the app with its menu" });
};
/** The menu bar left to right, and the links inside one section (as in main-menu.e2e.test.js). */
const menuBar = async () => {
  await page.waitFor("!!document.querySelector('nav ul.navbar-nav > li')", { label: "the menu" });
  return page.evaluate("[...document.querySelectorAll('nav ul.navbar-nav > li')].map((li) => li.querySelector('a, button').innerText.trim())");
};
const sectionButton = (label) =>
  `[...document.querySelectorAll('nav [data-nav-dropdown] > button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)})`;
const openSection = async (label) => {
  await page.evaluate(`${sectionButton(label)}.click()`);
  await page.waitFor(`${sectionButton(label)}.getAttribute('aria-expanded') === 'true'`, { label: `${label} open` });
  return page.evaluate("[...document.querySelectorAll('nav .dropdown-menu.show a')].map((a) => a.innerText.trim())");
};
const clickDialogButton = (label) =>
  page.evaluate(`[...document.querySelectorAll('.MuiDialog-root button')].reverse().find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
/** Opens an MUI select by its label and picks an option. */
const pick = async (label, option) => {
  await page.evaluate(`(() => {
    const field = [...document.querySelectorAll('.MuiDialog-root .MuiFormControl-root, main .MuiFormControl-root, .MuiFormControl-root')]
      .find((f) => f.querySelector('label') && f.querySelector('label').textContent.trim() === ${JSON.stringify(label)});
    field.querySelector('[role="combobox"], [role="button"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  })()`);
  await page.waitFor(`[...document.querySelectorAll('li[role="option"]')].some((o) => o.textContent.trim() === ${JSON.stringify(option)})`, { label: `option ${option}` });
  await page.evaluate(`[...document.querySelectorAll('li[role="option"]')].find((o) => o.textContent.trim() === ${JSON.stringify(option)}).click()`);
};

/** A role that opens the product pages only, given to the packer, every difference decided. */
const prepareStaff = async () => {
  ownerToken = await tokenOf(OWNER);
  const made = await api("POST", "/api/access/roles", { token: ownerToken, body: { name: "E2E Shelf", permissions: ["products.catalog.view"], reason: "Shelf checks" } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  shelfRoleId = made.body.id;
  assert.equal((await api("POST", `/api/access/people/${staffId}/roles`, { token: ownerToken, body: { roleId: shelfRoleId, reason: "Checks shelves" } })).status, 200);
  const detail = (await api("GET", `/api/access/people/${staffId}`, { token: ownerToken })).body;
  const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
  assert.equal((await api("POST", `/api/access/people/${staffId}/decisions`, { token: ownerToken, body: { items, reason: "Agreed" } })).status, 200);
};

test("switching a person over changes their menu and pages on their next load; switching back restores them", async () => {
  await prepareStaff();
  await signIn(STAFF);
  assert.ok((await menuBar()).includes("Tools"), "today's ticks: the Tools section");
  assert.ok((await openSection("Tools")).includes("Packing"), "today's ticks: Packing in Tools");
  assert.ok(!(await menuBar()).includes("Products"), "today: no Products section");

  await signIn(OWNER);
  await page.goto(`${stack.appUrl}/access-review`);
  await page.waitForText("Draft, not in effect.");
  await page.waitFor(`!!document.querySelector('[data-testid="person-${staffId}"]')`, { label: "the packer's row" });
  await page.evaluate(`document.querySelector('[data-testid="person-${staffId}"]').click()`);
  await page.waitForText("Review done. Switch");
  await page.evaluate(`document.querySelector('[data-testid="switch-on"]').click()`);
  await page.waitForText("From their next click");
  await page.fill("Reason", "Trying the new rules with the packer");
  await clickDialogButton("Switch over");
  await page.waitFor(`!!document.querySelector('[data-testid="switched-chip"]')`, { label: "switched over" });
  await page.waitFor(`document.querySelector('[data-testid="switch-mode"]').textContent === 'Some people'`, { label: "the switch on Some people" });

  const staffToken = await tokenOf(STAFF);
  assert.equal((await api("GET", "/products/list", { token: staffToken })).status, 200, "the role opens the product list");
  const packing = await api("GET", "/api/barcode-scan/", { token: staffToken });
  assert.equal(packing.status, 403, "today's packing tick no longer counts");
  assert.equal(packing.body.code, "access_denied");
  const perms = (await api("GET", "/auth/permissions", { token: staffToken })).body;
  assert.equal(perms.newRules, true);

  await signIn(STAFF);
  const after = await menuBar();
  assert.ok(after.includes("Products"), `the role's Products section: ${after}`);
  assert.ok(!after.includes("Tools"), `no Tools section (Packing was its only link): ${after}`);
  await page.goto(`${stack.appUrl}/orders/packingMode`);
  await page.waitFor("!location.pathname.startsWith('/orders/packingMode') || document.body.innerText.toLowerCase().includes('access')", { label: "the packing page refused" });

  await signIn(OWNER);
  await page.goto(`${stack.appUrl}/access-review`);
  await page.waitFor(`!!document.querySelector('[data-testid="switch-panel"]') && document.querySelector('[data-testid="switch-panel"]').innerText.includes('E2E Sw Packer')`, { label: "the packer in the switch panel" });
  await page.evaluate(`[...document.querySelectorAll('[data-testid="switch-panel"] button')].find((b) => b.textContent.trim() === 'Switch back').click()`);
  await page.fill("Reason", "Back to the ticks for now");
  await clickDialogButton("Switch back");
  await page.waitFor(`document.querySelector('[data-testid="switch-mode"]').textContent === 'Off'`, { label: "the switch back to Off" });
  assert.equal((await api("GET", "/api/barcode-scan/", { token: staffToken })).status, 200, "today's tick decides again");
  await signIn(STAFF);
  assert.ok((await openSection("Tools")).includes("Packing"), "Packing back in the menu");
});

test("the Users page: roles per person, giving a role with a preview, read-only ticks for someone switched over", async () => {
  ownerToken = await tokenOf(OWNER);
  await signIn(OWNER);
  await page.goto(`${stack.appUrl}/users`);
  await page.waitFor(`!!document.querySelector('[data-testid="access-cell-${staffId}"]')`, { label: "the access column" });
  assert.match(await page.evaluate(`document.querySelector('[data-testid="access-cell-${staffId}"]').innerText`), /E2E Shelf/);
  await page.evaluate(`document.querySelector('[data-testid="open-access-${staffId}"]').click()`);
  await page.waitFor(`!!document.querySelector('[data-testid="user-access-panel"]')`, { label: "the access panel" });
  await page.waitForText("Today's permission ticks still decide");
  await page.waitForText("See products");
  await pick("Role", "Reports Viewer");
  await clickDialogButton("Give role");
  await page.waitFor(`!!document.querySelector('[data-testid="change-preview"]')`, { label: "the preview" });
  assert.match(await page.evaluate(`document.querySelector('[data-testid="change-preview"]').innerText`), /gains/);
  await page.fill("Reason", "Looks at the reports");
  await clickDialogButton("Give role");
  await page.waitFor(`document.querySelector('[data-testid="user-access-panel"]').innerText.includes('Reports Viewer')`, { label: "the role given" });
  await clickDialogButton("Close");

  // Switched over (the new role is reviewed first): the ticks become read-only.
  const detail = (await api("GET", `/api/access/people/${staffId}`, { token: ownerToken })).body;
  const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
  if (items.length) assert.equal((await api("POST", `/api/access/people/${staffId}/decisions`, { token: ownerToken, body: { items, reason: "Agreed" } })).status, 200);
  const on = await api("POST", `/api/access/enforcement/people/${staffId}`, { token: ownerToken, body: { reason: "Switch for the test" } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  await page.goto(`${stack.appUrl}/users`);
  await page.waitFor(`!!document.querySelector('[data-testid="access-cell-${staffId}"]') && document.querySelector('[data-testid="access-cell-${staffId}"]').innerText.includes('New rules')`, {
    label: "marked as on the new rules",
  });
  await page.evaluate(`[...document.querySelectorAll('tr')].find((tr) => tr.innerText.includes('e2e_sw_staff')).querySelector('[aria-label="Edit Permissions"]').click()`);
  await page.waitFor(`!!document.querySelector('[data-testid="ticks-read-only"]')`, { label: "read-only ticks" });
  assert.equal(await page.evaluate("[...document.querySelectorAll('.MuiDialog-root button')].find((b) => b.textContent.trim() === 'Save Permissions').disabled"), true);
  const refused = await api("PUT", `/api/users/${staffId}/permissions`, { token: ownerToken, body: { permissions: [] } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "ticks_read_only");
  assert.equal((await api("POST", `/api/access/enforcement/people/${staffId}/end`, { token: ownerToken, body: { reason: "Done testing" } })).status, 200);
});

test("the Roles tab previews who gains and loses before a change, and shows the role's history", async () => {
  await signIn(OWNER);
  await page.goto(`${stack.appUrl}/access-review`);
  await page.clickText("Roles", { exact: true });
  await page.waitFor(`!!document.querySelector('[data-testid="role-${shelfRoleId}"]')`, { label: "the E2E Shelf row" });
  await page.evaluate(`[...document.querySelectorAll('[data-testid="role-${shelfRoleId}"] button')].find((b) => b.textContent.trim() === 'Change').click()`);
  await page.waitForText("Change E2E Shelf");
  await page.evaluate(`[...document.querySelectorAll('.MuiDialog-root label')].find((l) => l.innerText.includes('products.catalog.edit')).querySelector('input').click()`);
  await clickDialogButton("Save");
  await page.waitFor(`!!document.querySelector('[data-testid="role-change-preview"]')`, { label: "the role preview" });
  const preview = await page.evaluate(`document.querySelector('[data-testid="role-change-preview"]').innerText`);
  assert.match(preview, /E2E Sw Packer/);
  assert.match(preview, /gains/);
  await page.fill("Reason", "Shelf checkers see the history");
  await clickDialogButton("Save");
  await page.waitFor("!document.querySelector('.MuiDialog-root')", { label: "dialogs closed" });
  await page.evaluate(`[...document.querySelectorAll('[data-testid="role-${shelfRoleId}"] button')].find((b) => b.textContent.trim() === 'History').click()`);
  await page.waitForText("Role changed");
  await page.waitForText("Shelf checkers see the history");
});

test("the Security history page lists the switch and the chain check passes", async () => {
  await signIn(OWNER);
  await page.goto(`${stack.appUrl}/security-history`);
  await page.waitFor(`!!document.querySelector('[data-testid="chain-check"]')`, { label: "the chain check" });
  assert.match(await page.evaluate(`document.querySelector('[data-testid="chain-check"]').innerText`), /Chain check: all \d+ rows are intact/);
  await page.waitForText("Switched over to the new rules");
  await page.waitForText("Switched back to today's checks");
  await page.waitForText("Trying the new rules with the packer");
});
