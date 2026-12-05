"use strict";

// Transactions, deadlock retry, idempotent commands and the audit trail, shared by every Purchasing service.

const crypto = require("crypto");
const { Transaction } = require("sequelize");

const httpError = (status, message, code, details) => Object.assign(new Error(message), { status, code, details });

const RETRYABLE = new Set([1213, 1205]); // deadlock, lock wait timeout
const isRetryable = (error) => RETRYABLE.has(error?.parent?.errno ?? error?.original?.errno ?? error?.errno);

/**
 * Runs `fn(transaction)` at READ COMMITTED (addendum §4). A deadlock or lock-wait timeout is retried up to
 * `retries` times with jitter; the whole function runs again, so it must not have side effects outside the
 * transaction.
 */
const withTransaction = async (sequelize, fn, { retries = 3 } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);
    } catch (error) {
      if (attempt >= retries || !isRetryable(error)) throw error;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 60) * (attempt + 1)));
    }
  }
};

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((o, k) => ({ ...o, [k]: canonical(value[k]) }), {});
  }
  return value;
};
const payloadHash = (payload) => crypto.createHash("sha256").update(JSON.stringify(canonical(payload ?? null))).digest("hex");

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Idempotent command (addendum §4). The request row is inserted first, in the same transaction as the work:
 * - a replay of a finished request returns its stored result with `replayed: true`;
 * - a concurrent duplicate waits on the row lock, then replays;
 * - the same id with a different payload is refused (409 request_id_reused);
 * - if the work fails, everything rolls back, the request row included, so a retry can run again.
 * With `transaction` the command runs inside that caller's transaction (no retry of its own): the caller commits
 * or rolls back several commands together, e.g. the payment move or an Invoice Tracker save.
 */
const runCommand = async (sequelize, { requestId, command, payload, userId, transaction: outer = null }, fn) => {
  if (!REQUEST_ID.test(String(requestId || ""))) {
    throw httpError(400, "A request id (8–64 letters, digits, - or _) is required for this action.", "request_id_required");
  }
  const hash = payloadHash(payload);
  const within = outer ? (work) => work(outer) : (work) => withTransaction(sequelize, work);
  return within(async (transaction) => {
    try {
      await sequelize.query(
        "INSERT INTO purchasingRequests (requestId, command, payloadSha256, status, userId) VALUES (:requestId, :command, :hash, 'in_progress', :userId)",
        { replacements: { requestId, command, hash, userId: userId || null }, transaction }
      );
    } catch (error) {
      if (error?.parent?.code !== "ER_DUP_ENTRY" && error?.original?.code !== "ER_DUP_ENTRY") throw error;
      const [[row]] = await sequelize.query("SELECT command, payloadSha256, status, resultJson FROM purchasingRequests WHERE requestId = :requestId", {
        replacements: { requestId },
        transaction,
      });
      if (!row || row.command !== command || row.payloadSha256 !== hash) {
        throw httpError(409, "This request id was already used for a different action.", "request_id_reused");
      }
      const result = typeof row.resultJson === "string" ? JSON.parse(row.resultJson) : row.resultJson;
      return { ...result, replayed: true };
    }
    const result = await fn(transaction);
    await sequelize.query(
      "UPDATE purchasingRequests SET status = 'succeeded', resultJson = :result, completedAt = CURRENT_TIMESTAMP(3) WHERE requestId = :requestId",
      { replacements: { requestId, result: JSON.stringify(result ?? {}) }, transaction }
    );
    return { ...result, replayed: false };
  });
};

/**
 * Appends one row to the audit trail (append-only by trigger). `before` / `after` must never contain
 * sensitive values: callers pass already-masked objects.
 */
const recordEvent = (sequelize, transaction, e) =>
  sequelize.query(
    `INSERT INTO purchasingEvents (userId, action, entityType, entityId, vendorId, invoiceId, beforeJson, afterJson, reason, requestId)
     VALUES (:userId, :action, :entityType, :entityId, :vendorId, :invoiceId, :before, :after, :reason, :requestId)`,
    {
      replacements: {
        userId: e.userId ?? null,
        action: e.action,
        entityType: e.entityType,
        entityId: String(e.entityId),
        vendorId: e.vendorId ?? null,
        invoiceId: e.invoiceId ?? null,
        before: e.before === undefined ? null : JSON.stringify(e.before),
        after: e.after === undefined ? null : JSON.stringify(e.after),
        reason: e.reason ?? null,
        requestId: e.requestId ?? null,
      },
      transaction,
    }
  );

module.exports = { httpError, withTransaction, runCommand, recordEvent, payloadHash, isRetryable };
