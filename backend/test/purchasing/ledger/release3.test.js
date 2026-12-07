"use strict";

// Release 3: credits, refunds and holds (docs/purchasing/build/RELEASE-3.md). Through the real routes, in order:
//
// - Before the opening step: credits, refunds and holds are refused ("not open in Purchasing yet"); the opening is
//   blocked until the payment move has run, and by any credit, refund or hold that exists although nothing could
//   record it.
// - The opening step (scripts/purchasing/open-credits.js): dry run, approval and reason required, one audit row and
//   one event, forward only, a second run changes nothing. Nothing in the Invoice Tracker changes.
// - Decision R3-3 A: only admins (or someone granted the permission) record credits and refunds.
// - Decision R3-5 A: a refund is undone with a reason; its amount goes back to the credit it came from, the refund
//   stays in the history, the statement shows the undo and still ends at what is owed.
// - Decision R3-1 B: a credit applied to an invoice counts as paid in the Invoice Tracker, which says how much of it
//   is credit; the reminder email says it on the "Partial Payment Received" line.
// - Decision R3-2 B: no automatic reminder while everything still owed is on hold; with part on hold the email says
//   "On hold: ... Pay now: ..."; after the release reminders go out again.
// Emails are captured, never sent. Every name and amount is invented.

require("../../support/env");
const { test, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const { createUser } = require("../../support/fixtures");
const schemaGuard = require("../../../core/schema/schemaGuard");
const PermissionService = require("../../../Services/PermissionService");
const { mountInvoiceTracker, baseInvoice, setupWorld, utcDate } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createCreditsOpening, createLedger } = require("../../../modules/purchasing/ledger/public");
const creditsOpening = require("../../../modules/purchasing/ledger/creditsOpening");
const openCreditsScript = require("../../../scripts/purchasing/open-credits");
const { todayNY } = require("../../../modules/purchasing/ledger/dates");
const { rid, one, count } = require("./support/fixtures");

let db;
let sequelize;
let it;
let api;
let world;
let clerk; // payments view + record, credits record (no payments-reverse)
let viewer; // payments view + record only
let invoiceId;
let vendorId;
let creditId;
let firstRefundId;
let EmailService;
let reminders;
const emails = [];

const itCall = (method, path, body) => it.request(method, `/invoice-tracker${path}`, { token: world.admin.token, body });
const call = (who, method, path, body) => api.request(method, `/api/purchasing${path}`, { token: who.token, body });
const jsonOf = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const txn = (id) => one(sequelize, "SELECT status, statusReason, amount, appliedAmount, refundedAmount FROM vendorTransactions WHERE id = :id", { id });
const owner = async () => (await one(sequelize, "SELECT owner, stage, approvalRef FROM purchasingAuthority WHERE writeType = 'credits.refunds_holds'")).owner;
const grant = async (user, keys) => {
  await sequelize.query(
    "INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) SELECT :userId, id, 1, NOW(), NOW() FROM Permissions WHERE `key` IN (:keys)",
    { replacements: { userId: user.user.id, keys } }
  );
  PermissionService.clearUserCache(user.user.id);
};

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  clerk = await createUser(db, { role: "listing" });
  viewer = await createUser(db, { role: "listing" });
  await grant(clerk, ["payments.view", "payments.record", "credits.record"]);
  await grant(viewer, ["payments.view", "payments.record"]);
  PermissionService.clearUserCache(world.admin.user.id);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'reports')");

  // In the Invoice Tracker before the move: $1,000, $200 paid with the invoice, due in 20 days.
  const created = await itCall(
    "POST",
    "",
    baseInvoice({
      vendorName: "Credit Test Supply",
      invoiceNumber: "CRT-4001",
      items: [{ sku: "TST-ROSE-100", quantity: 10, unitPrice: 100 }],
      paymentStatus: "partial",
      paymentDueBy: utcDate(20),
      partialPaymentAmount: 200,
    })
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  invoiceId = created.body.id;
  vendorId = (await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId })).vendorId;

  EmailService = require("../../../Services/EmailService");
  reminders = require("../../../Services/InvoiceTrackerPaymentReminderService");
  mock.method(EmailService, "sendEmail", async (message) => {
    emails.push(message);
    return true;
  });
  process.env.INVOICE_TRACKER_REMINDER_EMAILS = "buyer@example.test";
});

