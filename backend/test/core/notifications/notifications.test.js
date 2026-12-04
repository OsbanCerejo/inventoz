"use strict";

// Notifications core (core/notifications): outbox in the business transaction, dedupe, a SKIP LOCKED
// worker that sends each delivery once even with two workers, retry with backoff then failure, channels
// without a provider suppressed, payload refusal, and email through the side-effect guard.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Sequelize } = require("sequelize");
const env = require("../../support/env");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const {
  createNotificationService,
  createChannelRegistry,
  createDefaultRegistry,
  createInAppAdapter,
  findPayloadProblems,
} = require("../../../core/notifications");

let db;
let sequelize;
const quiet = { warn: () => {}, error: () => {}, log: () => {} };

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
});
beforeEach(() => reset());
after(() => sequelize.close());

const rows = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];
const deliveries = () => rows("SELECT id, messageId, channel, address, status, attempts, lastError, provider, sentAt, deliveredAt FROM notificationDeliveries ORDER BY id");
const count = async (table) => Number((await rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);

/** A counting adapter: records every send; optionally fails or waits. */
const fakeAdapter = ({ failTimes = 0, alwaysFail = false, delayMs = 0, status = "sent" } = {}) => {
  const calls = [];
  return {
    calls,
    async send({ delivery, message }) {
      calls.push({ id: delivery.id, attempts: delivery.attempts, topic: message.topic, payload: message.payload });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (alwaysFail || calls.filter((c) => c.id === delivery.id).length <= failTimes) throw new Error("provider unavailable");
      return { status, provider: "fake", providerMessageId: `fake-${delivery.id}` };
    },
  };
};

const message = (overrides = {}) => ({
  topic: "invoice.received",
  dedupeKey: `invoice.received:${Math.random().toString(36).slice(2)}`,
  entityType: "invoice",
  entityId: "42",
  templateKey: null,
  payload: { subject: "Invoice NFS-1001 received", invoiceNumber: "100045678", trackingNumber: "940010000000000000123", amountCents: 123456 },
  recipients: [
    { channel: "email", recipientType: "user", recipientId: "7", address: "buyer@example.test" },
    { channel: "in_app", recipientType: "user", recipientId: "7", address: "user:7" },
  ],
  ...overrides,
});

test("enqueue is part of the business transaction: it commits and rolls back with it", async () => {
  const service = createNotificationService({ sequelize, log: quiet });
  await assert.rejects(
    sequelize.transaction(async (t) => {
      await sequelize.query("INSERT INTO Logs (type, action, entityType, entityId, createdAt, updatedAt) VALUES ('t','a','e','1',NOW(),NOW())", { transaction: t });
      await service.enqueue(t, message());
      throw new Error("the business change fails");
    }),
    /business change fails/
  );
  assert.equal(await count("notificationMessages"), 0);
  assert.equal(await count("notificationDeliveries"), 0);
  assert.equal(await count("Logs"), 0);

  const result = await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "k-commit" })));
  assert.equal(result.created, true);
  assert.equal(result.deliveries, 2);
  assert.equal(await count("notificationMessages"), 1);
  assert.deepEqual((await deliveries()).map((d) => [d.channel, d.status, d.attempts]), [["email", "pending", 0], ["in_app", "pending", 0]]);

  await assert.rejects(service.enqueue(null, message()), /inside the business transaction/);
});

test("dedupe: a repeated dedupeKey is a no-op, also from two transactions at once", async () => {
  const service = createNotificationService({ sequelize, log: quiet });
  const first = await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "dup-1" })));
  const again = await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "dup-1", recipients: [{ channel: "sms", recipientType: "address", address: "+13055550100" }] })));
  assert.equal(again.created, false);
  assert.equal(again.messageId, first.messageId);
  assert.equal(await count("notificationMessages"), 1);
  assert.equal(await count("notificationDeliveries"), 2);

  // Same recipient twice in one message: one delivery.
  await sequelize.transaction((t) =>
    service.enqueue(t, message({ dedupeKey: "dup-2", recipients: [{ channel: "email", recipientType: "user", address: "a@example.test" }, { channel: "email", recipientType: "user", address: "A@example.test" }] }))
  );
  assert.equal(await count("notificationDeliveries"), 3);

  const parallel = await Promise.all(
    [1, 2, 3].map(() => sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "dup-race" }))))
  );
  assert.equal(parallel.filter((r) => r.created).length, 1);
  assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM notificationMessages WHERE dedupeKey = 'dup-race'"))[0].n), 1);
});

