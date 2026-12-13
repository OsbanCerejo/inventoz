"use strict";

// End-to-end, checkpoint 1: two-step sign-in in a real browser (headless Chrome) against the real backend and a
// production build of the frontend. Chrome's built-in virtual security key (WebAuthn domain of the DevTools protocol)
// answers like a YubiKey, and the real @simplewebauthn code checks it on both sides.
// - An admin who must have two-step sign-in sets up a key at first sign-in, gets 10 backup codes, and gets in.
// - The access token is never kept in the browser's storage; a reload keeps the person signed in.
// - The next sign-in needs the key; a backup code works instead; a regular employee is not asked.
// - A sensitive change after 10 minutes asks "Confirm it's you" and then goes through.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
const OWNER = { email: "e2e-mfa-owner@example.test", password: "e2e-Mfa-owner-1" };
const PACKER = { email: "e2e-mfa-packer@example.test", password: "e2e-Mfa-packer-1" };
let ownerId;
let backupCodes = [];

before(async () => {
  stack = await start({
    host: "localhost",
    backendEnv: { MFA_ENFORCEMENT: "on" },
    seed: async (db) => {
      const owner = await db.User.create({ name: "E2E Owner", username: "e2e_mfa_owner", email: OWNER.email, password: OWNER.password, role: "admin", isActive: true });
      ownerId = owner.id;
      await db.sequelize.query("INSERT INTO userSecurity (userId, ownerSlot) VALUES (:id, 1)", { replacements: { id: owner.id } });
      await db.User.create({ name: "E2E Packer", username: "e2e_mfa_packer", email: PACKER.email, password: PACKER.password, role: "packing", isActive: true });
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
const path = () => page.evaluate("location.pathname");
/** The key button appears once the person's sign-in options have loaded. */
const useKey = async () => {
  await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Use my security key' && !b.disabled)", { label: "the key button" });
  await page.clickText("Use my security key", { exact: true });
};
const inTheApp = () => page.waitFor("!location.pathname.startsWith('/login') && !!document.querySelector('nav')", { label: "the app with its menu" });

test("an admin who must have it sets up a security key at first sign-in, saves 10 backup codes, and gets in", async () => {
  await passwordStep(OWNER);
  await page.waitFor("location.pathname === '/login/setup'", { label: "the setup page" });
  await page.waitForText("Set up two-step sign-in");
  assert.equal(await page.evaluate("!!document.querySelector('nav')"), false, "no menu before the second step");
  await page.clickText("Add security key", { exact: true });
  await page.waitForText("Save these 10 backup codes now");
  backupCodes = await page.evaluate("[...document.querySelectorAll('[data-testid=backup-codes] span')].map((s) => s.innerText.trim())");
  assert.equal(backupCodes.length, 10);
  assert.ok(backupCodes.every((c) => /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(c)));
  await page.clickText("I saved these codes somewhere safe");
  await page.clickText("Continue to Inventoz", { exact: true });
  await inTheApp();
});

test("the access token is never in the browser's storage, and a reload keeps the person signed in", async () => {
  const stored = await page.evaluate("JSON.stringify(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]))");
  assert.ok(!JSON.parse(stored).some(([, v]) => /eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(String(v))), `no token in localStorage: ${stored}`);
  assert.equal(await page.evaluate("localStorage.getItem('token')"), null);
  assert.equal(await page.evaluate("sessionStorage.length"), 0);
  await page.goto(`${stack.appUrl}/account/security`);
  await page.waitForText("Recent activity");
  await page.waitForText("Security key");
  assert.equal(await path(), "/account/security", "still signed in after the reload, without the second step again");
});

test("the next sign-in needs the key; the key gets the person in", async () => {
  await passwordStep(OWNER);
  await page.waitFor("location.pathname === '/login/verify'", { label: "the second-step page" });
  await useKey();
  await inTheApp();
});

test("a backup code works instead of the key, once", async () => {
  await passwordStep(OWNER);
  await page.waitFor("location.pathname === '/login/verify'", { label: "the second-step page" });
  await page.clickText("Use a backup code");
  await page.fill("Backup code", backupCodes[0]);
  await page.clickText("Confirm", { exact: true });
  await inTheApp();

  await passwordStep(OWNER);
  await page.waitFor("location.pathname === '/login/verify'", { label: "the second-step page" });
  await page.clickText("Use a backup code");
  await page.fill("Backup code", backupCodes[0]);
  await page.clickText("Confirm", { exact: true });
  await page.waitForText("That code isn't right");
  assert.equal(await path(), "/login/verify", "a used code doesn't work again");
});

test("a sensitive change after 10 minutes asks 'Confirm it's you', then goes through", async () => {
  await passwordStep(OWNER);
  await page.waitFor("location.pathname === '/login/verify'", { label: "the second-step page" });
  await useKey();
  await inTheApp();
  await stack.db.sequelize.query("UPDATE UserSessions SET mfaAt = DATE_SUB(NOW(3), INTERVAL 11 MINUTE) WHERE userId = :id AND isActive = 1", {
    replacements: { id: ownerId },
  });
  await page.goto(`${stack.appUrl}/account/security`);
  await page.waitForText("Backup codes"); // a heading; button text is shown in capitals, so the test clicks by its text
  await page.clickText("Make new backup codes", { exact: true });
  await page.clickText("Make new codes", { exact: true });
  await page.waitForText("Confirm it's you");
  await useKey();
  await page.waitForText("Your new backup codes");
  const fresh = await page.evaluate("[...document.querySelectorAll('[data-testid=backup-codes] span')].map((s) => s.innerText.trim())");
  assert.equal(fresh.length, 10);
  assert.ok(!fresh.includes(backupCodes[1]));
});

test("the owner sees the owner badge and two-step status on the Users page", async () => {
  await page.goto(`${stack.appUrl}/users`);
  await page.waitForText("Two-step sign-in");
  const text = await page.text();
  assert.ok(text.includes("Owner"));
  assert.ok(text.includes("On"));
});

test("a packer, whose work doesn't touch money, people or customer details, is not asked", async () => {
  await passwordStep(PACKER);
  await page.waitFor("!location.pathname.startsWith('/login')", { label: "leave the login page" });
  const apiErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(apiErrors, []);
});
