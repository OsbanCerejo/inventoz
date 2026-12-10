"use strict";

// End-to-end: Purchasing Settings, where an admin switches areas on and off instead of calling the API. Real
// browser, real backend; every check compares the screen with the API's own answer. People and vendors are
// invented. No encryption key is set here on purpose, so the page's "key missing" explanation can be checked.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

delete process.env.PURCHASING_ENCRYPTION_KEY;

const ADMIN = { email: "e2e-owner@example.test", password: "e2e-Owner-password-1" };
const STAFF = { email: "e2e-staff@example.test", password: "e2e-Staff-password-1" };

const AREAS_TABLE = 'table[aria-label="Areas"]';
const MODE_LABELS = { off: "Off", read: "Read only", write: "Read and write" };
const AUDIENCE_LABELS = { admins: "Admins only", named: "Named people", permitted: "Everyone with the permission" };
const ROW_LABELS = {
  overview: "Overview",
  invoices: "Invoices",
  receiving: "Receiving",
  payments: "Payments",
  vendors: "Vendors",
  reports: "Reports",
  settings: "Settings area",
  corrections: "Corrections",
  vendor_banking: "Bank details",
};

let stack;
let page;
let admin;
let staff;

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
};
const tabs = () => page.evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => t.innerText.trim())");
const openSettings = async () => {
  await page.goto(`${stack.appUrl}/purchasing/settings`);
  await page.waitFor(`!!document.querySelector(${JSON.stringify(AREAS_TABLE)}) && document.querySelectorAll('${AREAS_TABLE} tbody tr').length === ${Object.keys(ROW_LABELS).length}`, {
    label: "settings table",
  });
};
/** The Areas row for `key`, as shown: cells joined by " | ". */
const rowFor = async (key) => (await P.rowsOf(page, "Areas")).find((r) => r.startsWith(ROW_LABELS[key]));
const waitRow = (key, ...parts) =>
  page.waitFor(
    `(() => { const r = [...document.querySelectorAll('${AREAS_TABLE} tbody tr')].map((x) => x.innerText.replace(/\\s+/g, ' ')).find((t) => t.startsWith(${JSON.stringify(
      ROW_LABELS[key]
    )})); return !!r && ${JSON.stringify(parts)}.every((p) => r.includes(p)); })()`,
    { label: `${key} row shows ${parts.join(", ")}` }
  );
const drawerButton = (label) =>
  page.evaluate(
    `(() => { const d = document.querySelector('${P.DRAWER}'); const b = d && [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(
      label
    )}); return b ? { disabled: b.disabled } : null; })()`
  );
const drawerText = () => P.textOf(page, P.DRAWER);
const hookDialogs = () =>
  page.evaluate("window.__e2eDialogs = 0; window.confirm = () => { window.__e2eDialogs += 1; return true; }; window.alert = () => { window.__e2eDialogs += 1; };");
