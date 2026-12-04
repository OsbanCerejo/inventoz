"use strict";

// Banking and tax ids: AES-256-GCM at rest, masking, the vendor_banking capability, permissions, maker-checker
// approval (service and database), verification, deactivation, audited reveals, 503 without a key, and proof
// that the fictional full numbers never reach logs, events, audit rows, responses (other than reveal) or exports.

const crypto = require("crypto");

const KEY_V1 = crypto.randomBytes(32).toString("base64");
process.env.PURCHASING_ENCRYPTION_KEY = KEY_V1;

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const h = require("./helpers");
const cipher = require("../../../core/crypto/fieldCipher");

let db;
let app;
let maker;
let checker;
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
  process.env.PURCHASING_ENCRYPTION_KEY = KEY_V1;
  delete process.env.PURCHASING_ENCRYPTION_KEY_VERSION;
  delete process.env.PURCHASING_ENCRYPTION_PREVIOUS_KEYS;
  maker = await h.makeAdmin(db);
  checker = await h.makeAdmin(db);
  await h.setFlag(db, maker.user, "vendors", "write");
  await h.setFlag(db, maker.user, "vendor_banking", "write");
  api = h.client(app, maker);
  vendor = (await api.post(h.V, { name: "Banking Test Vendor" })).body.vendor;
});

after(async () => {
  await app.close();
  await db.sequelize.close();
});

const B = () => `${h.V}/${vendor.id}/bank-accounts`;
const US_ACCOUNT = { bankName: "Fictional National Bank", beneficiaryName: "Banking Test Vendor LLC", accountNumber: h.FAKE.accountNumber, routingNumber: h.FAKE.routingNumber, accountType: "checking", paymentMethods: ["ach", "wire"], intermediary: h.FAKE.intermediary, instructions: h.FAKE.instructions, isDefault: true };
const SECRETS = [h.FAKE.accountNumber, h.FAKE.routingNumber, h.FAKE.iban, h.FAKE.taxIdDigits, h.FAKE.taxId, "000555666777", "000999888777", "WEST12345698765432"];
const leaks = (text) => SECRETS.filter((s) => String(text).includes(s));

test("field cipher: AES-256-GCM round trip, random IV, key version stored, context bound, tampering detected", () => {
  const a = cipher.encrypt(h.FAKE.accountNumber, { context: "t.account" });
  const b = cipher.encrypt(h.FAKE.accountNumber, { context: "t.account" });
  assert.notDeepEqual(a.blob, b.blob, "a fresh IV per value");
  assert.equal(a.keyVersion, 1);
  assert.equal(cipher.keyVersionOf(a.blob), 1);
  assert.equal(a.blob.length, 1 + 2 + 12 + 16 + h.FAKE.accountNumber.length);
  assert.ok(!a.blob.toString("latin1").includes(h.FAKE.accountNumber));
  assert.equal(cipher.decrypt(a.blob, { context: "t.account" }), h.FAKE.accountNumber);
  assert.throws(() => cipher.decrypt(a.blob, { context: "t.routing" }), { code: "decryption_failed" });
  const tampered = Buffer.from(a.blob);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => cipher.decrypt(tampered, { context: "t.account" }), (e) => e.code === "decryption_failed" && !e.message.includes(h.FAKE.accountNumber));
  assert.equal(cipher.encrypt(null, { context: "x" }).blob, null);
  assert.equal(cipher.mask("6789"), "****6789");
  assert.equal(cipher.last4(h.FAKE.accountNumber), "6789");
});

