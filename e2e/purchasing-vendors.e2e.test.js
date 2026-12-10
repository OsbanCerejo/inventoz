"use strict";

// End-to-end: the Vendors area of Purchasing in a real browser against the real backend. Every check compares
// the screen with the API's own answer. All vendors, people, phone and bank numbers and files are invented.

const crypto = require("crypto");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");
const P = require("./support/purchasing");

// A fictional key for the banking tests, made for this run only.
process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };
const ADMIN2 = { email: "e2e-approver@example.test", password: "e2e-Approver-password-1" };
const BUYER = { email: "e2e-buyer@example.test", password: "e2e-Buyer-password-1" };
const VIEWER = { email: "e2e-viewer@example.test", password: "e2e-Viewer-password-1" };
const NOBODY = { email: "e2e-nobody@example.test", password: "e2e-Nobody-password-1" };

// Fictional bank details (a made-up account number and a routing number that passes the ABA checksum).
const ACCOUNT = "000123456789";
const ROUTING = "011000015";

let stack;
let page;
let admin;
let buyer;
let viewer;
const ids = {};

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
};
const openVendor = async (id, tab = "") => {
  await page.goto(`${stack.appUrl}/purchasing/vendors/${id}${tab ? `/${tab}` : ""}`);
  try {
    await page.waitFor("!!document.querySelector('[aria-label=\"Vendor code\"]')", { label: "vendor header" });
  } catch (error) {
    const where = await page.evaluate("location.pathname + ' | ' + document.body.innerText.slice(0, 400).replace(/\\s+/g, ' ')");
    throw new Error(`${error.message} at ${where}`);
  }
};
const inDrawer = (label) => P.clickIn(page, P.DRAWER, label);

