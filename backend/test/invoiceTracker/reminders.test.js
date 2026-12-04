"use strict";

// Characterization tests: the daily payment reminder sweep as it works TODAY. Emails are dropped by the
// side-effect guard; the service still believes they were sent, which is what we measure here.
// Production evidence: 2,801 reminder logs in the Nov 30 copy. The job is scheduled when its file is
// loaded (index.js:10), so the commented reference at index.js:262 does not turn it off.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { createUser } = require("../support/fixtures");
const { utcDate } = require("./helpers");

let db;
let reminders;
let admin;

before(async () => {
  process.env.INVOICE_TRACKER_REMINDER_EMAILS = "owner@example.test, accounts@example.test";
  process.env.SMTP_USER = "test-sender@example.test";
  process.env.SMTP_PASS = "not-a-real-password";
  await prepareDatabase();
  db = loadModels();
  reminders = require("../../Services/InvoiceTrackerPaymentReminderService");
});

beforeEach(async () => {
  await reset();
  admin = await createUser(db, { role: "admin" });
});

after(async () => {
  await db.sequelize.close();
});

const invoice = (overrides) =>
  db.InvoiceTrackerInvoice.create({
    vendorName: "Cedar Bay Wholesale",
    invoiceNumber: `CBW-${Math.floor(Math.random() * 1e9)}`,
    orderDate: "2026-10-01",
    createdBy: admin.user.id,
    ...overrides,
  });

test("which invoices get a reminder: credit or partial, not archived, at 30/7/3/2/1/0 days and every day once overdue", async () => {
  const due7 = await invoice({ paymentStatus: "credit", paymentDueBy: utcDate(7) });
  await invoice({ paymentStatus: "credit", paymentDueBy: utcDate(5) }); // not a checkpoint
  const overdue40 = await invoice({ paymentStatus: "partial", paymentDueBy: utcDate(-40), partialPaymentAmount: 10 });
  await invoice({ paymentStatus: "credit", paymentDueBy: utcDate(-3), isArchived: true, archivedAt: new Date() });
  await invoice({ paymentStatus: "paid", paymentDate: utcDate(-1) });
  await invoice({ paymentStatus: "unpaid" });

  const result = await reminders.runDailyReminderSweep();
  assert.equal(result.processedInvoices, 2);
  assert.equal(result.sentCount, 4); // 2 invoices × 2 recipients
  const logs = await db.InvoiceTrackerPaymentReminderLog.findAll({ raw: true });
  assert.deepEqual([...new Set(logs.map((l) => l.invoiceId))].sort(), [due7.id, overdue40.id].sort());
  // PINNED: overdue reminders repeat every day with no end (R1.3 caps them in a digest).
  assert.ok(logs.some((l) => l.reminderType === "overdue_day_40"));
});

test("a second sweep on the same day sends nothing again", async () => {
  await invoice({ paymentStatus: "credit", paymentDueBy: utcDate(0) });
  const first = await reminders.runDailyReminderSweep();
  const second = await reminders.runDailyReminderSweep();
  assert.equal(first.sentCount, 2);
  assert.equal(second.sentCount, 0);
  assert.equal(second.skippedCount, 2);
});

test("no configured recipients: the sweep does nothing", async () => {
  await invoice({ paymentStatus: "credit", paymentDueBy: utcDate(0) });
  const saved = process.env.INVOICE_TRACKER_REMINDER_EMAILS;
  process.env.INVOICE_TRACKER_REMINDER_EMAILS = "";
  try {
    const result = await reminders.runDailyReminderSweep();
    assert.equal(result.processedInvoices, 0);
  } finally {
    process.env.INVOICE_TRACKER_REMINDER_EMAILS = saved;
  }
});
