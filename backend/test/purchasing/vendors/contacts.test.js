"use strict";

// Contacts (roles, one primary, E.164 phones, emails, consent-based subscriptions and getRecipients) and
// addresses (typed, one active default per type, enforced by the database and handled by the service).

const crypto = require("crypto");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const vendorsPublic = require("../../../modules/purchasing/vendors/public");
const { normalizePhone } = require("../../../core/contact/phone");
const { normalizeEmail } = require("../../../core/contact/email");

let db;
let app;
let admin;
let api;
let vendor;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await h.checkSchema(db);
  app = await h.mountApp();
});

beforeEach(async () => {
  await reset();
  admin = await h.makeAdmin(db);
  await h.setFlag(db, admin.user, "vendors", "write");
  api = h.client(app, admin);
  vendor = (await api.post(h.V, { name: "Contact Test Vendor" })).body.vendor;
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const C = () => `${h.V}/${vendor.id}/contacts`;
const ADDR = () => `${h.V}/${vendor.id}/addresses`;

test("phone normalization: US default, international forms, refusals", () => {
  assert.equal(normalizePhone("(305) 555-0100"), "+13055550100");
  assert.equal(normalizePhone("305.555.0100"), "+13055550100");
  assert.equal(normalizePhone("1 305 555 0100"), "+13055550100");
  assert.equal(normalizePhone("+1 (305) 555-0100"), "+13055550100");
  assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhone("0044 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhone("011 52 55 1234 5678"), "+525512345678");
  assert.equal(normalizePhone("020 7946 0958", { defaultCountry: "GB" }), "+442079460958");
  assert.equal(normalizePhone(""), null);
  assert.equal(normalizePhone(null), null);
  for (const bad of ["555-0100", "(105) 555-0100", "(305) 155-0100", "305-555-0100 x12", "call me", "+0 123 4567", "++13055550100", "305+5550100", "+1 305 555 01000", "+12 34"]) {
    assert.throws(() => normalizePhone(bad), { status: 400, code: "invalid_phone" }, bad);
  }
});

test("email check", () => {
  assert.equal(normalizeEmail(" Orders@Vendor.Example "), "Orders@vendor.example");
  assert.equal(normalizeEmail(""), null);
  for (const bad of ["no-at-sign", "a@b", "a@@b.com", "a b@c.com", "a@-bad.com", ".a@b.com", "a..b@c.com", `${"x".repeat(65)}@c.com`]) {
    assert.throws(() => normalizeEmail(bad), { code: "invalid_email" }, bad);
  }
});

test("contacts: several per vendor with several roles; phones stored in E.164; invalid input refused", async () => {
  const sales = await api.post(C(), {
    name: "Ana Lopez",
    jobTitle: "Sales manager",
    email: "ana@contact-vendor.example",
    officePhone: "(305) 555-0100",
    officePhoneExt: "204",
    mobile: "305 555 0111",
    whatsapp: "+44 7700 900123",
    preferredChannel: "whatsapp",
    roles: ["sales_rep", "purchasing"],
  });
  assert.equal(sales.status, 201);
  const c = sales.body.contact;
  assert.equal(c.officePhone, "+13055550100");
  assert.equal(c.mobile, "+13055550111");
  assert.equal(c.whatsapp, "+447700900123");
  assert.deepEqual(c.roles, ["purchasing", "sales_rep"]);
  assert.deepEqual(c.subscriptions, []);

  assert.equal((await api.post(C(), { name: "Ben Ito", email: "ap@contact-vendor.example", roles: ["accounts_receivable", "credit"] })).status, 201);
  const list = await api.get(C());
  assert.equal(list.body.length, 2);

  for (const [body, code] of [
    [{ name: "Bad Phone", mobile: "555-0100" }, "invalid_phone"],
    [{ name: "Bad Email", email: "ana@" }, "invalid_email"],
    [{ name: "Bad Role", roles: ["ceo"] }, "unknown_role"],
    [{ name: "Bad Channel", preferredChannel: "fax" }, "invalid_field"],
    [{ email: "nobody@contact-vendor.example" }, "required"],
    [{ name: "Bad Ext", officePhoneExt: "12a" }, "invalid_phone"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await api.post(C(), body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
  }
  // The database refuses a malformed E.164 value even if a writer skipped the service.
  await assert.rejects(db.sequelize.query("UPDATE vendorContacts SET mobileE164 = '3055550100' WHERE id = :id", { replacements: { id: c.id } }));

  const upd = await api.put(`${C()}/${c.id}`, { roles: ["shipping"], mobile: null });
  assert.equal(upd.status, 200);
  assert.deepEqual(upd.body.contact.roles, ["shipping"]);
  assert.equal(upd.body.contact.mobile, null);
});

test("at most one primary contact per vendor: a new primary clears the old one; inactive contacts can't be primary", async () => {
  const a = (await api.post(C(), { name: "First Primary", isPrimary: true })).body.contact;
  const b = (await api.post(C(), { name: "Second Primary", isPrimary: true })).body.contact;
  const primaries = async () => (await api.get(C())).body.filter((x) => x.isPrimary).map((x) => x.id);
  assert.deepEqual(await primaries(), [b.id]);
  await api.put(`${C()}/${a.id}`, { isPrimary: true });
  assert.deepEqual(await primaries(), [a.id]);

  // Parallel requests to make two different contacts primary: the vendor lock serializes them.
  const c = (await api.post(C(), { name: "Third Contact" })).body.contact;
  await Promise.all([api.put(`${C()}/${b.id}`, { isPrimary: true }), api.put(`${C()}/${c.id}`, { isPrimary: true })]);
  assert.equal((await primaries()).length, 1);

  const deact = await api.put(`${C()}/${(await primaries())[0]}`, { status: "inactive" });
  assert.equal(deact.body.contact.isPrimary, false);
  assert.deepEqual(await primaries(), []);
  assert.equal((await api.post(C(), { name: "Inactive Primary", isPrimary: true, status: "inactive" })).status, 400);
});

test("subscriptions: WhatsApp is stored but never messaged without consent; opt-out removes the recipient", async () => {
  const c = (await api.post(C(), { name: "Consent Person", email: "consent@contact-vendor.example", whatsapp: "+1 305 555 0122", mobile: "3055550133" })).body.contact;
  const sub = (body) => api.put(`${C()}/${c.id}/subscriptions`, body);

  assert.deepEqual(await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "whatsapp"), [], "a stored number is not consent");

  const noConsent = await sub({ topic: "payment.reminder", channel: "whatsapp" });
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.body.code, "consent_required");

  assert.equal((await sub({ topic: "payment.reminder", channel: "whatsapp", consentSource: "Signed vendor form 2026-11", consentAt: "2026-11-15T10:00:00Z" })).status, 200);
  assert.equal((await sub({ topic: "payment.reminder", channel: "email" })).status, 200);
  const wa = await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "whatsapp");
  assert.deepEqual(wa.map((r) => [r.contactId, r.address, r.consentSource]), [[c.id, "+13055550122", "Signed vendor form 2026-11"]]);
  assert.deepEqual((await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "email")).map((r) => r.address), ["consent@contact-vendor.example"]);
  assert.deepEqual(await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "sms"), []);
  assert.deepEqual(await vendorsPublic.getRecipients(vendor.id, "statement.monthly", "email"), []);

  assert.equal((await sub({ topic: "payment.reminder", channel: "whatsapp", status: "opted_out" })).status, 200);
  assert.deepEqual(await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "whatsapp"), []);
  const [[row]] = await db.sequelize.query("SELECT status, optedOutAt, consentSource FROM vendorContactSubscriptions WHERE channel = 'whatsapp'");
  assert.equal(row.status, "opted_out");
  assert.ok(row.optedOutAt);
  assert.equal(row.consentSource, "Signed vendor form 2026-11", "consent history is kept");

  // Coming back after an opt-out needs fresh consent, even for email.
  assert.equal((await sub({ topic: "payment.reminder", channel: "email", status: "opted_out" })).status, 200);
  assert.equal((await sub({ topic: "payment.reminder", channel: "email" })).body.code, "consent_required");

  // Inactive contacts are never recipients.
  await sub({ topic: "statement.monthly", channel: "email" });
  await api.put(`${C()}/${c.id}`, { status: "inactive" });
  assert.deepEqual(await vendorsPublic.getRecipients(vendor.id, "statement.monthly", "email"), []);

  for (const body of [{ topic: "Bad Topic", channel: "email" }, { topic: "x.y", channel: "phone" }]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await sub(body)).status, 400, JSON.stringify(body));
  }
});

