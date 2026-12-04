"use strict";

// Channel-independent notifications (owner requirement §10–§13; tables: migration 030).
//
// enqueue(transaction, {...})   writes a message and its deliveries in the CALLER's transaction, so a
//                                notification exists only if the business change committed (outbox).
//                                A repeated dedupeKey is a no-op. Payloads are checked (payloadGuard.js).
// processDue({ limit, now })     the worker step: claims due deliveries with FOR UPDATE SKIP LOCKED (so
//                                several workers never take the same one), sends each through its channel
//                                adapter after the claim commits, then records sent / delivered, or a retry
//                                with backoff, or "failed" after maxAttempts. A channel without an adapter
//                                (WhatsApp, SMS today) is marked "suppressed: channel not configured".
// startWorker({ intervalMs })    runs processDue on an interval. Started only when called; the lead wires
//                                it in index.js behind INVENTOZ_JOBS and NOTIFICATIONS_WORKER=on.
//
// Existing email reminders (InvoiceTrackerPaymentReminderService) are not changed.

const { QueryTypes, Transaction } = require("sequelize");
const { toSqlDateTimeMs } = require("../cost/sqlTime");
const { checkPayload } = require("./payloadGuard");
const { createDefaultRegistry } = require("./channels");

const CHANNELS = Object.freeze(["email", "in_app", "whatsapp", "sms"]);
const RECIPIENT_TYPES = Object.freeze(["user", "vendor_contact", "address"]);
const NOT_CONFIGURED = "channel not configured";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const badRequest = (message, code = "invalid_notification") => Object.assign(new Error(message), { status: 400, code });
const isDuplicateKey = (error) => (error?.parent?.code || error?.original?.code) === "ER_DUP_ENTRY";
const shortText = (value, max) => (value === null || value === undefined ? null : String(value).slice(0, max));

const defaultBackoffMs = (attempt) => Math.min(60 * 1000 * 2 ** Math.max(0, attempt - 1), 6 * 60 * 60 * 1000);

