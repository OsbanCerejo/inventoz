"use strict";

// Release 2: the payment reminder emails keep working unchanged through the payment move. The daily sweep
// (Services/InvoiceTrackerPaymentReminderService.js) reads the Invoice Tracker's paymentStatus, paymentDueBy and
// partialPaymentAmount; after the move the ledger's projection writes those fields. So: run the real sweep on the
// same simulated days before the move and after it, and compare every reminder (which invoice, which reminder, which
// day, which recipient) and every email's text. The only invoices allowed to differ are the ones the move's dry run
// lists as changed; here that is one invoice with no due date whose vendor has terms in Purchasing (it gets a due date
// and starts getting reminders, as the dry run says). Emails are captured, never sent. Every name is invented.

require("../../support/env");
const { test, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const schemaGuard = require("../../../core/schema/schemaGuard");
const { mountInvoiceTracker, baseInvoice, setupWorld, utcDate } = require("../../invoiceTracker/helpers");
const { createPaymentMove, createLedger } = require("../../../modules/purchasing/ledger/public");
const { one, rid, ADMIN, addTermsAgreement } = require("./support/fixtures");

let db;
let sequelize;
let it;
let world;
let reminders;
let EmailService;
let realSend;
const ids = {};
let dryRun;

// The sweep runs at 9 AM New York time; these are the days after today (UTC, as the sweep counts them) it is run on.
// They cover every checkpoint of every invoice below: 30, 7, 3, 2, 1 and 0 days before, and overdue.
const DAYS = [0, 1, 2, 3, 4, 5, 6, 7, 10, 23, 27, 28, 29, 30, 31];
const dayMs = (k) => {
  const [y, m, d] = utcDate(k).split("-").map(Number);
  return Date.UTC(y, m - 1, d, 14, 0, 0); // 9 or 10 AM in New York
};

const itCall = (method, p, body) => it.request(method, `/invoice-tracker${p}`, { token: world.admin.token, body });
const create = async (form) => {
  const res = await itCall("POST", "", baseInvoice({ vendorName: "Reminder Test Supply", orderDate: "2026-11-02", ...form }));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.id;
};

/** Runs the real sweep on each simulated day; returns every reminder log and every captured email, by day. */
const sweepAll = async () => {
  await sequelize.query("DELETE FROM invoiceTrackerPaymentReminderLogs");
  const emails = [];
  EmailService.sendEmail = async (m) => {
    emails.push({ day: new Date().toISOString().slice(0, 10), to: m.to, subject: m.subject, text: m.text, html: m.html });
    return true;
  };
  const results = [];
  try {
    for (const k of DAYS) {
      mock.timers.enable({ apis: ["Date"], now: dayMs(k) });
      try {
        results.push({ day: utcDate(k), ...(await reminders.runDailyReminderSweep()) });
      } finally {
        mock.timers.reset();
      }
    }
  } finally {
    EmailService.sendEmail = realSend;
  }
  const [logs] = await sequelize.query(
    `SELECT i.invoiceNumber, l.recipientEmail, l.reminderType, DATE_FORMAT(l.triggerDate, '%Y-%m-%d') AS triggerDate, l.daysOffset, l.triggerSource, l.status
       FROM invoiceTrackerPaymentReminderLogs l JOIN invoiceTrackerInvoices i ON i.id = l.invoiceId
      ORDER BY l.triggerDate, i.invoiceNumber, l.recipientEmail`
  );
  return { results, logs, emails: emails.sort((a, b) => `${a.day}${a.subject}${a.to}`.localeCompare(`${b.day}${b.subject}${b.to}`)) };
};

let beforeMove;
let afterMove;

before(async () => {
  process.env.INVOICE_TRACKER_REMINDER_EMAILS = "owner@example.test, accounts@example.test";
  process.env.SMTP_USER = "test-sender@example.test";
  process.env.SMTP_PASS = "not-a-real-password";
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  world = await setupWorld(db);
  reminders = require("../../../Services/InvoiceTrackerPaymentReminderService");
  EmailService = require("../../../Services/EmailService");
  realSend = EmailService.sendEmail;

  const rose = (quantity) => [{ sku: "TST-ROSE-100", quantity, unitPrice: 10 }];
  ids.due30 = await create({ invoiceNumber: "RM-01-DUE30", items: rose(10), paymentStatus: "credit", paymentDueBy: utcDate(30) });
  ids.due7 = await create({ invoiceNumber: "RM-02-DUE7", items: rose(20), paymentStatus: "credit", paymentDueBy: utcDate(7) });
  ids.due5 = await create({ invoiceNumber: "RM-03-DUE5", items: rose(30), paymentStatus: "credit", paymentDueBy: utcDate(5) });
  ids.dueToday = await create({ invoiceNumber: "RM-04-TODAY", items: rose(40), paymentStatus: "credit", paymentDueBy: utcDate(0) });
  ids.overdue = await create({ invoiceNumber: "RM-05-OVERDUE", items: rose(50), paymentStatus: "credit", paymentDueBy: utcDate(-1) });
  ids.partial = await create({ invoiceNumber: "RM-06-PARTIAL", items: rose(30), paymentStatus: "partial", paymentDueBy: utcDate(3), partialPaymentAmount: 100 });
  ids.partialLate = await create({ invoiceNumber: "RM-07-PARTIAL-LATE", items: rose(25), paymentStatus: "partial", paymentDueBy: utcDate(-10), partialPaymentAmount: 40.5 });
  ids.paid = await create({ invoiceNumber: "RM-08-PAID", items: rose(10), paymentStatus: "paid", paymentDate: utcDate(-2) });
  ids.unpaid = await create({ invoiceNumber: "RM-09-UNPAID", items: rose(10), paymentStatus: "unpaid" });
  ids.archived = await create({ invoiceNumber: "RM-10-ARCHIVED", items: rose(10), paymentStatus: "credit", paymentDueBy: utcDate(1) });
  await sequelize.query("UPDATE invoiceTrackerInvoices SET isArchived = 1, archivedAt = NOW() WHERE id = :id", { replacements: { id: ids.archived } });
  ids.zero = await create({ invoiceNumber: "RM-11-ZERO", items: [], paymentStatus: "credit", paymentDueBy: utcDate(2) });

  // A vendor with net-30 terms in Purchasing: no due date gets one from the terms at the move. A typed due date the
  // terms don't give needs a person's choice before the move (decision R2-4); here they keep the typed date.
  const termsVendor = (form) => create({ vendorName: "Terms Test Supply", ...form });
  ids.typed = await termsVendor({ invoiceNumber: "RM-12-TYPED", items: rose(10), paymentStatus: "credit", paymentDueBy: utcDate(4) });
  ids.fromTerms = await termsVendor({ invoiceNumber: "RM-13-FROM-TERMS", orderDate: utcDate(-23), items: rose(10), paymentStatus: "unpaid" });
  const { vendorId } = await one(sequelize, "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: ids.typed });
  await addTermsAgreement(sequelize, vendorId, { schemaVersion: 1, type: "net", netDays: 30, basis: "invoice_date" });
  await createLedger({ sequelize }).captureTerms({ requestId: rid("keep-typed"), invoiceId: ids.typed, dueDateChoice: "typed" }, ADMIN);
});

after(async () => {
  if (realSend) EmailService.sendEmail = realSend;
  await it.close();
  await sequelize.close();
});

test("before the move: the sweep runs on each simulated day and sends what it sends today", async () => {
  beforeMove = await sweepAll();
  const got = new Set(beforeMove.logs.map((l) => l.invoiceNumber));
  // Credit and partial invoices with a due date, not archived, including the $0 one (as today).
  assert.deepEqual([...got].sort(), ["RM-01-DUE30", "RM-02-DUE7", "RM-03-DUE5", "RM-04-TODAY", "RM-05-OVERDUE", "RM-06-PARTIAL", "RM-07-PARTIAL-LATE", "RM-11-ZERO", "RM-12-TYPED"]);
  assert.ok(beforeMove.logs.every((l) => l.status === "sent" && l.triggerSource === "automatic"));
  // Sanity: the checkpoints land on the expected days.
  const on = (inv, type) => beforeMove.logs.filter((l) => l.invoiceNumber === inv && l.reminderType === type).map((l) => l.triggerDate);
  assert.deepEqual([...new Set(on("RM-01-DUE30", "due_30"))], [utcDate(0)]);
  assert.deepEqual([...new Set(on("RM-01-DUE30", "due_7"))], [utcDate(23)]);
  assert.deepEqual([...new Set(on("RM-03-DUE5", "due_3"))], [utcDate(2)]);
  assert.deepEqual([...new Set(on("RM-06-PARTIAL", "due_today"))], [utcDate(3)]);
  assert.equal(beforeMove.emails.length, beforeMove.logs.length);
  assert.ok(beforeMove.emails.some((e) => e.subject.startsWith("Due in 3 days: Invoice RM-06-PARTIAL") && e.text.includes("Partial Payment Received: $100.00")));
});

test("the move's dry run lists exactly one invoice as changed: the one that gets its due date from the vendor's terms", async () => {
  dryRun = await createPaymentMove({ sequelize }).plan();
  const changed = dryRun.items.filter((i) => i.changes.length);
  assert.deepEqual(
    changed.map((i) => [i.invoiceNumber, i.schedule.source, i.before.paymentStatus, i.expected.paymentStatus, i.expected.paymentDueBy]),
    [["RM-13-FROM-TERMS", "vendor_default", "unpaid", "credit", utcDate(7)]]
  );
  const result = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R2-REMINDERS", reason: "reminders before and after the move" });
  assert.equal(result.applied, true, JSON.stringify(result));
});

test("after the move: the same reminders on the same days, to the same people, with the same text, except the listed invoice", async () => {
  afterMove = await sweepAll();
  const listed = new Set(dryRun.items.filter((i) => i.changes.length).map((i) => i.invoiceNumber));
  const keep = (list) => list.filter((x) => !listed.has(x.invoiceNumber) && ![...listed].some((n) => x.subject && x.subject.includes(`Invoice ${n} `)));
  assert.deepEqual(keep(afterMove.logs), beforeMove.logs);
  assert.deepEqual(
    afterMove.emails.filter((e) => ![...listed].some((n) => e.subject.includes(`Invoice ${n} `))),
    beforeMove.emails
  );
  assert.deepEqual(
    afterMove.results.map((r) => r.day),
    beforeMove.results.map((r) => r.day)
  );
});

test("the listed invoice now gets the reminders of its new due date (30 days after its order date), as the dry run said", async () => {
  const mine = afterMove.logs.filter((l) => l.invoiceNumber === "RM-13-FROM-TERMS");
  const byType = [...new Set(mine.map((l) => `${l.reminderType} ${l.triggerDate}`))];
  assert.deepEqual(byType, [
    `due_7 ${utcDate(0)}`,
    `due_3 ${utcDate(4)}`,
    `due_2 ${utcDate(5)}`,
    `due_1 ${utcDate(6)}`,
    `due_today ${utcDate(7)}`,
    `overdue_day_3 ${utcDate(10)}`,
    `overdue_day_16 ${utcDate(23)}`,
    `overdue_day_20 ${utcDate(27)}`,
    `overdue_day_21 ${utcDate(28)}`,
    `overdue_day_22 ${utcDate(29)}`,
    `overdue_day_23 ${utcDate(30)}`,
    `overdue_day_24 ${utcDate(31)}`,
  ]);
  const email = afterMove.emails.find((e) => e.subject === "Due in 7 days: Invoice RM-13-FROM-TERMS (Terms Test Supply)");
  assert.ok(email, "the first reminder of the listed invoice");
  assert.ok(email.text.includes(`Payment Due By: ${utcDate(7)}`) && email.text.includes("Payment Status: credit"), email.text);
});