before(async () => {
  stack = await start({
    seed: async (db) => {
      await P.createUser(db, { name: "E2E Admin", email: ADMIN.email, password: ADMIN.password, role: "admin" });
      await P.createUser(db, { name: "E2E Approver", email: ADMIN2.email, password: ADMIN2.password, role: "admin" });
      await P.createUser(db, {
        name: "E2E Buyer",
        email: BUYER.email,
        password: BUYER.password,
        grants: ["vendors.view", "vendors.edit", "vendorBanking.view", "vendorBanking.edit", "vendorBanking.approve"],
      });
      await P.createUser(db, { name: "E2E Viewer", email: VIEWER.email, password: VIEWER.password, grants: ["vendors.view", "purchasingDocuments.view"] });
      await P.createUser(db, { name: "E2E Nobody", email: NOBODY.email, password: NOBODY.password, grants: ["invoiceTracker.view", "menu.invoiceTracker"] });
      await P.setFlags(db, ["vendors", "vendor_banking"], "write", "permitted");
    },
  });
  admin = await P.apiClient(stack.apiUrl, ADMIN);
  buyer = await P.apiClient(stack.apiUrl, BUYER);
  viewer = await P.apiClient(stack.apiUrl, VIEWER);
  // Vendors made through the API, as another employee would have made them.
  ids.northwind = (await admin.post("/vendors", { name: "Northwind Fragrance Supply", categoryCode: "distributor", invoiceEmail: "ap@northwind.example" })).vendor.id;
  ids.harbor = (await admin.post("/vendors", { name: "Blue Harbor Cosmetics", categoryCode: "wholesaler", vendorCode: "BHC01" })).vendor.id;
  await admin.post(`/vendors/${ids.harbor}/aliases`, { alias: "BHC Trading" });
  await admin.post(`/vendors/${ids.harbor}/contacts`, { name: "Rui Tanaka", email: "orders@blueharbor.example" });
  ids.cedar = (await admin.post("/vendors", { name: "Cedar Lane Labs", status: "prospective", categoryCode: "manufacturer" })).vendor.id;
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("menu: Purchasing shows only for people the server lets in; Vendors is its tab, not a menu link", async () => {
  const seen = page.responses.length;
  await signInAs(NOBODY);
  await P.waitResponse(page, "/api/purchasing/features", seen);
  await P.sleep(500);
  const links = await P.navLinks(page);
  assert.ok(links.length > 0, "the navigation is shown");
  assert.ok(!links.includes("Purchasing") && !links.includes("Vendors"), "no Purchasing entries without permission");
  await page.goto(`${stack.appUrl}/purchasing`);
  await page.waitForText("isn't enabled for your account");

  await signInAs(VIEWER);
  await page.waitFor("[...document.querySelectorAll('nav a')].some((a) => a.innerText.trim() === 'Purchasing')", { label: "Purchasing menu entry" });
  const viewerLinks = await P.navLinks(page);
  assert.ok(viewerLinks.includes("Purchasing") && !viewerLinks.includes("Vendors"), JSON.stringify(viewerLinks));
  await page.evaluate("[...document.querySelectorAll('nav a')].find((a) => a.innerText.trim() === 'Purchasing').click()");
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Vendors')", { label: "Vendors tab" });
  await page.evaluate("[...document.querySelectorAll('[role=tab]')].find((t) => t.innerText.trim() === 'Vendors').click()");
  await page.waitFor("location.pathname === '/purchasing/vendors'", { label: "vendors page" });
  await page.waitForText("Northwind Fragrance Supply");
});

test("vendor list matches the API: views with counts, search by alias, contact email and code, category", async () => {
  await signInAs(ADMIN);
  await page.goto(`${stack.appUrl}/purchasing/vendors`);
  await page.waitForText("Northwind Fragrance Supply");
  const api = await admin.get("/vendors?status=active&pageSize=100");
  const rows = await P.rowsOf(page, "Vendors");
  assert.equal(rows.length, api.total, "one row per active vendor");
  api.items.forEach((v) => assert.ok(rows.some((r) => r.includes(v.name) && r.includes(v.vendorCode)), `${v.name} listed with its code`));
  const prospective = await admin.get("/vendors?status=prospective&pageSize=1");
  await page.waitForText(`Prospective (${prospective.total})`);
  await page.waitForText(`Active (${api.total})`);

  // Search by alias, by a contact's email and by code: the same vendor the API finds.
  for (const [q, name] of [
    ["BHC Trading", "Blue Harbor Cosmetics"],
    ["orders@blueharbor.example", "Blue Harbor Cosmetics"],
    ["BHC01", "Blue Harbor Cosmetics"],
    ["Northwind", "Northwind Fragrance Supply"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const found = await admin.get(`/vendors?status=active&q=${encodeURIComponent(q)}`);
    assert.deepEqual(
      found.items.map((v) => v.name),
      [name],
      `API search ${q}`
    );
    // eslint-disable-next-line no-await-in-loop
    await page.fill("Search name, code, alias or email", q);
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(`new URLSearchParams(location.search).get('q') === ${JSON.stringify(q)}`, { label: `search ${q} sent` });
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(
      `(() => { const t = document.querySelector('table[aria-label=Vendors]'); return t && t.querySelectorAll('tbody tr').length === 1 && t.innerText.includes(${JSON.stringify(name)}); })()`,
      { label: `search ${q}` }
    );
    // Back to the full list before the next search, so a stale answer can't pass.
    // eslint-disable-next-line no-await-in-loop
    await page.fill("Search name, code, alias or email", "");
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(`!location.search.includes('q=') && document.querySelectorAll('table[aria-label=Vendors] tbody tr').length === ${api.total}`, { label: "search cleared" });
  }

  await P.select(page, "Category", "Wholesaler");
  await page.waitFor("location.search.includes('category=wholesaler')", { label: "category filter" });
  const byCategory = await admin.get("/vendors?status=active&category=wholesaler");
  await page.waitFor(`document.querySelectorAll('table[aria-label=Vendors] tbody tr').length === ${byCategory.total}`, { label: "category rows" });
  assert.ok((await P.rowsOf(page, "Vendors")).every((r) => r.includes("Wholesaler")));
  await P.select(page, "Category", "All categories");
  await page.waitFor("!location.search.includes('category=')", { label: "category cleared" });

  await page.waitFor(`[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === ${JSON.stringify(`Prospective (${prospective.total})`)})`, { label: "prospective count" });
  await page.clickText(`Prospective (${prospective.total})`, { exact: true });
  await page.waitFor("location.search.includes('view=prospective')", { label: "prospective view" });
  const prospectiveAll = await admin.get("/vendors?status=prospective");
  await page.waitFor(
    `document.querySelectorAll('table[aria-label=Vendors] tbody tr').length === ${prospectiveAll.total} && document.querySelector('table[aria-label=Vendors]').innerText.includes('Cedar Lane Labs')`,
    { label: "prospective rows" }
  );
});

test("create: name only works; an exact duplicate links to the existing vendor; a similar name needs Create anyway", async () => {
  await page.goto(`${stack.appUrl}/purchasing/vendors`);
  await page.waitForText("Northwind Fragrance Supply");
  await page.clickText("New vendor", { exact: true });
  await page.waitForText("Only the name is required");
  await page.fill("Name", "Orchid Bay Imports");
  await inDrawer("Create vendor");
  await page.waitFor("/^\\/purchasing\\/vendors\\/\\d+$/.test(location.pathname)", { label: "vendor page after create" });
  const createdId = Number(await page.evaluate("location.pathname.split('/').pop()"));
  const created = await admin.get(`/vendors/${createdId}`);
  assert.equal(created.name, "Orchid Bay Imports");
  assert.equal(created.status, "active");
  await page.waitFor(`document.querySelector('[aria-label="Vendor code"]').innerText.trim() === ${JSON.stringify(created.vendorCode)}`, { label: "code in header" });

  // Exact duplicate (another spelling of the same name): refused, with a link to the existing vendor.
  await page.goto(`${stack.appUrl}/purchasing/vendors`);
  await page.waitForText("Northwind Fragrance Supply");
  await page.clickText("New vendor", { exact: true });
  await page.fill("Name", "northwind  fragrance supply");
  await page.waitForText("A vendor with this name already exists.");
  await inDrawer("Create vendor");
  await page.waitForText("This vendor already exists");
  const dup = await admin.raw("POST", "/vendors", { name: "northwind  fragrance supply" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "duplicate_vendor");
  const drawerText = await P.textOf(page, P.DRAWER);
  assert.ok(drawerText.includes(`${dup.body.existing.vendorCode} ${dup.body.existing.name}`), "links to the vendor the API names");

  // Similar name (same letters once "Inc" is dropped): warned, then created on purpose.
  await page.fill("Name", "Northwind Fragrance Supply Inc");
  await inDrawer("Create vendor");
  await page.waitForText("Similar vendors exist");
  const similar = await admin.raw("POST", "/vendors", { name: "Northwind Fragrance Supply Inc" });
  assert.equal(similar.status, 409);
  assert.equal(similar.body.code, "possible_duplicate");
  assert.ok((await P.textOf(page, P.DRAWER)).includes(similar.body.possibleDuplicates[0].name));
  await inDrawer("Create anyway");
  await page.waitFor("/^\\/purchasing\\/vendors\\/\\d+$/.test(location.pathname)", { label: "vendor page after create anyway" });
  const anyway = await admin.get(`/vendors/${Number(await page.evaluate("location.pathname.split('/').pop()"))}`);
  assert.equal(anyway.name, "Northwind Fragrance Supply Inc");
});

test("edit details: a stale edit says someone else changed it; the saved values are what the API returns", async () => {
  await signInAs(ADMIN);
  await openVendor(ids.cedar);
  await page.clickText("Edit details", { exact: true });
  await page.waitForText("Edit vendor details");
  await page.fill("Legal name", "Cedar Lane Laboratories LLC");
  // Someone else saves in the meantime.
  const loaded = await admin.get(`/vendors/${ids.cedar}`);
  const other = await admin.raw("PUT", `/vendors/${ids.cedar}`, { expectedUpdatedAt: loaded.updatedAt, website: "https://cedar-lane.example" });
  assert.equal(other.status, 200);
  await inDrawer("Save changes");
  await page.waitForText("Someone else changed this vendor");
  const stale = await admin.raw("PUT", `/vendors/${ids.cedar}`, { expectedUpdatedAt: loaded.updatedAt, legalName: "Cedar Lane Laboratories LLC" });
  assert.equal(stale.body.code, "stale_vendor", "the API refuses the same stale edit");
  await inDrawer("Load latest");
  await P.waitDrawerClosed(page);
  await page.waitForText("https://cedar-lane.example");

  await page.clickText("Edit details", { exact: true });
  await page.waitForText("Edit vendor details");
  await page.fill("Legal name", "Cedar Lane Laboratories LLC");
  await page.fill("Invoice email", "bills@cedar-lane.example");
  await inDrawer("Save changes");
  await P.waitDrawerClosed(page);
  const saved = await admin.get(`/vendors/${ids.cedar}`);
  assert.equal(saved.legalName, "Cedar Lane Laboratories LLC");
  assert.equal(saved.invoiceEmail, "bills@cedar-lane.example");
  assert.equal(saved.website, "https://cedar-lane.example", "the other person's change is kept");
  await page.waitForText(saved.invoiceEmail);
  assert.ok((await page.text()).includes(saved.legalName));
});

test("unsaved changes: closing asks first; Keep editing keeps the text, Discard saves nothing", async () => {
  await openVendor(ids.cedar);
  const loaded = await admin.get(`/vendors/${ids.cedar}`);
  await page.clickText("Edit details", { exact: true });
  await page.waitForText("Edit vendor details");
  await page.fill("Notes", "Typed but never saved");
  await inDrawer("Cancel");
  await page.waitForText("You have changes that aren't saved.");
  await inDrawer("Keep editing");
  await page.waitFor("!document.body.innerText.includes(\"You have changes that aren't saved.\")", { label: "prompt gone" });
  assert.equal(await page.evaluate("[...document.querySelectorAll('textarea')].some((t) => t.value === 'Typed but never saved')"), true);
  await inDrawer("Close");
  await page.waitForText("You have changes that aren't saved.");
  await inDrawer("Discard");
  await P.waitDrawerClosed(page);
  const after = await admin.get(`/vendors/${ids.cedar}`);
  assert.equal(after.updatedAt, loaded.updatedAt, "nothing was saved");
  assert.equal(after.notes, loaded.notes);
});

test("contacts: phones are stored in E.164 and shown readably; a bad phone is explained", async () => {
  await openVendor(ids.northwind, "contacts");
  await page.waitForText("No contacts yet");
  await page.clickText("Add contact", { exact: true });
  await page.fill("Name", "Dana Whitfield");
  await page.fill("Email", "dana@northwind.example");
  await page.fill("Office phone", "12345");
  await inDrawer("Add contact");
  await page.waitForText("not a valid phone number");
  const refused = await admin.raw("POST", `/vendors/${ids.northwind}/contacts`, { name: "Dana Whitfield", officePhone: "12345" });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.field, "officePhone");
  assert.ok(!(await P.textOf(page, P.DRAWER)).includes("officePhone"), "the field name is put in plain words");
  await page.fill("Office phone", "(305) 555-0100");
  await inDrawer("Add contact");
  await P.waitDrawerClosed(page);
  const contacts = await admin.get(`/vendors/${ids.northwind}/contacts`);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].officePhone, "+13055550100");
  await page.waitForText("Dana Whitfield");
  const rows = await P.rowsOf(page, "Contacts");
  assert.ok(rows[0].includes("Office +1 (305) 555-0100") && rows[0].includes(contacts[0].email), rows[0]);
});

test("addresses: one default per type, and making another one default moves it", async () => {
  await openVendor(ids.northwind, "addresses");
  for (const line1 of ["100 Harbor Way", "200 Dock Street"]) {
    // eslint-disable-next-line no-await-in-loop
    await page.clickText("Add address", { exact: true });
    // eslint-disable-next-line no-await-in-loop
    await page.fill("Address line 1", line1);
    // eslint-disable-next-line no-await-in-loop
    await page.fill("City", "Miami");
    // eslint-disable-next-line no-await-in-loop
    await inDrawer("Add address");
    // eslint-disable-next-line no-await-in-loop
    await P.waitDrawerClosed(page);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText(line1);
  }
  const defaults = (list) => list.filter((a) => a.isDefault && a.status === "active");
  const defaultRows = `[...document.querySelectorAll('table[aria-label=Addresses] tbody tr')].filter((r) => /(^|\\s)Default(\\s|$)/.test(r.innerText))`;
  for (const line1 of ["200 Dock Street", "100 Harbor Way"]) {
    // eslint-disable-next-line no-await-in-loop
    await P.clickInRow(page, "Addresses", line1, "Make default");
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(`(() => { const d = ${defaultRows}; return d.length === 1 && d[0].innerText.includes(${JSON.stringify(line1)}); })()`, { label: `${line1} is the only default` });
    // eslint-disable-next-line no-await-in-loop
    const api = await admin.get(`/vendors/${ids.northwind}/addresses`);
    assert.equal(defaults(api).length, 1, "one default per type");
    assert.equal(defaults(api)[0].line1, line1);
  }
});

test("terms and credit: the header chip and the credit limit match the API; a confirmation shows its age", async () => {
  await openVendor(ids.northwind, "terms");
  await page.waitForText("No agreements yet");
  await page.clickText("New agreement", { exact: true });
  await page.waitForText("Will record: Net 30 from invoice date");
  await inDrawer("Save agreement");
  await P.waitDrawerClosed(page);
  await page.clickText("New agreement", { exact: true });
  await P.select(page, "Kind", "Credit facility");
  await page.fill("Credit limit", "25000");
  await inDrawer("Save agreement");
  await P.waitDrawerClosed(page);
  const eff = await admin.get(`/vendors/${ids.northwind}/effective`);
  assert.equal(eff.terms.terms.type, "net");
  assert.equal(eff.terms.terms.netDays, 30);
  assert.equal(eff.terms.terms.basis, "invoice_date");
  assert.equal(eff.creditFacility.creditLimitCents, 2500000);
  await page.waitForText(P.money(eff.creditFacility.creditLimitCents));
  await page.waitFor("(document.querySelector('[title=\"Payment terms in force today\"]') || {}).innerText === 'Net 30 from invoice date'", { label: "terms chip in the header" });

  await page.clickText("Record confirmation", { exact: true });
  await page.fill("Available credit", "12500.50");
  const fiveDaysAgo = new Date(Date.now() - 5 * 86400000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  await page.fill("Confirmed on", fiveDaysAgo);
  await page.fill("Source", "Rep email");
  await inDrawer("Save confirmation");
  await P.waitDrawerClosed(page);
  const conf = await admin.get(`/vendors/${ids.northwind}/credit-confirmations`);
  assert.equal(conf.latest.availableCreditCents, 1250050);
  assert.equal(conf.latest.confirmedOn, fiveDaysAgo);
  await page.waitFor("document.querySelectorAll('table[aria-label=\"Credit confirmations\"] tbody tr').length === 1", { label: "confirmation row" });
  const rows = await P.rowsOf(page, "Credit confirmations");
  assert.ok(rows[0].includes(P.money(1250050)) && rows[0].includes(`${conf.latest.ageDays} days old`), rows[0]);
});

test("banking: masked; the requester can't approve their own change; a second person approves; full numbers need a reason", async () => {
  await signInAs(BUYER);
  await openVendor(ids.northwind, "banking");
  await page.waitForText("No bank details on file");
  await page.clickText("Request bank details", { exact: true });
  await page.fill("Bank name", "First Fictional Bank");
  await page.fill("Beneficiary name", "Northwind Fragrance Supply");
  await page.fill("Account number", ACCOUNT);
  await page.fill("Routing number (ABA)", ROUTING);
  await page.fill("Why the change", "Vendor sent details; confirmed by phone");
  await inDrawer("Send for approval");
  await P.waitDrawerClosed(page);
  await page.waitForText("Waiting for approval");
  const [pending] = await buyer.get(`/vendors/${ids.northwind}/bank-accounts`);
  assert.equal(pending.status, "pending_approval");
  assert.equal(pending.accountNumberLast4, "6789");
  const screen = await page.text();
  assert.ok(screen.includes(pending.accountNumberMasked), "masked number shown");
  assert.ok(!screen.includes(ACCOUNT) && !screen.includes(ROUTING), "full numbers never shown");
  await page.waitForText("1 request is waiting for approval");
  // Own request: no Approve button, and the server refuses anyway.
  await page.waitForText("Someone else must approve");
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => (b.getAttribute('aria-label') || '').startsWith('Approve '))"), false);
  const own = await buyer.raw("POST", `/vendors/${ids.northwind}/bank-accounts/${pending.id}/approve`, {});
  assert.equal(own.status, 403);
  assert.equal(own.body.code, "same_user_approval");

  await signInAs(ADMIN2);
  const approver = await P.apiClient(stack.apiUrl, ADMIN2);
  await openVendor(ids.northwind, "banking");
  await page.waitForText("Waiting for approval");
  await P.clickInRow(page, "Bank accounts", "First Fictional Bank", `Approve First Fictional Bank ${pending.accountNumberMasked}`);
  await page.waitForText("Approve bank details");
  await inDrawer("Approve");
  await P.waitDrawerClosed(page);
  await page.waitFor("!document.querySelector('table[aria-label=\"Bank accounts\"]').innerText.includes('Waiting for approval')", { label: "approved" });
  const [active] = await approver.get(`/vendors/${ids.northwind}/bank-accounts`);
  assert.equal(active.status, "active");
  assert.ok((await P.rowsOf(page, "Bank accounts"))[0].includes("Active"));

  await P.clickInRow(page, "Bank accounts", "First Fictional Bank", `Show details First Fictional Bank ${active.accountNumberMasked}`);
  await page.fill("Why do you need to see this?", "Checking the remittance details");
  await inDrawer("Show");
  await page.waitForText(ACCOUNT);
  await page.waitForText(ROUTING);
  await inDrawer("Close");
  await P.waitDrawerClosed(page);
  assert.ok(!(await page.text()).includes(ACCOUNT), "forgotten after closing");
  const audit = await approver.get(`/vendors/${ids.northwind}/bank-accounts/audit`);
  assert.deepEqual(
    audit.map((a) => a.action),
    ["reveal", "approve", "request"]
  );
  await page.waitForText("Full details viewed");
  const history = await P.rowsOf(page, "Banking history");
  assert.equal(history.length, audit.length);
  assert.ok(history[0].includes("Full details viewed") && history[0].includes("You"), history[0]);
  assert.ok(history[2].includes("Change requested") && history[2].includes("Another user"), history[2]);
});

test("banking is hidden when the capability is off: no tab, and the API says not found", async () => {
  await stack.db.sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'off' WHERE area = 'vendor_banking'");
  try {
    await openVendor(ids.northwind);
    await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.innerText.trim() === 'Notes and activity')", { label: "vendor tabs" });
    const tabs = await page.evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => t.innerText.trim())");
    assert.ok(!tabs.includes("Banking"), tabs.join(", "));
    const r = await admin.raw("GET", `/vendors/${ids.northwind}/bank-accounts`);
    assert.equal(r.status, 404);
  } finally {
    await stack.db.sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write' WHERE area = 'vendor_banking'");
  }
});