test("two workers in parallel send each delivery exactly once", async () => {
  const adapter = fakeAdapter({ delayMs: 5 });
  // A second, independent connection pool for the second worker.
  const other = new Sequelize(env.database, env.user, env.password, {
    host: env.host,
    port: env.port,
    dialect: "mysql",
    logging: false,
    timezone: sequelize.options.timezone,
  });
  try {
    await other.authenticate(); // connected before the race starts
    const registry = createChannelRegistry({ email: adapter, in_app: adapter });
    const a = createNotificationService({ sequelize, channels: registry, log: quiet });
    const b = createNotificationService({ sequelize: other, channels: registry, log: quiet });
    await sequelize.transaction(async (t) => {
      for (let i = 0; i < 30; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await a.enqueue(t, message({ dedupeKey: `bulk-${i}` }));
      }
    });
    const drain = async (service) => {
      let total = 0;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const r = await service.processDue({ limit: 7 });
        total += r.claimed;
        if (!r.claimed) return total;
      }
    };
    const [fromA, fromB] = await Promise.all([drain(a), drain(b)]);
    assert.equal(fromA + fromB, 60);
    assert.ok(fromA > 0 && fromB > 0, `both workers took a share (${fromA} / ${fromB})`);
  } finally {
    await other.close();
  }
  const ids = adapter.calls.map((c) => c.id);
  assert.equal(ids.length, 60);
  assert.equal(new Set(ids).size, 60, "no delivery was sent twice");
  const all = await deliveries();
  assert.ok(all.every((d) => d.status === "sent" && d.attempts === 1 && d.provider === "fake" && d.sentAt));
});

test("retry with backoff, then failed after the maximum attempts", async () => {
  const flaky = fakeAdapter({ failTimes: 1, status: "delivered" });
  const broken = fakeAdapter({ alwaysFail: true });
  const service = createNotificationService({
    sequelize,
    channels: createChannelRegistry({ email: broken, in_app: flaky }),
    maxAttempts: 3,
    backoffMs: (attempt) => attempt * 60 * 1000,
    log: quiet,
  });
  await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "retry-1" })));
  const t0 = Date.now();

  const run1 = await service.processDue({ now: new Date(t0) });
  assert.deepEqual([run1.claimed, run1.retried], [2, 2]);
  let [email, inApp] = await deliveries();
  assert.deepEqual([email.status, email.attempts, email.lastError], ["pending", 1, "provider unavailable"]);

  // Not due again until the backoff (1 minute after the first attempt) has passed.
  assert.equal((await service.processDue({ now: new Date(t0 + 30 * 1000) })).claimed, 0);

  const run2 = await service.processDue({ now: new Date(t0 + 61 * 1000) });
  assert.deepEqual([run2.claimed, run2.retried, run2.delivered], [2, 1, 1]);
  [email, inApp] = await deliveries();
  assert.deepEqual([inApp.status, inApp.attempts, inApp.lastError, Boolean(inApp.deliveredAt)], ["delivered", 2, null, true]);
  assert.deepEqual([email.status, email.attempts], ["pending", 2]);

  const run3 = await service.processDue({ now: new Date(t0 + 61 * 1000 + 121 * 1000) });
  assert.equal(run3.failed, 1);
  [email] = await deliveries();
  assert.deepEqual([email.status, email.attempts, email.lastError], ["failed", 3, "provider unavailable"]);
  assert.equal((await service.processDue({ now: new Date(t0 + 24 * 3600 * 1000) })).claimed, 0, "failed is final");
  assert.equal(broken.calls.length, 3);
});