test("field cipher: key rotation keeps old values readable; no key or a bad key → encryption_unavailable", () => {
  const old = cipher.encrypt("old-value-1234", { context: "t.x" }).blob;
  const v2 = crypto.randomBytes(32).toString("base64");
  const env2 = { PURCHASING_ENCRYPTION_KEY: v2, PURCHASING_ENCRYPTION_KEY_VERSION: "2", PURCHASING_ENCRYPTION_PREVIOUS_KEYS: `1:${KEY_V1}` };
  const fresh = cipher.encrypt("new-value-5678", { context: "t.x", env: env2 });
  assert.equal(fresh.keyVersion, 2);
  assert.equal(cipher.decrypt(old, { context: "t.x", env: env2 }), "old-value-1234");
  assert.equal(cipher.decrypt(fresh.blob, { context: "t.x", env: env2 }), "new-value-5678");
  assert.throws(() => cipher.decrypt(fresh.blob, { context: "t.x" }), { status: 503, code: "encryption_unavailable" }, "the v1-only server can't read v2");
  for (const env of [{}, { PURCHASING_ENCRYPTION_KEY: "short" }, { PURCHASING_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") }]) {
    assert.equal(cipher.isAvailable(env), false);
    assert.throws(() => cipher.encrypt("x", { context: "t.x", env }), (e) => e.status === 503 && e.code === "encryption_unavailable" && !e.message.includes(env.PURCHASING_ENCRYPTION_KEY || "@@"));
  }
});

test("a bank change is a request: encrypted at rest (ciphertext in the raw columns), shown masked", async () => {
  const res = await api.post(B(), US_ACCOUNT);
  assert.equal(res.status, 201);
  const acct = res.body.bankAccount;
  assert.equal(acct.status, "pending_approval");
  assert.equal(acct.verificationStatus, "unverified");
  assert.equal(acct.accountNumberMasked, "****6789");
  assert.equal(acct.routingNumberLast4, "0015");
  assert.equal(acct.hasIntermediary, true);
  assert.equal(acct.hasInstructions, true);
  assert.deepEqual(leaks(JSON.stringify(res.body)), []);

  const [[raw]] = await db.sequelize.query(
    "SELECT accountNumberEnc, routingNumberEnc, intermediaryEnc, instructionsEnc, HEX(accountNumberEnc) AS hexAccount, accountNumberLast4, routingNumberLast4, keyVersion FROM vendorBankAccounts WHERE id = :id",
    { replacements: { id: acct.id } }
  );
  for (const col of ["accountNumberEnc", "routingNumberEnc", "intermediaryEnc", "instructionsEnc"]) {
    assert.ok(Buffer.isBuffer(raw[col]), col);
    assert.deepEqual(leaks(raw[col].toString("latin1")), [], col);
  }
  assert.ok(!raw.hexAccount.includes(Buffer.from(h.FAKE.accountNumber).toString("hex").toUpperCase()));
  assert.equal(raw.accountNumberLast4, "6789");
  assert.equal(raw.keyVersion, 1);
  assert.equal(cipher.decrypt(raw.accountNumberEnc, { context: "vendorBankAccounts.accountNumber" }), h.FAKE.accountNumber);
  // Searching the whole table for the plaintext finds nothing.
  const [[plain]] = await db.sequelize.query(
    "SELECT COUNT(*) AS n FROM vendorBankAccounts WHERE CONCAT_WS('|', label, bankName, beneficiaryName, bankAddress, accountNumberLast4, routingNumberLast4, swiftBic, CAST(accountNumberEnc AS CHAR), CAST(routingNumberEnc AS CHAR)) LIKE :p",
    { replacements: { p: `%${h.FAKE.accountNumber}%` } }
  );
  assert.equal(plain.n, 0);

  for (const [body, field] of [
    [{ ...US_ACCOUNT, routingNumber: "011000016" }, "routingNumber"],
    [{ ...US_ACCOUNT, accountNumber: "12AB" }, "accountNumber"],
    [{ ...US_ACCOUNT, accountNumber: undefined, routingNumber: undefined }, "accountNumber"],
    [{ bankName: "Intl Bank", beneficiaryName: "X", iban: "GB82WEST12345698765433" }, "iban"],
    [{ ...US_ACCOUNT, swiftBic: "BAD" }, "swiftBic"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const bad = await api.post(B(), body);
    assert.equal(bad.status, 400, field);
    assert.equal(bad.body.field, field);
    assert.deepEqual(leaks(JSON.stringify(bad.body)), [], field);
  }
  const twice = await api.post(B(), US_ACCOUNT);
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, "duplicate_pending_request");
});

test("maker-checker: the requester can't approve; another approver activates; the database refuses it too", async () => {
  const acct = (await api.post(B(), US_ACCOUNT)).body.bankAccount;
  const self = await api.post(`${B()}/${acct.id}/approve`, {});
  assert.equal(self.status, 403);
  assert.equal(self.body.code, "same_user_approval");
  assert.equal((await api.get(B())).body[0].status, "pending_approval");

  await assert.rejects(
    db.sequelize.query("UPDATE vendorBankAccounts SET approvedBy = requestedBy, status = 'active' WHERE id = :id", { replacements: { id: acct.id } }),
    /vba_maker_checker/
  );

  const editorOnly = h.client(app, await h.makeUser(db, ["vendors.view", "vendorBanking.edit"]));
  assert.equal((await editorOnly.post(`${B()}/${acct.id}/approve`, {})).status, 403);

  const approver = await h.makeUser(db, ["vendors.view", "vendorBanking.approve"]);
  const ok = await h.client(app, approver).post(`${B()}/${acct.id}/approve`, { reason: "called vendor to confirm" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.bankAccount.status, "active");
  assert.equal(ok.body.bankAccount.approvedBy, approver.user.id);
  assert.equal(ok.body.bankAccount.isDefault, true);
  assert.equal((await api.post(`${B()}/${acct.id}/approve`, {})).body.code, "not_pending");

  const audit = (await db.sequelize.query("SELECT action, userId FROM vendorBankingAudit ORDER BY id"))[0];
  assert.deepEqual(audit.map((a) => a.action), ["request", "approve"]);
  assert.deepEqual(audit.map((a) => a.userId), [maker.user.id, approver.user.id]);

  // The list names who entered and who approved the details (names only; the numbers stay masked).
  const listed = (await h.client(app, approver).get(B())).body;
  const shown = (Array.isArray(listed) ? listed : listed.bankAccounts || listed.items).find((r) => r.id === acct.id);
  assert.equal(shown.requestedByName, maker.user.name);
  assert.equal(shown.approvedByName, approver.user.name);
});

test("approving a replacement supersedes the previous active default; history stays; first account becomes default", async () => {
  const first = (await api.post(B(), { ...US_ACCOUNT, isDefault: false })).body.bankAccount;
  const approved = await h.client(app, checker).post(`${B()}/${first.id}/approve`, {});
  assert.equal(approved.body.bankAccount.isDefault, true, "the only active account becomes the default");

  const replacement = (await api.post(B(), { bankName: "Second Fictional Bank", beneficiaryName: "Banking Test Vendor LLC", iban: h.FAKE.iban, swiftBic: "WESTGB2L", replacesId: first.id })).body.bankAccount;
  assert.equal(replacement.supersedesId, first.id);
  // Until approval the old account stays the active default.
  assert.equal((await api.get(B())).body.find((a) => a.id === first.id).status, "active");

  const res = await h.client(app, checker).post(`${B()}/${replacement.id}/approve`, {});
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.supersededIds, [first.id]);
  const list = (await api.get(B())).body;
  const old = list.find((a) => a.id === first.id);
  assert.equal(old.status, "superseded");
  assert.equal(old.isDefault, false);
  assert.ok(old.effectiveTo);
  const now = list.find((a) => a.id === replacement.id);
  assert.equal(now.status, "active");
  assert.equal(now.isDefault, true);
  assert.equal(now.ibanMasked, "****5432");
  // Replacing an account that is no longer active is refused.
  const stale = await api.post(B(), { ...US_ACCOUNT, accountNumber: "000111222333", replacesId: first.id });
  assert.equal(stale.status, 409);
});

test("reject (reason), verify (method, date, by) and deactivate (reason)", async () => {
  const a = (await api.post(B(), US_ACCOUNT)).body.bankAccount;
  assert.equal((await h.client(app, checker).post(`${B()}/${a.id}/reject`, {})).status, 400);
  const rejected = await h.client(app, checker).post(`${B()}/${a.id}/reject`, { reason: "beneficiary name does not match W-9" });
  assert.equal(rejected.body.bankAccount.status, "rejected");
  assert.equal(rejected.body.bankAccount.rejectionReason, "beneficiary name does not match W-9");
  assert.equal((await h.client(app, checker).post(`${B()}/${a.id}/approve`, {})).body.code, "not_pending");

  const b = (await api.post(B(), { ...US_ACCOUNT, accountNumber: "000222333444" })).body.bankAccount;
  await h.client(app, checker).post(`${B()}/${b.id}/approve`, {});
  assert.equal((await h.client(app, checker).post(`${B()}/${b.id}/verify`, {})).status, 400);
  const verified = await h.client(app, checker).post(`${B()}/${b.id}/verify`, { method: "Call-back to number on file", verifiedOn: "2026-11-30" });
  assert.equal(verified.body.bankAccount.verificationStatus, "verified");
  assert.equal(verified.body.bankAccount.verifiedBy, checker.user.id);
  assert.equal(verified.body.bankAccount.verifiedOn, "2026-11-30");
  assert.equal((await h.client(app, checker).post(`${B()}/${b.id}/verify`, { method: "x", verifiedOn: "2099-01-01" })).status, 400);

  assert.equal((await api.post(`${B()}/${b.id}/deactivate`, {})).status, 400);
  const off = await api.post(`${B()}/${b.id}/deactivate`, { reason: "vendor closed this account" });
  assert.equal(off.body.bankAccount.status, "inactive");
  assert.equal(off.body.bankAccount.isDefault, false);
  const actions = (await db.sequelize.query("SELECT action FROM vendorBankingAudit ORDER BY id"))[0].map((r) => r.action);
  assert.deepEqual(actions, ["request", "reject", "request", "approve", "verify", "deactivate"]);
  await assert.rejects(db.sequelize.query("DELETE FROM vendorBankingAudit"), /append-only/);
});

test("reveal: vendorBanking.view and a reason; full values returned once; audited without the values", async () => {
  const a = (await api.post(B(), US_ACCOUNT)).body.bankAccount;
  const viewerOnly = h.client(app, await h.makeUser(db, ["vendors.view"]));
  assert.equal((await viewerOnly.get(B())).status, 200, "masked list needs only vendors.view");
  assert.equal((await viewerOnly.post(`${B()}/${a.id}/reveal`, { reason: "paying an invoice" })).status, 403);

  const banker = await h.makeUser(db, ["vendors.view", "vendorBanking.view"]);
  const noReason = await h.client(app, banker).post(`${B()}/${a.id}/reveal`, {});
  assert.equal(noReason.status, 400);
  const res = await h.client(app, banker).post(`${B()}/${a.id}/reveal`, { reason: "set up the wire in the bank portal" });
  assert.equal(res.status, 200);
  assert.equal(res.body.bankAccount.accountNumber, h.FAKE.accountNumber);
  assert.equal(res.body.bankAccount.routingNumber, h.FAKE.routingNumber);
  assert.equal(res.body.bankAccount.intermediary, h.FAKE.intermediary);
  assert.equal(res.body.bankAccount.instructions, h.FAKE.instructions);

  const [audit] = await db.sequelize.query("SELECT action, userId, reason FROM vendorBankingAudit WHERE action = 'reveal'");
  assert.deepEqual(audit, [{ action: "reveal", userId: banker.user.id, reason: "set up the wire in the bank portal" }]);
  const [events] = await db.sequelize.query("SELECT afterJson, reason FROM purchasingEvents WHERE action = 'vendor.bank_account_revealed'");
  assert.equal(events.length, 1);
  assert.deepEqual(leaks(JSON.stringify(events)), []);
});

test("unauthorized banking access: capability off hides everything (admins too); read-only capability refuses changes", async () => {
  const a = (await api.post(B(), US_ACCOUNT)).body.bankAccount;
  await h.setFlag(db, maker.user, "vendor_banking", "off");
  for (const [method, path] of [
    ["get", B()],
    ["post", B()],
    ["post", `${B()}/${a.id}/reveal`],
    ["post", `${B()}/${a.id}/approve`],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const res = await h.client(app, checker)[method](path, { ...US_ACCOUNT, reason: "trying while off" });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  await h.setFlag(db, maker.user, "vendor_banking", "read");
  assert.equal((await api.get(B())).status, 200);
  const write = await h.client(app, checker).post(`${B()}/${a.id}/approve`, {});
  assert.equal(write.status, 403);
  assert.equal(write.body.code, "area_read_only");
  // The capability "permitted" audience still needs each permission.
  await h.setFlag(db, maker.user, "vendor_banking", "write");
  const nobody = h.client(app, await h.makeUser(db));
  assert.equal((await nobody.get(B())).status, 403);
  assert.equal((await nobody.post(B(), US_ACCOUNT)).status, 403);
  // Turning the vendors area off also closes banking.
  await h.setFlag(db, maker.user, "vendors", "off");
  assert.equal((await api.get(B())).status, 404);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM vendorBankAccounts"), 1);
});

test("tax id: stored encrypted, last four shown, reveal needs vendorTax.view and a reason and is audited", async () => {
  const set = await api.put(`${h.V}/${vendor.id}/tax-id`, { taxId: h.FAKE.taxId, taxClassification: "llc" });
  assert.equal(set.status, 200);
  assert.equal(set.body.taxIdLast4, "4321");
  assert.deepEqual(leaks(JSON.stringify(set.body)), []);
  const [[raw]] = await db.sequelize.query("SELECT taxIdEncrypted, taxIdLast4 FROM invoiceTrackerVendors WHERE id = :id", { replacements: { id: vendor.id } });
  assert.ok(Buffer.isBuffer(raw.taxIdEncrypted));
  assert.deepEqual(leaks(raw.taxIdEncrypted.toString("latin1")), []);
  const detail = (await api.get(`${h.V}/${vendor.id}`)).body;
  assert.equal(detail.taxIdMasked, "*****4321");
  assert.equal(detail.hasTaxId, true);
  assert.deepEqual(leaks(JSON.stringify(detail)), []);

  const editor = h.client(app, await h.makeUser(db, ["vendors.view", "vendors.edit"]));
  assert.equal((await editor.post(`${h.V}/${vendor.id}/tax-id/reveal`, { reason: "1099 filing" })).status, 403);
  const taxViewer = await h.makeUser(db, ["vendorTax.view"]);
  assert.equal((await h.client(app, taxViewer).post(`${h.V}/${vendor.id}/tax-id/reveal`, {})).status, 400);
  const revealed = await h.client(app, taxViewer).post(`${h.V}/${vendor.id}/tax-id/reveal`, { reason: "1099 filing for 2026" });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.taxId, h.FAKE.taxIdDigits);
  const [events] = await db.sequelize.query("SELECT userId, reason, afterJson FROM purchasingEvents WHERE action = 'vendor.tax_id_revealed'");
  assert.equal(events.length, 1);
  assert.equal(events[0].userId, taxViewer.user.id);
  assert.equal(events[0].reason, "1099 filing for 2026");
  assert.deepEqual(leaks(JSON.stringify(events)), []);

  assert.equal((await api.put(`${h.V}/${vendor.id}/tax-id`, { taxId: "12" })).status, 400);
  const cleared = await api.put(`${h.V}/${vendor.id}/tax-id`, { taxId: null });
  assert.equal(cleared.body.hasTaxId, false);
  assert.equal((await api.post(`${h.V}/${vendor.id}/tax-id/reveal`, { reason: "after clearing it" })).body.code, "no_tax_id");
});

test("without a key every banking and tax-id endpoint answers 503 encryption_unavailable", async () => {
  const a = (await api.post(B(), US_ACCOUNT)).body.bankAccount;
  delete process.env.PURCHASING_ENCRYPTION_KEY;
  try {
    const calls = [
      ["get", B()],
      ["get", `${B()}/audit`],
      ["post", B(), US_ACCOUNT],
      ["post", `${B()}/${a.id}/approve`, {}],
      ["post", `${B()}/${a.id}/reject`, { reason: "no key test" }],
      ["post", `${B()}/${a.id}/verify`, { method: "call" }],
      ["post", `${B()}/${a.id}/deactivate`, { reason: "no key test" }],
      ["post", `${B()}/${a.id}/reveal`, { reason: "no key test" }],
      ["put", `${h.V}/${vendor.id}/tax-id`, { taxId: h.FAKE.taxId }],
      ["post", `${h.V}/${vendor.id}/tax-id/reveal`, { reason: "no key test" }],
    ];
    for (const [method, path, body] of calls) {
      // eslint-disable-next-line no-await-in-loop
      const res = await h.client(app, checker)[method](path, body);
      assert.equal(res.status, 503, `${method} ${path}`);
      assert.equal(res.body.code, "encryption_unavailable", `${method} ${path}`);
    }
    // The rest of the vendor master keeps working.
    assert.equal((await api.get(`${h.V}/${vendor.id}`)).status, 200);
  } finally {
    process.env.PURCHASING_ENCRYPTION_KEY = KEY_V1;
  }
  assert.equal((await api.get(B())).body[0].status, "pending_approval", "nothing changed while the key was missing");
});

test("no exposure: console output, events, audit rows, idempotency rows, responses (except reveal), activity and export never hold a full number", async () => {
  const captured = [];
  const methods = ["log", "info", "warn", "error", "debug", "trace"];
  const original = Object.fromEntries(methods.map((m) => [m, console[m]]));
  methods.forEach((m) => {
    console[m] = (...args) => captured.push(args.map((x) => (x instanceof Error ? `${x.message} ${x.stack} ${JSON.stringify(x)}` : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  });
  // SQL logging on as well (production's DATABASE_URL config leaves Sequelize's default console logging on):
  // only ciphertext and last fours ever reach a query.
  db.sequelize.options.logging = (sql) => captured.push(String(sql));
  const responses = [];
  const call = async (who, method, path, body) => {
    const res = await h.client(app, who)[method](path, body);
    responses.push({ path, body: res.body });
    return res;
  };
  try {
    const a = (await call(maker, "post", B(), US_ACCOUNT)).body.bankAccount;
    await call(maker, "post", B(), US_ACCOUNT); // duplicate pending: refused
    await call(maker, "post", B(), { ...US_ACCOUNT, routingNumber: "011000016" }); // invalid: refused
    await call(maker, "post", `${B()}/${a.id}/approve`, {}); // same user: refused
    await call(checker, "post", `${B()}/${a.id}/approve`, { reason: "confirmed by phone" });
    await call(checker, "post", `${B()}/${a.id}/verify`, { method: "Call-back" });
    const intl = (await call(maker, "post", B(), { bankName: "Intl Fictional Bank", beneficiaryName: "Banking Test Vendor Ltd", iban: h.FAKE.iban, swiftBic: "WESTGB2L", replacesId: a.id })).body.bankAccount;
    await call(checker, "post", `${B()}/${intl.id}/approve`, {});
    await call(maker, "put", `${h.V}/${vendor.id}/tax-id`, { taxId: h.FAKE.taxId });
    await call(maker, "put", `${h.V}/${vendor.id}/tax-id`, { taxId: `${h.FAKE.taxId}!!` });
    await call(maker, "get", B());
    await call(maker, "get", `${B()}/audit`);
    await call(maker, "get", `${h.V}/${vendor.id}`);
    await call(maker, "get", `${h.V}/${vendor.id}/activity?pageSize=200`);
    await call(maker, "post", `${B()}/${intl.id}/deactivate`, { reason: "closing for test" });
    const csv = await app.request("GET", `${h.V}/export.csv`, { token: maker.token });
    responses.push({ path: "export", body: csv.body });
    // A merge moves bank accounts; its preview and result are responses too.
    const target = (await call(maker, "post", h.V, { name: "Banking Merge Target" })).body.vendor;
    await call(maker, "get", `${h.V}/${vendor.id}/merge-preview?targetVendorId=${target.id}`);
    await call(maker, "post", `${h.V}/${vendor.id}/merge`, { targetVendorId: target.id, reason: "merge for exposure test" });
    // The reveal is the one place full values appear; it is checked, then left out of the scan.
    const revealed = await h.client(app, checker).post(`${h.V}/${target.id}/bank-accounts/${a.id}/reveal`, { reason: "exposure test reveal" });
    assert.equal(revealed.body.bankAccount.accountNumber, h.FAKE.accountNumber);
  } finally {
    db.sequelize.options.logging = false;
    methods.forEach((m) => {
      console[m] = original[m];
    });
  }
  assert.ok(captured.some((line) => line.includes("INSERT INTO vendorBankAccounts")), "SQL was captured");
  assert.deepEqual(leaks(captured.join("\n")), [], "console output and SQL log");
  for (const r of responses) assert.deepEqual(leaks(typeof r.body === "string" ? r.body : JSON.stringify(r.body)), [], r.path);
  const tables = {
    purchasingEvents: "SELECT CONCAT_WS('|', action, entityId, CAST(beforeJson AS CHAR), CAST(afterJson AS CHAR), reason) AS t FROM purchasingEvents",
    vendorBankingAudit: "SELECT CONCAT_WS('|', action, reason) AS t FROM vendorBankingAudit",
    purchasingRequests: "SELECT CONCAT_WS('|', command, payloadSha256, CAST(resultJson AS CHAR)) AS t FROM purchasingRequests",
    vendorBankAccounts: "SELECT CONCAT_WS('|', label, bankName, beneficiaryName, bankAddress, accountNumberLast4, routingNumberLast4, ibanLast4, swiftBic, rejectionReason, verificationMethod) AS t FROM vendorBankAccounts",
    invoiceTrackerVendors: "SELECT CONCAT_WS('|', name, legalName, notes, taxIdLast4, billingInstructions) AS t FROM invoiceTrackerVendors",
  };
  for (const [name, sql] of Object.entries(tables)) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await db.sequelize.query(sql);
    assert.deepEqual(leaks(rows.map((r) => r.t).join("\n")), [], name);
  }
  const [[eventCount]] = await db.sequelize.query("SELECT COUNT(*) AS n FROM purchasingEvents WHERE entityType = 'vendor_bank_account'");
  assert.ok(Number(eventCount.n) >= 6);
});