after(async () => {
  mock.restoreAll();
  await it.close();
  await api.close();
  await sequelize.close();
});

test("before the opening: credits, refunds and holds are refused, and the opening waits for the payment move", async () => {
  assert.equal(await owner(), "none");
  const credit = await call(world.admin, "POST", "/credits", { requestId: rid("c0"), vendorId, amountCents: 50000, categoryCode: "damaged_goods" });
  assert.equal(credit.status, 409, JSON.stringify(credit.body));
  assert.equal(credit.body.code, "not_moved_to_purchasing");
  assert.match(credit.body.error, /Credits, refunds and holds are not open in Purchasing yet/);
  const hold = await call(world.admin, "POST", "/holds", { requestId: rid("h0"), invoiceId, reason: "missing" });
  assert.equal(hold.status, 409, JSON.stringify(hold.body));

  const p = await createCreditsOpening({ sequelize }).plan();
  assert.equal(p.opened, false);
  assert.equal(p.paymentsMoved, false);
  assert.ok(p.blockers.some((b) => /payment move hasn't run/.test(b)), JSON.stringify(p.blockers));
  await assert.rejects(createCreditsOpening({ sequelize }).apply({ approvalRef: "TEST-R3", reason: "open credits in tests" }), (e) => e.code === "opening_blocked");
  assert.equal(await owner(), "none");

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R3-MOVE", reason: "payment move for the Release 3 tests" });
  assert.equal(move.applied, true, JSON.stringify(move));
});

test("a credit that exists although nothing could record it blocks the opening", async () => {
  const transaction = await sequelize.transaction();
  try {
    const ledger = createLedger({ sequelize }).within(transaction);
    await ledger.recordCredit({ requestId: rid("sneak"), vendorId, amountCents: 1000, categoryCode: "other" }, { id: world.admin.user.id, role: "admin" });
    const p = await creditsOpening.plan(sequelize, { transaction });
    assert.ok(p.blockers.some((b) => /1 credit\(s\), 0 refund\(s\) and 0 hold\(s\) already exist/.test(b)), JSON.stringify(p.blockers));
  } finally {
    await transaction.rollback();
  }
});

test("the opening step: dry run, approval and reason required, forward only, nothing in the Invoice Tracker changes", async () => {
  const fieldsBefore = await one(sequelize, "SELECT paymentStatus, partialPaymentAmount, paymentDueBy FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId });
  const lines = [];
  const dry = await openCreditsScript.run({ argv: ["--dry-run"], sequelize, print: (l) => lines.push(l) });
  assert.equal(dry.exitCode, 0, lines.join("\n"));
  assert.match(lines.join("\n"), /Today credits\.refunds_holds is owned by "none" \(S0\)\. After: "service" \(S4\)\./);
  assert.match(lines.join("\n"), /Payment move done: yes/);
  assert.match(lines.join("\n"), /Already recorded: 0 credit\(s\), 0 refund\(s\), 0 hold\(s\)/);
  assert.match(lines.join("\n"), /Control checks: all \d+ pass/);
  assert.match(lines.join("\n"), /Nothing blocks the opening\./);
  assert.equal(await owner(), "none", "the dry run writes nothing");

  const noArgs = await openCreditsScript.run({ argv: ["--apply"], sequelize, print: () => {} });
  assert.equal(noArgs.exitCode, 2);
  await assert.rejects(createCreditsOpening({ sequelize }).apply({ approvalRef: "", reason: "no approval given" }), (e) => e.code === "approval_required");
  await assert.rejects(createCreditsOpening({ sequelize }).apply({ approvalRef: "TEST-R3", reason: "no" }), (e) => e.code === "reason_required");
  assert.equal(await owner(), "none");

  const out = [];
  const applied = await openCreditsScript.run({ argv: ["--apply", "--approval", "TEST-R3-OPEN", "--reason", "Release 3 tests open credits"], sequelize, print: (l) => out.push(l) });
  assert.equal(applied.exitCode, 0, out.join("\n"));
  assert.match(out.join("\n"), /Credits, refunds and holds are now open in Purchasing/);
  const row = await one(sequelize, "SELECT owner, stage, approvalRef FROM purchasingAuthority WHERE writeType = 'credits.refunds_holds'");
  assert.deepEqual(row, { owner: "service", stage: "S4", approvalRef: "TEST-R3-OPEN" });
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'authority' AND entityKey = 'credits.refunds_holds'"), 1);
  const ev = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'credits.opened'");
  assert.equal(jsonOf(ev.afterJson).approvalRef, "TEST-R3-OPEN");
  assert.equal(ev.reason, "Release 3 tests open credits");

  const again = [];
  const second = await openCreditsScript.run({ argv: ["--apply", "--approval", "TEST-R3-AGAIN", "--reason", "second run changes nothing"], sequelize, print: (l) => again.push(l) });
  assert.equal(second.exitCode, 0, again.join("\n"));
  assert.match(again.join("\n"), /already open\. Nothing was changed\./);
  assert.equal((await one(sequelize, "SELECT approvalRef FROM purchasingAuthority WHERE writeType = 'credits.refunds_holds'")).approvalRef, "TEST-R3-OPEN");
  assert.equal(await count(sequelize, "purchasingSettingsAudit", "entityType = 'authority' AND entityKey = 'credits.refunds_holds'"), 1);

  const verify = [];
  assert.equal((await openCreditsScript.run({ argv: ["--verify"], sequelize, print: (l) => verify.push(l) })).exitCode, 0, verify.join("\n"));
  assert.deepEqual(await one(sequelize, "SELECT paymentStatus, partialPaymentAmount, paymentDueBy FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId }), fieldsBefore);
});

test("R3-3: without the credits permission a refund is refused; an admin records a $500 credit and a $350 refund", async () => {
  const credit = await call(world.admin, "POST", "/credits", { requestId: rid("c1"), vendorId, amountCents: 50000, categoryCode: "damaged_goods", memoNumber: "CM-77" });
  assert.equal(credit.status, 201, JSON.stringify(credit.body));
  creditId = credit.body.transaction.id;
  assert.equal(credit.body.transaction.unappliedCents, 50000);

  const denied = await call(viewer, "POST", "/refunds", { requestId: rid("r0"), refundOfId: creditId, amountCents: 35000, method: "check" });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.permission, "credits.record");

  const refund = await call(world.admin, "POST", "/refunds", { requestId: rid("r1"), refundOfId: creditId, amountCents: 35000, method: "check", reference: "check 5521" });
  assert.equal(refund.status, 201, JSON.stringify(refund.body));
  firstRefundId = refund.body.transaction.id;
  assert.equal(refund.body.source.unappliedCents, 15000);
});

test("R3-5: undoing a refund needs payments-reverse and a reason, and it can only be 'reversed'", async () => {
  const denied = await call(clerk, "POST", `/payments/${firstRefundId}/reverse`, { requestId: rid("u0"), reason: "typed the wrong amount" });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.permission, "payments.reverse");
  const short = await call(world.admin, "POST", `/payments/${firstRefundId}/reverse`, { requestId: rid("u1"), reason: "x" });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  const failed = await call(world.admin, "POST", `/payments/${firstRefundId}/reverse`, { requestId: rid("u2"), reason: "check bounced", mode: "failed" });
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.code, "bad_mode");
  assert.equal((await txn(firstRefundId)).status, "posted");
});

test("R3-5: the refund is undone; its $350 goes back to the credit; the history and the statement show it", async () => {
  const requestId = rid("undo");
  const body = { requestId, reason: "Typed $350, the vendor sent $300" };
  const res = await call(world.admin, "POST", `/payments/${firstRefundId}/reverse`, body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.source.unappliedCents, 50000);
  assert.deepEqual(
    { status: (await txn(firstRefundId)).status, reason: (await txn(firstRefundId)).statusReason },
    { status: "reversed", reason: "Typed $350, the vendor sent $300" }
  );
  const c = await txn(creditId);
  assert.equal(c.refundedAmount, "0.00");

  // The same request again replays; a second undo is refused.
  const replay = await call(world.admin, "POST", `/payments/${firstRefundId}/reverse`, body);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  const twice = await call(world.admin, "POST", `/payments/${firstRefundId}/reverse`, { requestId: rid("undo2"), reason: "again" });
  assert.equal(twice.status, 409, JSON.stringify(twice.body));
  assert.equal(twice.body.code, "not_posted");

  const ev = await one(sequelize, "SELECT afterJson, reason FROM purchasingEvents WHERE action = 'refund.reversed' AND entityId = :id", { id: String(firstRefundId) });
  const evAfter = jsonOf(ev.afterJson);
  assert.equal(evAfter.sourceUnappliedCents, 50000);
  assert.ok(evAfter.refundOf, "the event names the credit it went back to");

  // The right refund, then part of the credit on the invoice.
  const right = await call(world.admin, "POST", "/refunds", { requestId: rid("r2"), refundOfId: creditId, amountCents: 30000, method: "check", reference: "check 5530" });
  assert.equal(right.status, 201, JSON.stringify(right.body));
  assert.equal(right.body.source.unappliedCents, 20000);
  const applied = await call(world.admin, "POST", `/payments/${creditId}/allocations`, { requestId: rid("a1"), allocations: [{ invoiceId, amountCents: 10000 }] });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));

  // Pages: the credit lists both refunds (one undone); the refund names its credit.
  const creditPage = (await call(world.admin, "GET", `/payments/${creditId}`)).body;
  assert.deepEqual(
    creditPage.refunds.map((r) => [r.amountCents, r.status]),
    [
      [35000, "reversed"],
      [30000, "posted"],
    ]
  );
  assert.equal(creditPage.refundedCents, 30000);
  assert.equal(creditPage.unappliedCents, 10000);
  const refundPage = (await call(world.admin, "GET", `/payments/${firstRefundId}`)).body;
  assert.equal(refundPage.refundOfNumber, creditPage.number);
  assert.equal(refundPage.status, "reversed");

  // Statement: $1,000 invoice − $200 paid − $500 credit + $350 refund − $350 undone + $300 refund = $600, which is
  // what is owed ($700 open) less the credit not used yet ($100).
  const stmt = (await call(world.admin, "GET", `/statements/vendors/${vendorId}`)).body;
  const undone = stmt.lines.find((l) => l.kind === "refund_reversed");
  assert.ok(undone, JSON.stringify(stmt.lines));
  assert.equal(undone.amountCents, -35000);
  assert.equal(undone.date, todayNY());
  assert.equal(stmt.closingBalanceCents, 60000);

  // A credit with a refund still on it can't be reversed (unchanged rule).
  const rev = await call(world.admin, "POST", `/payments/${creditId}/reverse`, { requestId: rid("rc"), reason: "try to reverse the credit" });
  assert.equal(rev.status, 409, JSON.stringify(rev.body));
  assert.equal(rev.body.code, "has_refunds");

  const controls = (await call(world.admin, "GET", "/reports/controls")).body;
  assert.equal(controls.ok, true, JSON.stringify(controls.checks.filter((x) => !x.ok)));
});