const PDF = "%PDF-1.4\n% Fictional e2e document\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n";

test("documents: upload, sensitivity, open the same bytes; someone without the permission sees only a count", async () => {
  await signInAs(ADMIN);
  await openVendor(ids.harbor, "documents");
  await page.waitForText("No documents yet");
  for (const [name, kind] of [
    ["supply-contract.pdf", "Contract (normal)"],
    ["w9-blue-harbor.pdf", "W-9 (tax)"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.clickText("Upload document", { exact: true });
    // eslint-disable-next-line no-await-in-loop
    await P.chooseFile(page, "File", { name, type: "application/pdf", content: PDF });
    // eslint-disable-next-line no-await-in-loop
    await P.select(page, "Kind", kind);
    // eslint-disable-next-line no-await-in-loop
    await inDrawer("Upload");
    // eslint-disable-next-line no-await-in-loop
    await P.waitDrawerClosed(page);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText(name);
  }
  const list = await admin.get(`/documents?vendorId=${ids.harbor}`);
  assert.equal(list.items.length, 2);
  assert.deepEqual(list.items.map((d) => [d.originalName, d.sensitivity]).sort(), [
    ["supply-contract.pdf", "normal"],
    ["w9-blue-harbor.pdf", "tax"],
  ]);
  const rows = await P.rowsOf(page, "Documents");
  assert.ok(rows.some((r) => r.includes("supply-contract.pdf") && r.includes("Contract") && r.includes("Normal")));
  assert.ok(rows.some((r) => r.includes("w9-blue-harbor.pdf") && r.includes("W-9") && r.includes("Tax")));

  await P.captureDownloads(page);
  await P.clickInRow(page, "Documents", "supply-contract.pdf", "Open supply-contract.pdf");
  const [file] = await P.downloads(page);
  assert.equal(file.text, PDF, "the bytes opened are the bytes uploaded");
  assert.equal(file.type, "application/pdf");

  await signInAs(VIEWER);
  await openVendor(ids.harbor, "documents");
  await page.waitForText("supply-contract.pdf");
  await page.waitForText("1 more document is filed here that you don't have permission to open.");
  assert.ok(!(await page.text()).includes("w9-blue-harbor.pdf"));
  const own = await viewer.get(`/documents?vendorId=${ids.harbor}`);
  assert.equal(own.hiddenCount, 1);
  assert.deepEqual(
    own.items.map((d) => d.originalName),
    ["supply-contract.pdf"]
  );
  const w9 = list.items.find((d) => d.originalName === "w9-blue-harbor.pdf");
  const forced = await viewer.raw("GET", `/documents/${w9.id}/download`);
  assert.equal(forced.status, 403);
  // Read-only person: no upload, no delete.
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => /Upload document|^Delete /.test(b.innerText + ' ' + (b.getAttribute('aria-label') || '')))"), false);
});

test("notes and activity match the API", async () => {
  await signInAs(ADMIN);
  await openVendor(ids.harbor, "notes");
  await page.waitForText("No notes yet");
  await page.clickText("Add note", { exact: true });
  await page.fill("Note", "Prefers orders before noon on Tuesdays.");
  await page.clickText("Pin to the top");
  await inDrawer("Save note");
  await P.waitDrawerClosed(page);
  await page.waitForText("Prefers orders before noon on Tuesdays.");
  const notes = await admin.get(`/vendors/${ids.harbor}/notes`);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].pinned, true);
  assert.equal(notes[0].body, "Prefers orders before noon on Tuesdays.");
  const first = await page.evaluate("document.querySelector('ul[aria-label=Notes] > li').innerText");
  assert.ok(first.includes("Pinned") && first.includes(notes[0].createdByName) && first.includes(notes[0].body), first);
  const activity = await admin.get(`/vendors/${ids.harbor}/activity?page=1&pageSize=25`);
  assert.equal(activity.items[0].action, "vendor.note_added");
  await page.waitForText(`${activity.total} changes, newest first`);
  const items = await page.evaluate("[...document.querySelectorAll('ol[aria-label=Activity] > li')].map((li) => li.innerText)");
  assert.equal(items.length, Math.min(25, activity.total));
  assert.ok(items[0].includes("Note added") && items[0].includes(activity.items[0].userName), items[0]);
});