test("WhatsApp and SMS have no provider: suppressed, never sent; registering an adapter is all a provider needs", async () => {
  const sent = fakeAdapter();
  const registry = createChannelRegistry({ email: sent, in_app: createInAppAdapter() });
  const service = createNotificationService({ sequelize, channels: registry, log: quiet });
  await sequelize.transaction((t) =>
    service.enqueue(
      t,
      message({
        dedupeKey: "channels-1",
        recipients: [
          { channel: "whatsapp", recipientType: "vendor_contact", recipientId: "3", address: "+13055550100" },
          { channel: "sms", recipientType: "vendor_contact", recipientId: "3", address: "+13055550100" },
          { channel: "email", recipientType: "vendor_contact", recipientId: "3", address: "ap@vendor.example.test" },
        ],
      })
    )
  );
  const run = await service.processDue();
  assert.deepEqual([run.suppressed, run.sent], [2, 1]);
  const byChannel = Object.fromEntries((await deliveries()).map((d) => [d.channel, d]));
  assert.deepEqual([byChannel.whatsapp.status, byChannel.whatsapp.lastError, byChannel.whatsapp.attempts], ["suppressed", "channel not configured", 0]);
  assert.deepEqual([byChannel.sms.status, byChannel.sms.lastError], ["suppressed", "channel not configured"]);
  assert.equal(byChannel.email.status, "sent");
  assert.equal(sent.calls.length, 1);

  // Later: an SMS provider is one adapter.
  const sms = fakeAdapter();
  registry.register("sms", sms);
  await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "channels-2", recipients: [{ channel: "sms", recipientType: "address", address: "+13055550100" }] })));
  assert.equal((await service.processDue()).sent, 1);
  assert.equal(sms.calls.length, 1);
});

test("payloads with bank, account, routing, IBAN, password or token data are refused, and the error never repeats them", async () => {
  const service = createNotificationService({ sequelize, log: quiet });
  const refused = [
    { bankAccountNumber: "000123456789" },
    { routing: "011000015" },
    { details: { iban: "GB82WEST12345698765432" } },
    { note: "Please pay account no. 000123456789" },
    { note: "Wire to GB82 WEST 1234 5698 7654 32 today" },
    { note: "routing 011000015" },
    { reference: "000123456789", memo: "000123456789" },
    { contact: { password: "hunter2-not-real" } },
    { text: "login with token=abc123def456" },
    { header: "Bearer abcdefghijklmnopqrstuvwxyz012345" },
    { link: "https://x.test/?t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVl" },
    { list: [{ apiKey: "k" }] },
    { amount: 123456789012 },
  ];
  for (const payload of refused) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      sequelize.transaction((t) => service.enqueue(t, message({ payload }))),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, "sensitive_payload");
        assert.ok(!/000123456789|011000015|GB82|hunter2|abc123def456|abcdefghijklmnop|eyJhbGci/.test(error.message), error.message);
        return true;
      },
      JSON.stringify(payload)
    );
  }
  assert.equal(await count("notificationMessages"), 0);

  // Normal business data passes: long reference numbers under reference keys, phone numbers, amounts, dates.
  const allowed = {
    invoiceNumber: "100045678",
    trackingNumber: "940010000000000000123",
    orderId: "1234567890123",
    phone: "+13055550100",
    note: "Your account manager will call about invoice NFS-1001 on 2026-12-05.",
    amountCents: 1234567,
    dueDate: "2026-12-31",
    accounting: undefined,
    lines: [{ sku: "TST-ROSE-100", qty: 4 }],
  };
  delete allowed.accounting;
  assert.deepEqual(findPayloadProblems(allowed), []);
  const ok = await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "allowed-1", payload: allowed })));
  assert.equal(ok.created, true);
  assert.deepEqual(findPayloadProblems({ accountManager: "x" }).map((p) => p.path), ["$.accountManager"], "account in a key is refused on purpose");
  assert.equal(findPayloadProblems("a string")[0].reason, "the payload must be an object");
});