const lastAudit = async (area) => {
  const [rows] = await stack.db.sequelize.query(
    "SELECT reason, userId, afterJson FROM purchasingSettingsAudit WHERE entityType = 'flag' AND entityKey = :area ORDER BY id DESC LIMIT 1",
    { replacements: { area } }
  );
  return rows[0] || null;
};

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Owner", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.createUser(db, { name: "E2E Staff", email: STAFF.email, password: STAFF.password, grants: ["vendors.view", "vendors.edit", "payments.view"] });
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  staff = await P.apiClient(stack.apiUrl, STAFF);
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("with nothing turned on, an admin still reaches Settings, and every row matches the API", async () => {
  await signInAs(ADMIN);
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("isn't enabled for your account");
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Settings')", { label: "Settings tab" });
  assert.deepEqual(await tabs(), ["Settings"], "only Settings while every area is off");
  await page.clickText("Open settings", { exact: true });
  await page.waitFor("location.pathname === '/purchasing/settings'", { label: "settings page" });
  await openSettings();

  const api = await admin.get("/settings/flags");
  const rows = await P.rowsOf(page, "Areas");
  assert.equal(rows.length, Object.keys(ROW_LABELS).length, "one row per area and capability");
  for (const [key, label] of Object.entries(ROW_LABELS)) {
    const flag = api.flags[key];
    assert.ok(flag, `the API knows ${key}`);
    const row = rows.find((r) => r.startsWith(label));
    assert.ok(row, `row for ${label}`);
    assert.ok(row.includes(MODE_LABELS[flag.mode]), `${label} shows ${MODE_LABELS[flag.mode]}`);
    if (flag.mode === "off") assert.ok(row.includes(`Nobody When on: ${AUDIENCE_LABELS[flag.audience].toLowerCase()}`), `${label}: nobody sees it`);
    if (flag.updatedBy === null) assert.ok(row.includes("Initial setting"), `${label}: never changed since it was set up`);
  }

  // Write authority: read only, one row per kind of change, and the Invoice Tracker's jobs named.
  const authority = await P.rowsOf(page, "Write authority");
  assert.equal(authority.length, Object.keys(api.writeAuthority).length, "one row per kind of change");
  assert.equal(api.writeAuthority["payments.record"].owner, "legacy_route");
  assert.ok(
    authority.some((r) => r.startsWith("Payments |") && r.includes("Recorded in the Invoice Tracker")),
    "Payments: recorded in the Invoice Tracker"
  );
  const legacy = Object.values(api.writeAuthority).filter((a) => a.owner === "legacy_route").length;
  assert.equal(authority.filter((r) => r.includes("Recorded in the Invoice Tracker")).length, legacy, "every Invoice Tracker job is listed as such");
  const text = await page.text();
  assert.ok(text.includes("Still done in the Invoice Tracker:") && /Still done in the Invoice Tracker:[^\n]*Payments/.test(text));
  assert.ok(text.includes("is a separate, approved cutover"), "moving a job is explained as a separate step");
  const authorityButtons = await page.evaluate(
    "[...document.querySelector('table[aria-label=\"Write authority\"]').querySelectorAll('button, input, select')].length"
  );
  assert.equal(authorityButtons, 0, "nothing to change in the write-authority table");

  // Bank details: the server reports whether its encryption key is set (yes/no only). This stack runs without
  // one, so even with every area off the page says so plainly, and the answer holds nothing about a key.
  assert.deepEqual(api.environment.encryption, { available: false });
  const key = await P.textOf(page, "[data-testid=banking-key]");
  assert.ok(key.includes("The encryption key isn't set on this server") && key.includes("Bank details stay off until it is set"), key);
});

test("a reason is required: the button stays off without one, and the API refuses one too", async () => {
  await P.clickIn(page, AREAS_TABLE, "Change Vendors");
  await page.waitFor(`!!document.querySelector('${P.DRAWER}') && document.querySelector('${P.DRAWER}').innerText.includes('Change Vendors')`, {
    label: "Change Vendors panel",
  });
  assert.ok((await drawerText()).includes("Now: Off for everyone"));
  await P.selectIn(page, P.DRAWER, "State", "Read and write");
  await P.selectIn(page, P.DRAWER, "Who sees it", "Admins only");
  await page.waitFor(`document.querySelector('${P.DRAWER}').innerText.includes('Write a reason of at least 5 characters.')`, { label: "reason message" });
  assert.deepEqual(await drawerButton("Review change"), { disabled: true }, "no review without a reason");

  await P.fillIn(page, P.DRAWER, "Reason", "test");
  await P.sleep(200);
  assert.deepEqual(await drawerButton("Review change"), { disabled: true }, "four characters are not enough");
  assert.ok((await drawerText()).includes("Write a reason of at least 5 characters."));

  // The server refuses the same change without a reason, and with one that is too short.
  const noReason = await admin.raw("PUT", "/settings/flags/vendors", { mode: "write", audience: "admins" });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");
  const short = await admin.raw("PUT", "/settings/flags/vendors", { mode: "write", audience: "admins", reason: "test" });
  assert.equal(short.status, 400);
  assert.equal(short.body.code, "reason_required");
  assert.equal((await admin.get("/settings/flags")).flags.vendors.mode, "off", "nothing was changed");

  // Closing with a change typed asks first (unsaved-changes guard); Discard closes without saving.
  await P.clickIn(page, P.DRAWER, "Close");
  await page.waitForText("You have changes that aren't saved.");
  await page.clickText("Keep editing", { exact: true });
  await P.sleep(200);
  assert.ok((await drawerText()).includes("Change Vendors"), "still editing");
  await P.clickIn(page, P.DRAWER, "Close");
  await page.waitForText("You have changes that aren't saved.");
  await page.clickText("Discard", { exact: true });
  await P.waitDrawerClosed(page);
  assert.equal((await admin.get("/settings/flags")).flags.vendors.mode, "off");
});