test("permissions: a viewer sees no create or edit buttons, and the server refuses forced writes", async () => {
  await signInAs(VIEWER);
  await page.goto(`${stack.appUrl}/purchasing/vendors`);
  await page.waitForText("Northwind Fragrance Supply");
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => b.innerText.trim() === 'New vendor')"), false);
  await openVendor(ids.cedar);
  await page.waitForText("Cedar Lane Labs");
  assert.equal(await page.evaluate("[...document.querySelectorAll('button')].some((b) => ['Edit details', 'Add alias'].includes(b.innerText.trim()))"), false);
  const forced = await viewer.raw("POST", "/vendors", { name: "Should Not Exist Ltd" });
  assert.equal(forced.status, 403);
  assert.equal(forced.body.code, "forbidden");
  const forcedEdit = await viewer.raw("PUT", `/vendors/${ids.cedar}`, { expectedUpdatedAt: new Date().toISOString(), notes: "x" });
  assert.equal(forcedEdit.status, 403);
});

test("no sideways scrolling at 1366 and 1024 on the list and every profile tab; screenshots", async () => {
  await signInAs(ADMIN);
  for (const [w, h] of [
    [1366, 900],
    [1024, 768],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await page.resize(w, h);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/purchasing/vendors`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForText("Northwind Fragrance Supply");
    // eslint-disable-next-line no-await-in-loop
    assert.ok((await page.horizontalOverflow()) <= 1, `list at ${w}`);
    // eslint-disable-next-line no-await-in-loop
    await P.shot(page, `vendors-list-${w}`);
    for (const tab of ["", "contacts", "addresses", "terms", "banking", "documents", "notes", "financial"]) {
      // eslint-disable-next-line no-await-in-loop
      await openVendor(tab === "documents" || tab === "notes" ? ids.harbor : ids.northwind, tab);
      // eslint-disable-next-line no-await-in-loop
      await P.sleep(700);
      // eslint-disable-next-line no-await-in-loop
      assert.ok((await page.horizontalOverflow()) <= 1, `profile ${tab || "general"} at ${w}`);
      // eslint-disable-next-line no-await-in-loop
      await P.shot(page, `vendor-${tab || "general"}-${w}`);
    }
  }
  await page.resize(1366, 900);
});

test("a change made late in the evening shows the New York day, not the next day (Changed, Inactive since)", async () => {
  // The API sends times in UTC. These two screens used to show the UTC day, so a vendor deactivated at 11:30 PM on
  // Dec 5 in New York (04:30 UTC on Dec 6) read "Dec 6".
  await page.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
  // The app's database session runs at a fixed -04:00, so NOW() at 11:30 PM EST on Dec 5 (04:30 UTC on Dec 6) is
  // stored as 00:30 on Dec 6. Written here exactly as production would write it.
  await stack.db.sequelize.query(
    "UPDATE invoiceTrackerVendors SET status = 'inactive', deactivatedAt = '2026-12-06 00:30:00', deactivationReason = 'Closed for the season', updatedAt = '2026-12-06 00:30:00' WHERE id = :id",
    { replacements: { id: ids.cedar } }
  );
  const api = await admin.get(`/vendors/${ids.cedar}`);
  const vendor = api.vendor || api;
  assert.equal(new Date(vendor.deactivatedAt).toISOString(), "2026-12-06T04:30:00.000Z", "the API sends 11:30 PM EST on Dec 5, in UTC");

  await signInAs(ADMIN);
  await page.goto(`${stack.appUrl}/purchasing/vendors?view=inactive`);
  await page.waitForText("Cedar Lane Labs");
  const row = (await P.rowsOf(page, "Vendors")).find((r) => r.includes("Cedar Lane Labs"));
  assert.ok(row && row.includes("Dec 5, 2026") && !row.includes("Dec 6, 2026"), `Changed shows Dec 5: ${row}`);

  await openVendor(ids.cedar);
  await page.waitForText("Inactive since Dec 5, 2026");
  assert.ok(!(await page.text()).includes("Inactive since Dec 6, 2026"));
});

test("no uncaught page errors during these flows", () => {
  assert.deepEqual(page.errors, []);
});