test("email goes through EmailService and the side-effect guard: the guard drops it, the delivery is recorded as sent", async () => {
  // eslint-disable-next-line global-require
  const EmailService = require("../../../Services/EmailService");
  const saved = { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, from: process.env.EMAIL_FROM };
  const service = createNotificationService({ sequelize, channels: createDefaultRegistry(), log: quiet });
  try {
    // Without SMTP settings EmailService refuses (returns false): the delivery is retried, not lost.
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    EmailService.transporter = null;
    await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "email-unconfigured", recipients: [{ channel: "email", recipientType: "user", address: "buyer@example.test" }] })));
    const first = await service.processDue();
    assert.equal(first.retried, 1);
    assert.equal((await deliveries())[0].status, "pending");

    // With (fictional) SMTP settings the transport is the guard's: the message is dropped, never sent.
    process.env.SMTP_USER = "notifications@example.test";
    process.env.SMTP_PASS = "not-a-real-password";
    EmailService.transporter = null;
    const guardLines = env.guardLog.length;
    await sequelize.transaction((t) =>
      service.enqueue(t, message({ dedupeKey: "email-guarded", payload: { subject: "Guarded test email" }, recipients: [{ channel: "email", recipientType: "user", address: "buyer@example.test" }] }))
    );
    const run = await service.processDue({ now: new Date(Date.now() + 1000) });
    assert.equal(run.sent, 1);
    const guarded = (await deliveries()).find((d) => d.status === "sent");
    assert.deepEqual([guarded.channel, guarded.provider, Boolean(guarded.sentAt)], ["email", "smtp", true]);
    assert.ok(env.guardLog.slice(guardLines).some((line) => /email dropped/.test(line) && /Guarded test email/.test(line)));
  } finally {
    if (saved.user === undefined) delete process.env.SMTP_USER;
    else process.env.SMTP_USER = saved.user;
    if (saved.pass === undefined) delete process.env.SMTP_PASS;
    else process.env.SMTP_PASS = saved.pass;
    if (saved.from !== undefined) process.env.EMAIL_FROM = saved.from;
    EmailService.transporter = null;
  }
});

test("scheduled messages wait; a delivery left 'sending' by a stopped worker is taken again after its lock expires", async () => {
  const adapter = fakeAdapter();
  const service = createNotificationService({ sequelize, channels: createChannelRegistry({ in_app: adapter, email: adapter }), sendingTimeoutMs: 60 * 1000, log: quiet });
  const later = new Date(Date.now() + 3600 * 1000);
  await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "scheduled", scheduledFor: later, recipients: [{ channel: "in_app", recipientType: "user", address: "user:1" }] })));
  assert.equal((await service.processDue()).claimed, 0);
  assert.equal((await service.processDue({ now: new Date(later.getTime() + 1000) })).claimed, 1);

  // A worker claimed a delivery and died before sending.
  await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "stuck", recipients: [{ channel: "email", recipientType: "user", address: "x@example.test" }] })));
  await sequelize.query(`UPDATE notificationDeliveries SET status = 'sending', attempts = 1, lockedUntil = DATE_ADD(NOW(3), INTERVAL 60 SECOND) WHERE address = 'x@example.test'`);
  assert.equal((await service.processDue()).claimed, 0, "still locked");
  const run = await service.processDue({ now: new Date(Date.now() + 120 * 1000) });
  assert.equal(run.sent, 1);
  const stuck = (await deliveries()).find((d) => d.address === "x@example.test");
  assert.deepEqual([stuck.status, stuck.attempts], ["sent", 2]);
});

test("startWorker runs only when started, processes on its interval, and stops", async () => {
  const adapter = fakeAdapter();
  const service = createNotificationService({ sequelize, channels: createChannelRegistry({ in_app: adapter }), log: quiet });
  await sequelize.transaction((t) => service.enqueue(t, message({ dedupeKey: "worker-1", recipients: [{ channel: "in_app", recipientType: "user", address: "user:9" }] })));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adapter.calls.length, 0, "nothing runs before startWorker");
  const worker = service.startWorker({ intervalMs: 50 });
  for (let i = 0; i < 40 && adapter.calls.length === 0; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 25));
  }
  await worker.stop();
  assert.equal(adapter.calls.length, 1);
  assert.equal((await deliveries())[0].status, "sent");
  assert.equal(await worker.runNow(), null, "a stopped worker does nothing");
});

test("enqueue validates recipients and fields", async () => {
  const service = createNotificationService({ sequelize, log: quiet });
  const bad = [
    message({ recipients: [] }),
    message({ recipients: [{ channel: "fax", recipientType: "user", address: "x" }] }),
    message({ recipients: [{ channel: "email", recipientType: "user", address: "not-an-email" }] }),
    message({ recipients: [{ channel: "in_app", recipientType: "robot", address: "user:1" }] }),
    message({ topic: "" }),
    message({ dedupeKey: "" }),
  ];
  for (const input of bad) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(sequelize.transaction((t) => service.enqueue(t, input)), (e) => e.status === 400);
  }
  assert.equal(await count("notificationMessages"), 0);
});