test("timestamps round-trip unchanged: consentAt is stored in the connection's zone; database-clock times read back as now", async () => {
  const c = (await api.post(C(), { name: "Time Person", whatsapp: "+1 305 555 0144" })).body.contact;
  const known = "2026-11-15T10:00:00.000Z";
  const res = await api.put(`${C()}/${c.id}/subscriptions`, { topic: "payment.reminder", channel: "whatsapp", consentSource: "Signed form", consentAt: known });
  assert.equal(res.status, 200);
  assert.equal(res.body.contact.subscriptions[0].consentAt, known, "read back through the API unchanged");
  const [[raw]] = await db.sequelize.query("SELECT DATE_FORMAT(consentAt, '%Y-%m-%d %H:%i:%s') AS storedAt FROM vendorContactSubscriptions WHERE contactId = :id", { replacements: { id: c.id } });
  assert.equal(raw.storedAt, "2026-11-15 06:00:00", "stored as the models store it: the connection's -04:00 zone");
  assert.equal((await vendorsPublic.getRecipients(vendor.id, "payment.reminder", "whatsapp"))[0].consentAt, known);

  // An opt-out keeps the consent record and stamps the database clock.
  const out = await api.put(`${C()}/${c.id}/subscriptions`, { topic: "payment.reminder", channel: "whatsapp", status: "opted_out" });
  const sub = out.body.contact.subscriptions[0];
  assert.equal(sub.consentAt, known);
  assert.ok(Math.abs(Date.parse(sub.optedOutAt) - Date.now()) < 120000, `optedOutAt ${sub.optedOutAt} is now`);
  const off = await api.post(`${h.V}/${vendor.id}/deactivate`, { reason: "time check reason" });
  assert.ok(Math.abs(Date.parse(off.body.vendor.deactivatedAt) - Date.now()) < 120000, `deactivatedAt ${off.body.vendor.deactivatedAt} is now`);
});