test("an admin turns Vendors on for admins: reviewed on a second step in the page, then saved with its reason", async () => {
  await hookDialogs();
  const reason = "Pilot with the accounts team";
  await P.clickIn(page, AREAS_TABLE, "Change Vendors");
  await page.waitFor(`!!document.querySelector('${P.DRAWER}')`, { label: "panel" });
  await P.selectIn(page, P.DRAWER, "State", "Read and write");
  await P.selectIn(page, P.DRAWER, "Who sees it", "Admins only");
  await P.fillIn(page, P.DRAWER, "Reason", reason);
  await page.waitFor(`(() => { const d = document.querySelector('${P.DRAWER}'); const b = [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Review change'); return !!b && !b.disabled; })()`, {
    label: "Review change enabled",
  });
  const putsBefore = page.responses.filter((r) => r.url.includes("/settings/flags/vendors")).length;
  await P.clickIn(page, P.DRAWER, "Review change");

  // Step two: what will change, in words, and nothing is saved yet.
  await page.waitForText("Vendors will be read and write for admins only.");
  const review = await drawerText();
  assert.ok(review.includes("Before: Off for everyone."), review);
  assert.ok(review.includes(`Reason: ${reason}`), review);
  assert.equal(page.responses.filter((r) => r.url.includes("/settings/flags/vendors")).length, putsBefore, "nothing sent on the review step");
  assert.equal((await admin.get("/settings/flags")).flags.vendors.mode, "off", "still off until confirmed");

  // Back keeps what was typed.
  await P.clickIn(page, P.DRAWER, "Back");
  await page.waitFor(`document.querySelector('${P.DRAWER}').innerText.includes('Review change')`, { label: "back on step one" });
  assert.equal(await page.evaluate(`document.querySelector('${P.DRAWER}').querySelector('textarea').value`), reason);
  await P.clickIn(page, P.DRAWER, "Review change");
  await page.waitForText("Vendors will be read and write for admins only.");
  await P.clickIn(page, P.DRAWER, "Confirm change");
  await P.waitDrawerClosed(page);

  // The API's answer, the recorded reason, and the screen agree.
  const flag = (await admin.get("/settings/flags")).flags.vendors;
  assert.equal(flag.mode, "write");
  assert.equal(flag.audience, "admins");
  const audit = await lastAudit("vendors");
  assert.equal(audit.reason, reason, "the reason is kept in the settings history");
  await page.waitForText("Vendors saved.");
  await waitRow("vendors", "Read and write", "Admins only", "By you");

  // The area appears for the admin at once: the tab here, and Purchasing in the main menu (Vendors has no menu link).
  const features = await admin.get("/features");
  assert.equal(features.areas.vendors.read, true);
  assert.equal(features.areas.vendors.write, true);
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Vendors')", { label: "Vendors tab" });
  assert.deepEqual(await tabs(), ["Vendors", "Settings"]);
  await page.waitFor("[...document.querySelectorAll('nav a')].some((a) => a.innerText.trim() === 'Purchasing')", { label: "Purchasing in the main menu" });
  assert.ok(!(await P.navLinks(page)).includes("Vendors"), "Vendors is a tab, not a main-menu link");
  assert.equal(await page.evaluate("window.__e2eDialogs"), 0, "no browser dialogs");

  await page.evaluate("[...document.querySelectorAll('[role=tab]')].find((t) => t.innerText.trim() === 'Vendors').click()");
  await page.waitFor("location.pathname.startsWith('/purchasing/vendors')", { label: "vendors page" });
  assert.equal((await admin.get("/vendors?status=all&pageSize=1")).total, 0, "the API has no vendors yet");
  await page.waitForText("No vendors yet");
});

