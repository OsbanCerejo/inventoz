"use strict";

// End-to-end, screens and permissions (docs/permissions/SCREENS-AND-PERMISSIONS.md), against the real server
// (index.js) and the built app: each starter role, given to a test person who is then switched over, opens every
// screen the Access review page says it opens, and nothing the screen loads when it opens is refused (403) or fails
// the check (503). This is the check behind "switching someone over doesn't break part of their job".
//
// Left out: GET /api/opex/me, which every page asks to know whether to show Operating Expenses in the menu (a refusal
// there only hides the menu entry), and the marketplace order service, which isn't running in tests.

const fs = require("fs");
const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./support/stack");
const { launch } = require("./support/browser");
const { STARTER_ROLES } = require("../backend/migrations/20261213_security_030_access_review");

let stack;
let page;
let productId;
const OWNER = { email: "e2e-scr-owner@example.test", password: "e2e-Scr-owner-1" };
const ROLES = STARTER_ROLES.map((r) => r.name).filter((n) => !["Owner", "No Access"].includes(n));
const slug = (n) => n.toLowerCase().replace(/[^a-z]+/g, "_");
const userOf = (n) => ({ email: `e2e-scr-${slug(n)}@example.test`, password: "e2e-Scr-staff-1" });
const ids = {};
const IGNORED = [/^\/api\/opex\/me$/];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  stack = await start({
    host: "localhost",
    seed: async (db) => {
      const owner = await db.User.create({ name: "E2E Scr Owner", username: "e2e_scr_owner", email: OWNER.email, password: OWNER.password, role: "admin", isActive: true });
      await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.id } });
      for (const n of ROLES) {
        const u = userOf(n);
        // eslint-disable-next-line no-await-in-loop
        const made = await db.User.create({ name: `E2E ${n}`, username: `e2e_scr_${slug(n)}`, email: u.email, password: u.password, role: n === "Administrator" ? "admin" : "listing", isActive: true });
        ids[n] = made.id;
      }
      const product = await db.Products.create({ sku: "E2E-SCR-1", brand: "Test Brand", itemName: "Screen Check", sizeOz: "1.7", sizeMl: "50", category: "Fragrance", quantity: 3 });
      productId = product.id;
      // Every Purchasing area open to the people its settings allow (as in production after Release 5).
      await db.sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted'");
    },
  });
  page = await launch({ width: 1366, height: 900 });
});
after(async () => {
  if (process.env.E2E_DEBUG_DIR && stack) fs.writeFileSync(path.join(process.env.E2E_DEBUG_DIR, "backend.log"), stack.logs.join(""));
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

const signIn = async ({ email, password }) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear(); sessionStorage.clear();");
  await page.goto(`${stack.appUrl}/login`);
  await page.waitForText("Sign in");
  await page.fill("Email Address", email);
  await page.fill("Password", password);
  await page.clickText("Sign In", { exact: true });
  await page.waitFor("!location.pathname.startsWith('/login') && !!document.querySelector('nav')", { label: "the app with its menu", timeout: 20000 });
};

/** Opens a screen and returns the server's answers while it loads (path and status), with what the page says. */
const visit = async (screenPath) => {
  const before = page.responses.length;
  await page.goto(`${stack.appUrl}${screenPath}`);
  await sleep(3500);
  const answers = page.responses
    .slice(before)
    .filter((r) => r.url.startsWith(stack.apiUrl))
    .map((r) => ({ path: new URL(r.url).pathname, status: r.status }));
  const text = String(await page.text());
  return { answers, text };
};

test("each starter role, switched over, opens its screens without a refusal", async () => {
  const token = (await api("POST", "/auth/login", { body: OWNER })).body.token;
  const roles = (await api("GET", "/api/access/roles", { token })).body.roles;
  const roleId = Object.fromEntries(roles.map((r) => [r.name, r.id]));
  const problems = [];
  let visited = 0;
  for (const n of ROLES) {
    const id = ids[n];
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await api("POST", `/api/access/people/${id}/roles`, { token, body: { roleId: roleId[n], reason: "Screen check" } })).status, 200);
    // eslint-disable-next-line no-await-in-loop
    const detail = (await api("GET", `/api/access/people/${id}`, { token })).body;
    const items = detail.rows.filter((r) => r.needsDecision).map((r) => ({ key: r.key, decision: r.status === "gain" ? "approve" : "letGo" }));
    // eslint-disable-next-line no-await-in-loop
    if (items.length) assert.equal((await api("POST", `/api/access/people/${id}/decisions`, { token, body: { items, reason: "Screen check" } })).status, 200);
    // eslint-disable-next-line no-await-in-loop
    const sw = await api("POST", `/api/access/enforcement/people/${id}`, { token, body: { reason: "Screen check" } });
    assert.equal(sw.status, 200, `${n}: ${JSON.stringify(sw.body)}`);
    const screens = detail.screens.filter((s) => s.status === "opens" || s.status === "partly");
    assert.ok(screens.length > 0, `${n} opens some screens`);

    // eslint-disable-next-line no-await-in-loop
    await signIn(userOf(n));
    for (const s of screens) {
      // eslint-disable-next-line no-await-in-loop
      const { answers, text } = await visit(s.id.replace(":id", String(productId)));
      visited += 1;
      const refused = answers.filter((a) => (a.status === 403 || a.status === 503) && !IGNORED.some((re) => re.test(a.path)));
      if (refused.length) problems.push(`${n} on ${s.name}: ${refused.map((a) => `${a.status} ${a.path}`).join(", ")}`);
      if (/You don't have the required permissions|requires administrator privileges|Missing (view|menu) /i.test(text)) problems.push(`${n} on ${s.name}: the screen says no permission`);
    }
  }
  assert.ok(visited >= 60, `screens visited: ${visited}`);
  assert.deepEqual(problems, []);
});