const createNotificationService = ({
  sequelize,
  channels = createDefaultRegistry(),
  maxAttempts = 5,
  backoffMs = defaultBackoffMs,
  sendingTimeoutMs = 5 * 60 * 1000,
  now = () => new Date(),
  log = console,
} = {}) => {
  if (!sequelize) throw new Error("createNotificationService needs sequelize");

  const at = (date) => toSqlDateTimeMs(sequelize, date);
  const q = (sql, replacements, options = {}) => sequelize.query(sql, { replacements, ...options });

  const normalizeRecipients = (recipients) => {
    if (!Array.isArray(recipients) || recipients.length === 0) throw badRequest("At least one recipient is required.");
    const seen = new Map();
    recipients.forEach((r, i) => {
      const channel = String(r?.channel || "");
      const recipientType = String(r?.recipientType || "");
      const address = String(r?.address || "").trim();
      if (!CHANNELS.includes(channel)) throw badRequest(`recipients[${i}].channel must be one of ${CHANNELS.join(", ")}.`);
      if (!RECIPIENT_TYPES.includes(recipientType)) {
        throw badRequest(`recipients[${i}].recipientType must be one of ${RECIPIENT_TYPES.join(", ")}.`);
      }
      if (!address || address.length > 255) throw badRequest(`recipients[${i}].address is required (255 characters at most).`);
      if (channel === "email" && !EMAIL.test(address)) throw badRequest(`recipients[${i}].address is not an email address.`);
      const key = `${channel}\u0000${address.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.set(key, {
          channel,
          recipientType,
          recipientId: r.recipientId === undefined || r.recipientId === null ? null : shortText(r.recipientId, 64),
          address,
        });
      }
    });
    return [...seen.values()];
  };

  /**
   * Writes one message and its deliveries inside `transaction`.
   * Resolves to { messageId, created, deliveries }; created is false for a repeated dedupeKey (nothing written).
   */
  const enqueue = async (transaction, input = {}) => {
    if (!transaction) throw new Error("Notifications are enqueued inside the business transaction; none was given.");
    const { topic, dedupeKey, entityType = null, entityId = null, vendorId = null, templateKey = null, payload = {}, recipients, scheduledFor = null, createdBy = null } =
      input;
    if (!topic || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(topic))) throw badRequest("topic is required (letters, digits, _ . : -, 64 at most).");
    if (!dedupeKey || String(dedupeKey).length > 191) throw badRequest("dedupeKey is required (191 characters at most).");
    if (entityType !== null && String(entityType).length > 40) throw badRequest("entityType is 40 characters at most.");
    if (templateKey !== null && String(templateKey).length > 64) throw badRequest("templateKey is 64 characters at most.");
    if (vendorId !== null && !Number.isInteger(Number(vendorId))) throw badRequest("vendorId must be a vendor id.");
    if (scheduledFor !== null && Number.isNaN(new Date(scheduledFor).getTime())) throw badRequest("scheduledFor must be a date.");
    checkPayload(payload);
    const list = normalizeRecipients(recipients);

    let messageId;
    try {
      [messageId] = await q(
        `INSERT INTO notificationMessages (topic, dedupeKey, entityType, entityId, vendorId, templateKey, payload, scheduledFor, createdBy)
         VALUES (:topic, :dedupeKey, :entityType, :entityId, :vendorId, :templateKey, :payload, :scheduledFor, :createdBy)`,
        {
          topic: String(topic),
          dedupeKey: String(dedupeKey),
          entityType,
          entityId: shortText(entityId, 64),
          vendorId: vendorId === null ? null : Number(vendorId),
          templateKey,
          payload: JSON.stringify(payload),
          scheduledFor: scheduledFor === null ? null : at(new Date(scheduledFor)),
          createdBy,
        },
        { transaction, type: QueryTypes.INSERT }
      );
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const [existing] = await q("SELECT id FROM notificationMessages WHERE dedupeKey = :dedupeKey", { dedupeKey: String(dedupeKey) }, {
        transaction,
        type: QueryTypes.SELECT,
      });
      return { messageId: existing ? existing.id : null, created: false, deliveries: 0 };
    }

    const availableAt = at(scheduledFor === null ? now() : new Date(scheduledFor));
    const stamp = at(now());
    const replacements = {};
    const values = list.map((r, i) => {
      Object.assign(replacements, {
        [`c${i}`]: r.channel,
        [`t${i}`]: r.recipientType,
        [`r${i}`]: r.recipientId,
        [`a${i}`]: r.address,
      });
      return `(:messageId, :c${i}, :t${i}, :r${i}, :a${i}, 'pending', 0, :availableAt, :stamp, :stamp)`;
    });
    await q(
      `INSERT INTO notificationDeliveries (messageId, channel, recipientType, recipientId, address, status, attempts, availableAt, createdAt, updatedAt)
       VALUES ${values.join(", ")}`,
      { ...replacements, messageId, availableAt, stamp },
      { transaction, type: QueryTypes.INSERT }
    );
    return { messageId, created: true, deliveries: list.length };
  };

  // Short transactions of the worker. Not retried: a lost race simply leaves rows for the next run.
  const inTransaction = (fn) => sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

  const finish = (id, fields) => {
    const sets = Object.keys(fields).map((k) => `${k} = :${k}`);
    return q(`UPDATE notificationDeliveries SET ${sets.join(", ")} WHERE id = :id AND status = 'sending'`, { ...fields, id }, { type: QueryTypes.UPDATE });
  };

  /**
   * One worker run. Resolves to counts: { claimed, sent, delivered, retried, failed, suppressed }.
   * `now` (a Date) is for tests; it defaults to the clock.
   */
  const processDue = async ({ limit = 20, now: runAt } = {}) => {
    const current = runAt ? new Date(runAt) : now();
    const stamp = at(current);
    const counts = { claimed: 0, sent: 0, delivered: 0, retried: 0, failed: 0, suppressed: 0 };
    const max = Math.max(1, Math.min(Number(limit) || 20, 500));

    // Claim: due pending rows, plus rows left "sending" by a worker that stopped mid-send. Each SELECT walks
    // the (status, availableAt) index in order and stops at the limit, so it locks only what it claims and
    // a parallel worker skips exactly those rows. Channels without an adapter are claimed too and marked
    // "suppressed" below.
    const lockedUntil = at(new Date(current.getTime() + sendingTimeoutMs));
    const claimed = await inTransaction(async (transaction) => {
      const due = await q(
        `SELECT id FROM notificationDeliveries FORCE INDEX (nd_due)
          WHERE status = 'pending' AND availableAt <= :stamp
          ORDER BY availableAt, id LIMIT :max FOR UPDATE SKIP LOCKED`,
        { stamp, max },
        { transaction, type: QueryTypes.SELECT }
      );
      const stale =
        due.length < max
          ? await q(
              `SELECT id FROM notificationDeliveries FORCE INDEX (nd_due)
                WHERE status = 'sending' AND lockedUntil < :stamp
                ORDER BY availableAt, id LIMIT :rest FOR UPDATE SKIP LOCKED`,
              { stamp, rest: max - due.length },
              { transaction, type: QueryTypes.SELECT }
            )
          : [];
      const rows = [...due, ...stale];
      if (!rows.length) return [];
      const ids = rows.map((r) => r.id);
      await q(
        `UPDATE notificationDeliveries SET status = 'sending', attempts = attempts + 1, lockedUntil = :lockedUntil, updatedAt = :stamp
          WHERE id IN (:ids)`,
        { ids, lockedUntil, stamp },
        { transaction, type: QueryTypes.UPDATE }
      );
      return ids;
    });
    counts.claimed = claimed.length;
    if (!claimed.length) return counts;

    const work = await q(
      `SELECT d.id, d.messageId, d.channel, d.recipientType, d.recipientId, d.address, d.attempts,
              m.topic, m.dedupeKey, m.entityType, m.entityId, m.vendorId, m.templateKey, m.payload
         FROM notificationDeliveries d JOIN notificationMessages m ON m.id = d.messageId
        WHERE d.id IN (:ids) ORDER BY d.id`,
      { ids: claimed },
      { type: QueryTypes.SELECT }
    );

    for (const row of work) {
      const delivery = {
        id: row.id,
        messageId: row.messageId,
        channel: row.channel,
        recipientType: row.recipientType,
        recipientId: row.recipientId,
        address: row.address,
        attempts: row.attempts,
      };
      const message = {
        id: row.messageId,
        topic: row.topic,
        dedupeKey: row.dedupeKey,
        entityType: row.entityType,
        entityId: row.entityId,
        vendorId: row.vendorId,
        templateKey: row.templateKey,
        payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
      };
      const adapter = channels.get(row.channel);
      const doneAt = at(now());
      try {
        if (!adapter) throw Object.assign(new Error(NOT_CONFIGURED), { notConfigured: true });
        // eslint-disable-next-line no-await-in-loop
        const result = (await adapter.send({ delivery, message })) || {};
        const delivered = result.status === "delivered";
        // eslint-disable-next-line no-await-in-loop
        await finish(row.id, {
          status: delivered ? "delivered" : "sent",
          provider: shortText(result.provider, 32),
          providerMessageId: shortText(result.providerMessageId, 128),
          sentAt: doneAt,
          deliveredAt: delivered ? doneAt : null,
          lastError: null,
          lockedUntil: null,
          updatedAt: doneAt,
        });
        counts[delivered ? "delivered" : "sent"] += 1;
      } catch (error) {
        const reason = shortText(error?.message || "send failed", 500);
        if (error?.notConfigured) {
          // Not an attempt: the claim's increment is taken back.
          // eslint-disable-next-line no-await-in-loop
          await finish(row.id, { status: "suppressed", attempts: Math.max(0, row.attempts - 1), lastError: reason, lockedUntil: null, updatedAt: doneAt });
          counts.suppressed += 1;
        } else if (row.attempts >= maxAttempts) {
          // eslint-disable-next-line no-await-in-loop
          await finish(row.id, { status: "failed", lastError: reason, lockedUntil: null, updatedAt: doneAt });
          counts.failed += 1;
          log.warn(`[notifications] delivery ${row.id} (${row.channel}) failed after ${row.attempts} attempts: ${reason}`);
        } else {
          const retryAt = at(new Date(current.getTime() + backoffMs(row.attempts)));
          // eslint-disable-next-line no-await-in-loop
          await finish(row.id, { status: "pending", availableAt: retryAt, lastError: reason, lockedUntil: null, updatedAt: doneAt });
          counts.retried += 1;
        }
      }
    }
    return counts;
  };

  /** Runs processDue every `intervalMs` (never two runs at once). Returns { stop, runNow }. */
  const startWorker = ({ intervalMs = 15000, limit = 20 } = {}) => {
    let running = null;
    let stopped = false;
    const runNow = () => {
      if (stopped) return Promise.resolve(null);
      if (running) return running;
      running = processDue({ limit })
        .catch((error) => {
          log.error(`[notifications] worker run failed: ${error.message}`);
          return null;
        })
        .finally(() => {
          running = null;
        });
      return running;
    };
    const timer = setInterval(runNow, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
    return {
      runNow,
      stop: async () => {
        stopped = true;
        clearInterval(timer);
        if (running) await running;
      },
    };
  };

  return { enqueue, processDue, startWorker };
};

module.exports = { createNotificationService, CHANNELS, RECIPIENT_TYPES, NOT_CONFIGURED, defaultBackoffMs };