test("someone who isn't an admin still can't see Vendors or Settings, though they hold the Vendors permission", async () => {
  // The API's own answer first.
  const features = await staff.get("/features");
  assert.equal(features.areas.vendors.read, false, "Vendors is for admins only now");
  assert.equal(features.enabled, false);
  const settings = await staff.raw("GET", "/settings/flags");
  assert.equal(settings.status, 403, "settings are admin only on the server");
  const change = await staff.raw("PUT", "/settings/flags/vendors", { mode: "write", audience: "permitted", reason: "Let me in please" });
  assert.equal(change.status, 403);
  const vendors = await staff.raw("GET", "/vendors");
  assert.equal(vendors.status, 404, "the area is hidden from them");
  assert.equal((await admin.get("/settings/flags")).flags.vendors.audience, "admins", "their attempt changed nothing");

  const seen = page.responses.length;
  await signInAs(STAFF);
  await P.waitResponse(page, "/api/purchasing/features", seen);
  await P.sleep(500);
  const links = await P.navLinks(page);
  assert.ok(links.length > 0, "the navigation is shown");
  assert.ok(!links.includes("Purchasing") && !links.includes("Vendors"), "no Purchasing entries");
  for (const path of ["/purchasing", "/purchasing/settings", "/purchasing/vendors"]) {
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}${path}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("isn't enabled for your account");
    // eslint-disable-next-line no-await-in-loop
    const text = await page.text();
    assert.ok(!text.includes("Open settings") && !text.includes("Write authority") && !text.includes("Who sees it"), `${path}: no settings`);
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await tabs(), [], `${path}: no tabs`);
  }
});

test("the admin turns Vendors off again in one step, with a reason", async () => {
  await signInAs(ADMIN);
  await openSettings();
  await hookDialogs();
  await P.clickIn(page, AREAS_TABLE, "Turn off Vendors");
  await page.waitFor(`!!document.querySelector('${P.DRAWER}') && document.querySelector('${P.DRAWER}').innerText.includes('Turn off Vendors')`, {
    label: "Turn off panel",
  });
  assert.ok((await drawerText()).includes("Turning off is saved at once"));
  assert.equal(await drawerButton("Review change"), null, "no review step for turning off");
  assert.deepEqual(await drawerButton("Turn off"), { disabled: true }, "a reason is still needed");

  const reason = "Pilot paused for stocktake";
  await P.fillIn(page, P.DRAWER, "Reason", reason);
  await page.waitFor(`(() => { const b = [...document.querySelector('${P.DRAWER}').querySelectorAll('button')].find((x) => x.textContent.trim() === 'Turn off'); return !!b && !b.disabled; })()`, {
    label: "Turn off enabled",
  });
  await P.clickIn(page, P.DRAWER, "Turn off");
  await P.waitDrawerClosed(page);

  const flag = (await admin.get("/settings/flags")).flags.vendors;
  assert.equal(flag.mode, "off");
  assert.equal((await lastAudit("vendors")).reason, reason);
  await waitRow("vendors", "Off", "Nobody", "When on: admins only", "By you");
  await page.waitFor("![...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Vendors')", { label: "Vendors tab gone" });
  assert.deepEqual(await tabs(), ["Settings"]);
  await page.waitFor("![...document.querySelectorAll('nav a')].some((a) => a.innerText.trim() === 'Purchasing')", { label: "Purchasing gone from the main menu" });
  assert.equal((await admin.get("/features")).areas.vendors.read, false);
  assert.equal(await page.evaluate("window.__e2eDialogs"), 0, "no browser dialogs");
  const row = await rowFor("vendors");
  assert.ok(!row.includes("Turn off"), "nothing to turn off any more");
});

