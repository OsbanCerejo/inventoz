"use strict";

// End-to-end, permissions redesign checkpoint 2, against the real server (index.js) and the built app:
// - the running server has an access rule for every route and no rule for a route it doesn't have (the owner's
//   shadow page reads the live route list; this is the check that covers everything index.js mounts);
// - only the owner sees "Access review" in the account menu; another admin is refused by the server;
// - the owner gives a role in the draft, sees what the person gains, approves it with a reason, and the person's
//   review shows done; the person's real access is unchanged;
// - shadow mode: the owner turns it on, requests are compared (a refusal today that the draft would allow shows up
//   as a difference with first and last time), the owner turns it off.

const fs = require("fs");
const path = require("path");
const { test, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
const OWNER = { email: "e2e-acc-owner@example.test", password: "e2e-Acc-owner-1" };
const ADMIN = { email: "e2e-acc-admin@example.test", password: "e2e-Acc-admin-1" };
const STAFF = { email: "e2e-acc-staff@example.test", password: "e2e-Acc-staff-1" };
let staffId;

before(async () => {
  stack = await start({
    host: "localhost",
    backendEnv: { ACCESS_SHADOW_FLUSH_MS: "1000" },
    seed: async (db) => {
      const owner = await db.User.create({ name: "E2E Acc Owner", username: "e2e_acc_owner", email: OWNER.email, password: OWNER.password, role: "admin", isActive: true });
      await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.id } });
      await db.User.create({ name: "E2E Acc Admin", username: "e2e_acc_admin", email: ADMIN.email, password: ADMIN.password, role: "admin", isActive: true });
      const staff = await db.User.create({ name: "E2E Acc Packer", username: "e2e_acc_staff", email: STAFF.email, password: STAFF.password, role: "packing", isActive: true });
      staffId = staff.id;
      const [perms] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` IN ('packing.view','packing.create')");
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

// E2E_DEBUG_DIR=<folder>: a screenshot and the page text after each test, and the server log at the end.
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

const api = async (method, path, { token, body } = {}) => {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${stack.apiUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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
/** MUI shows button labels in capitals; this looks at the label as written. */
const waitForButton = (label) =>
  page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(label)})`, { label: `button "${label}"` });
const openAccountMenu = () => page.evaluate("[...document.querySelectorAll('nav button.dropdown-toggle')].pop().click()");

test("the running server has a rule for every route, and no rule for a route it doesn't have", async () => {
  const token = await tokenOf(OWNER);
  const res = await api("GET", "/api/access/shadow", { token });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.live.routes > 430, `${res.body.live.routes} routes`);
  assert.deepEqual(res.body.live.unmapped, [], "routes without a rule");
  assert.deepEqual(res.body.live.stale, [], "rules without a route");
  assert.equal(res.body.shadowMode, "off", "off until the owner turns it on");
});

test("only the owner sees and opens the Access review", async () => {
  await signIn(ADMIN);
  await openAccountMenu();
  await page.waitForText("Security");
  assert.ok(!(await page.text()).includes("Access review"), "another admin has no link");
  await page.goto(`${stack.appUrl}/access-review`);
  await page.waitForText("Only the owner can open the access review.");
  const adminToken = await tokenOf(ADMIN);
  assert.equal((await api("GET", "/api/access/overview", { token: adminToken })).status, 403);

  await signIn(OWNER);
  await page.waitFor("[...document.querySelectorAll('nav button.dropdown-toggle')].length > 0", { label: "menu" });
  for (let i = 0; i < 20; i += 1) {
    // The owner check is asked of the server after sign-in; open the menu once it has answered.
    // eslint-disable-next-line no-await-in-loop
    await openAccountMenu();
    // eslint-disable-next-line no-await-in-loop
    if (await page.evaluate("document.body.innerText.includes('Access review')")) break;
    // eslint-disable-next-line no-await-in-loop
    await openAccountMenu();
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 250));
  }
  await page.clickText("Access review", { exact: true });
  await page.waitForText("Draft, not in effect.");
  await page.waitForText("E2E Acc Packer");
});

