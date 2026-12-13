"use strict";

// End-to-end, the owner's setting from Dec 13: two-step sign-in is optional for everyone (MFA_ENFORCEMENT off).
// - An admin who handles payments signs in with the password only, and no screen tells them they need two-step sign-in.
// - Anyone may still turn it on; from then on their own sign-in asks for their key.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
const ADMIN = { email: "e2e-opt-admin@example.test", password: "e2e-Opt-admin-1" };
const PAYER = { email: "e2e-opt-payer@example.test", password: "e2e-Opt-payer-1" };

before(async () => {
  stack = await start({
    host: "localhost",
    seed: async (db) => {
      await db.User.create({ name: "E2E Opt Admin", username: "e2e_opt_admin", email: ADMIN.email, password: ADMIN.password, role: "admin", isActive: true });
      const payer = await db.User.create({ name: "E2E Opt Payer", username: "e2e_opt_payer", email: PAYER.email, password: PAYER.password, role: "accounts", isActive: true });
      const [perms] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` IN ('payments.record','payments.view')");
      for (const p of perms) {
        // eslint-disable-next-line no-await-in-loop
        await db.sequelize.query("INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) VALUES (?, ?, 1, NOW(), NOW())", {
          replacements: [payer.id, p.id],
        });
      }
    },
  });
  page = await launch({ width: 1366, height: 900 });
  await page.send("WebAuthn.enable", { enableUI: false });
  await page.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

const passwordStep = async ({ email, password }) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await page.goto(`${stack.appUrl}/login`);
  await page.waitForText("Sign in");
  await page.fill("Email Address", email);
  await page.fill("Password", password);
  await page.clickText("Sign In", { exact: true });
};
const inTheApp = () => page.waitFor("!location.pathname.startsWith('/login') && !!document.querySelector('nav')", { label: "the app with its menu" });

test("an admin signs in with the password only, and neither the Security nor the Users page says it is needed", async () => {
  await passwordStep(ADMIN);
  await inTheApp();
  await page.goto(`${stack.appUrl}/account/security`);
  await page.waitForText("Recent activity");
  const security = await page.text();
  assert.ok(security.includes("Optional."), "says it is optional");
  assert.ok(!/needs two-step|will soon need/i.test(security), "no warning that it is needed");
  assert.ok(!security.includes("keep two security keys"), "no owner nudge before it is on");

  await page.goto(`${stack.appUrl}/users`);
  await page.waitForText("Two-step sign-in");
  await page.waitForText("e2e_opt_payer");
  const users = await page.text();
  assert.ok(!/Off: needed/i.test(users), "nobody is labelled as needing it");
});

test("a payments person isn't asked either, and can still turn it on; then their sign-in asks for the key", async () => {
  await passwordStep(PAYER);
  await inTheApp();
  await page.goto(`${stack.appUrl}/account/security`);
  await page.waitForText("Recent activity");
  assert.ok(!/needs two-step|will soon need/i.test(await page.text()));
  await page.clickText("Add security key", { exact: true });
  await page.waitForText("Save these 10 backup codes now");
  await page.clickText("I saved these codes somewhere safe");
  await page.clickText("Done", { exact: true });
  await page.waitFor("!document.body.innerText.includes('Save these 10 backup codes now')", { label: "codes closed" });

  await passwordStep(PAYER);
  await page.waitFor("location.pathname === '/login/verify'", { label: "the second-step page" });
  await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Use my security key' && !b.disabled)", { label: "the key button" });
  await page.clickText("Use my security key", { exact: true });
  await inTheApp();
});