test("bank details without the encryption key: the page says they stay off until it is set, as the server does", async () => {
  // Vendors and bank details on for admins, and one vendor to ask about (through the API, as setup).
  for (const area of ["vendors", "vendor_banking"]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await admin.raw("PUT", `/settings/flags/${area}`, { mode: "write", audience: "admins", reason: "Bank details check" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const vendor = (await admin.post("/vendors", { name: "Harbor Point Supply", categoryCode: "distributor" })).vendor;
  const bank = await admin.raw("GET", `/vendors/${vendor.id}/bank-accounts`);
  assert.equal(bank.status, 503, "the server refuses bank details without the key");
  assert.equal(bank.body.code, "encryption_unavailable");

  await openSettings();
  await page.waitFor("(document.querySelector('[data-testid=banking-key]') || { innerText: '' }).innerText.includes(\"The encryption key isn't set on this server\")", {
    label: "missing key message",
  });
  const key = await P.textOf(page, "[data-testid=banking-key]");
  assert.ok(key.includes("Bank details stay off until it is set"), key);
  await waitRow("vendor_banking", "Read and write", "Admins only");
});

test("tablet width (1024) and 1366: no sideways scrolling; screenshots", async () => {
  for (const width of [1366, 1024]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(width, width === 1024 ? 768 : 900);
    // eslint-disable-next-line no-await-in-loop
    await openSettings();
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(300);
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll at ${width}`);
    // Both tables fit their frames too, so every Change button can be seen without scrolling the table.
    // eslint-disable-next-line no-await-in-loop
    const inner = await page.evaluate(
      "['Areas', 'Write authority'].map((c) => { const box = document.querySelector('table[aria-label=\"' + c + '\"]').parentElement; return box.scrollWidth - box.clientWidth; })"
    );
    assert.ok(
      inner.every((d) => d <= 1),
      `tables scroll sideways at ${width}: ${inner.join(", ")}`
    );
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `settings-${width}`);
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate("document.querySelector('[data-testid=banking-key]').scrollIntoView({ block: 'start' })");
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(200);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `settings-key-and-authority-${width}`);
    // eslint-disable-next-line no-await-in-loop
    await P.clickIn(page, AREAS_TABLE, "Change Reports");
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(`!!document.querySelector('${P.DRAWER}')`, { label: "panel" });
    // eslint-disable-next-line no-await-in-loop
    await P.selectIn(page, P.DRAWER, "State", "Read only");
    // eslint-disable-next-line no-await-in-loop
    await P.selectIn(page, P.DRAWER, "Who sees it", "Named people");
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("Choose at least one person.");
    // eslint-disable-next-line no-await-in-loop
    await P.sleep(500); // let the panel finish sliding in before the picture
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `no sideways scroll with the panel open at ${width}`);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `settings-drawer-${width}`);
    // eslint-disable-next-line no-await-in-loop
    await P.clickIn(page, P.DRAWER, "Close");
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("You have changes that aren't saved.");
    // eslint-disable-next-line no-await-in-loop
    await page.clickText("Discard", { exact: true });
    // eslint-disable-next-line no-await-in-loop
    await P.waitDrawerClosed(page);
  }
  assert.equal((await admin.get("/settings/flags")).flags.reports.mode, "off", "discarded changes were not saved");
  await page.resize(1366, 900);
});

test("no uncaught page errors during these flows", () => {
  assert.deepEqual(page.errors.filter((e) => !/favicon/i.test(e)), []);
});