test("a contact without an address for the channel can't subscribe to it", async () => {
  const c = (await api.post(C(), { name: "No Email Person" })).body.contact;
  const res = await api.put(`${C()}/${c.id}/subscriptions`, { topic: "payment.reminder", channel: "email" });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "no_address");
});

test("contacts of another vendor are not reachable through this vendor", async () => {
  const other = (await api.post(h.V, { name: "Other Contact Vendor" })).body.vendor;
  const theirs = (await api.post(`${h.V}/${other.id}/contacts`, { name: "Their Person" })).body.contact;
  assert.equal((await api.put(`${C()}/${theirs.id}`, { name: "Hijack" })).status, 404);
  assert.equal((await api.put(`${h.V}/${vendor.id}`, { billingContactId: theirs.id, expectedUpdatedAt: vendor.updatedAt })).body.code, "invalid_contact");
  const mine = (await api.post(C(), { name: "Billing Person" })).body.contact;
  const ok = await api.put(`${h.V}/${vendor.id}`, { billingContactId: mine.id, remittanceContactId: mine.id, expectedUpdatedAt: vendor.updatedAt });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.vendor.billingContactId, mine.id);
});

test("addresses: many per vendor; one active default per type; setting a new default unsets the old one in the same transaction", async () => {
  const add = (body) => api.post(ADDR(), body);
  const hq = (await add({ addressType: "corporate", line1: "1 Harbor Way", city: "Miami", region: "FL", postalCode: "33101", isDefault: true })).body.address;
  const wh1 = (await add({ addressType: "warehouse", line1: "100 Dock St", isDefault: true })).body.address;
  const wh2 = await add({ addressType: "warehouse", line1: "200 Dock St", isDefault: true, countryCode: "us" });
  assert.equal(wh2.status, 201);
  assert.equal(wh2.body.address.countryCode, "US");

  const list = (await api.get(ADDR())).body;
  assert.equal(list.length, 3);
  const defaults = list.filter((a) => a.isDefault);
  assert.deepEqual(defaults.map((a) => a.id).sort((x, y) => x - y), [hq.id, wh2.body.address.id].sort((x, y) => x - y));
  assert.equal(list.find((a) => a.id === wh1.id).isDefault, false);

  // The database itself refuses two active defaults of one type.
  await assert.rejects(db.sequelize.query("UPDATE vendorAddresses SET isDefault = 1 WHERE id = :id", { replacements: { id: wh1.id } }), (e) => e.parent?.code === "ER_DUP_ENTRY");

  // Back to the first warehouse through the service: allowed, the other one is unset.
  const back = await api.put(`${ADDR()}/${wh1.id}`, { isDefault: true });
  assert.equal(back.status, 200);
  assert.equal(back.body.address.isDefault, true);
  assert.equal((await api.get(ADDR())).body.find((a) => a.id === wh2.body.address.id).isDefault, false);

  // Deactivating the default unsets it; an inactive address can't be made default.
  const off = await api.put(`${ADDR()}/${wh1.id}`, { status: "inactive" });
  assert.equal(off.body.address.isDefault, false);
  assert.equal((await api.put(`${ADDR()}/${wh1.id}`, { isDefault: true })).status, 400);

  for (const body of [{ line1: "no type" }, { addressType: "mars_base", line1: "x" }, { addressType: "billing" }, { addressType: "billing", line1: "x", countryCode: "USA" }]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await add(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM purchasingEvents WHERE entityType = 'vendor_address'"), 5);
});