test("R3-1: the Invoice Tracker counts the credit as paid and says how much of it is credit", async () => {
  const inv = (await itCall("GET", `/${invoiceId}`)).body;
  assert.equal(inv.vendorCreditApplied, 100);
  assert.equal(inv.totalPaid, 300);
  assert.equal(inv.remainingBalance, 700);
  assert.equal(Number(inv.partialPaymentAmount), 300);
  assert.equal(inv.paymentStatus, "partial");
  const rows = inv.partialPayments.map((p) => [p.amount, Boolean(p.isVendorCredit)]);
  assert.deepEqual(rows, [
    [200, false],
    [100, true],
  ]);
});

test("R3-2 and R3-1: reminders say what is credit and what is on hold, and stop while everything is on hold", async () => {
  const send = (triggerSource) => reminders.sendReminderForInvoice(invoiceId, { triggerSource });
  const logs = () => count(sequelize, "invoiceTrackerPaymentReminderLogs", "invoiceId = :id", { id: invoiceId });

  // Everything still owed ($700) on hold: the automatic reminder isn't sent, and nothing is logged.
  const all = await call(world.admin, "POST", "/holds", { requestId: rid("h1"), invoiceId, reason: "missing", notes: "12 items missing" });
  assert.equal(all.status, 201, JSON.stringify(all.body));
  emails.length = 0;
  const logsBefore = await logs();
  const held = await send("automatic");
  assert.equal(held.onHold, true);
  assert.equal(held.sentCount, 0);
  assert.equal(emails.length, 0);
  assert.equal(await logs(), logsBefore);

  // Someone sends one by hand anyway: it goes, and says so.
  const manual = await send("manual");
  assert.equal(manual.sentCount, 1);
  assert.match(emails[0].text, /Partial Payment Received: \$300\.00 \(includes a \$100\.00 vendor credit; see Purchasing\)/);
  assert.match(emails[0].text, /On hold: \$700\.00 \(goods missing\)\. Pay now: \$0\.00\./);
  assert.match(emails[0].html, /On Hold<\/td><td style="padding:6px 0;">\$700\.00 \(goods missing\)\. Pay now: \$0\.00\./);
  assert.doesNotMatch(emails[0].text, /12 items missing/, "the hold's free-text notes stay in Purchasing");

  // Released, then $200 held for a price difference: the automatic reminder goes again, with the hold line.
  const released = await call(world.admin, "POST", `/holds/${all.body.hold.id}/release`, { requestId: rid("h2"), reason: "items arrived" });
  assert.equal(released.status, 200, JSON.stringify(released.body));
  const part = await call(world.admin, "POST", "/holds", { requestId: rid("h3"), invoiceId, reason: "price", amountCents: 20000 });
  assert.equal(part.status, 201, JSON.stringify(part.body));
  emails.length = 0;
  const auto = await send("automatic");
  assert.equal(auto.onHold, undefined);
  assert.equal(auto.sentCount, 1);
  assert.match(emails[0].text, /On hold: \$200\.00 \(price difference\)\. Pay now: \$500\.00\./);

  // Nothing on hold: no hold line, and the credit note stays.
  await call(world.admin, "POST", `/holds/${part.body.hold.id}/release`, { requestId: rid("h4"), reason: "price agreed" });
  emails.length = 0;
  await send("manual");
  assert.doesNotMatch(emails[0].text, /On hold/);
  assert.match(emails[0].text, /includes a \$100\.00 vendor credit/);
});

test("reminders fall back to the usual email when the ledger can't be read", async () => {
  reminders.setLedgerFactsReader(async () => {
    throw new Error("simulated outage");
  });
  try {
    emails.length = 0;
    const res = await reminders.sendReminderForInvoice(invoiceId, { triggerSource: "manual" });
    assert.equal(res.sentCount, 1);
    assert.match(emails[0].text, /Partial Payment Received: \$300\.00\n/);
    assert.doesNotMatch(emails[0].text, /vendor credit|On hold/);
  } finally {
    reminders.setLedgerFactsReader(null);
  }
});