test("the owner gives a role in the draft and approves what it adds; the person's real access is unchanged", async () => {
  const staffToken = await tokenOf(STAFF);
  const beforeRefused = await api("GET", "/products/list", { token: staffToken });
  assert.equal(beforeRefused.status, 403, "a packer can't open the product list today");

  await page.goto(`${stack.appUrl}/access-review`);
  await page.waitForText("E2E Acc Packer");
  await page.evaluate(`document.querySelector('[data-testid="person-${staffId}"]').click()`);
  await page.waitForText("Roles in the draft");
  await page.waitForText("Suggestion only");
  await page.clickText("Pick it", { exact: true });
  await page.clickText("Give role", { exact: true });
  await page.waitForText("Leave the dates empty for a lasting role.");
  await page.fill("Reason", "Packs orders every day");
  await page.evaluate("[...document.querySelectorAll('.MuiDialog-root button')].find((b) => b.textContent.trim() === 'Give role').click()");
  await page.waitFor("!document.querySelector('.MuiDialog-root')", { label: "dialog closed" });
  await waitForButton("Take away");

  const detail = (await api("GET", `/api/access/people/${staffId}`, { token: await tokenOf(OWNER) })).body;
  const pending = detail.rows.filter((r) => r.needsDecision);
  assert.ok(pending.length > 0, "something to decide");
  await waitForButton(`Select all ${pending.length}`);
  await page.clickText(`Select all ${pending.length}`, { exact: true });
  await page.clickText(`Decide ${pending.length}`, { exact: true });
  await page.fill("Reason", "Agreed with the packer");
  await page.clickText("Save decisions", { exact: true });
  await page.waitForText("Review done");
  await page.waitForText("Decided");

  assert.equal((await api("GET", "/products/list", { token: staffToken })).status, 403, "the draft opened nothing today");
});

test("shadow mode: on, a difference shows with its first and last time, off again", async () => {
  const ownerToken = await tokenOf(OWNER);
  const staffToken = await tokenOf(STAFF);
  // A role that opens the product list in the draft, so today's refusal becomes a difference.
  const roles = (await api("GET", "/api/access/roles", { token: ownerToken })).body.roles;
  const listing = roles.find((r) => r.name === "Listing Specialist");
  assert.equal((await api("POST", `/api/access/people/${staffId}/roles`, { token: ownerToken, body: { roleId: listing.id, reason: "Helps with listings" } })).status, 200);

  await page.goto(`${stack.appUrl}/access-review`);
  await page.clickText("Shadow mode", { exact: true });
  await page.waitForText("Off. Nothing is being compared.");
  await page.evaluate("document.querySelector('[data-testid=\"shadow-status\"]').parentElement.querySelector('input[type=checkbox]').click()");
  await page.waitForText("Turn shadow mode on");
  await page.fill("Reason", "Start the comparison");
  await page.clickText("Turn on", { exact: true });
  await page.waitForText("On and healthy on every server process.");
  assert.equal((await api("GET", "/api/access/shadow", { token: ownerToken })).body.shadowMode, "on");

  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await api("GET", "/products/list", { token: staffToken })).status, 403, "today's check still refuses");
  }
  await new Promise((r) => setTimeout(r, 2500)); // counts are saved every second in this test
  await page.clickText("Refresh", { exact: true });
  await page.waitFor("[...document.querySelectorAll('td')].some((td) => td.textContent === 'GET /products/list')", { label: "the difference row" });
  assert.ok((await page.text()).includes("E2E Acc Packer"));
  const report = (await api("GET", "/api/access/shadow?days=1", { token: ownerToken })).body;
  const d = report.discrepancies.find((x) => x.route === "GET /products/list" && x.person && x.person.id === staffId);
  assert.equal(d.outcome, "oldDenyNewAllow");
  assert.equal(d.count, 3);
  assert.ok(d.firstAt && d.lastAt);
  assert.ok(["healthy", "problems"].includes(report.status), report.status);
  assert.equal(report.totals.errors, 0);
  assert.ok(report.overhead.requests >= 3);

  await page.evaluate("document.querySelector('[data-testid=\"shadow-status\"]').parentElement.querySelector('input[type=checkbox]').click()");
  await page.waitForText("Off. Nothing is being compared.");
  assert.equal((await api("GET", "/api/access/shadow", { token: ownerToken })).body.shadowMode, "off");
});
