"use strict";
// Transactions, request ids against double submissions, the append-only history and "today" for Operating Expenses.
// Same patterns as Purchasing (modules/purchasing/shared/db.js), kept separate because code outside Purchasing may only
// require Purchasing's index.js.

const crypto = require("crypto");
const { Transaction } = require("sequelize");
const { todayIn } = require("./engine/dates");

const httpError = (status, message, code, details) => Object.assign(new Error(message), { status, code, details });

const RETRYABLE = new Set([1213, 1205]); // deadlock, lock wait timeout
const isRetryable = (error) => RETRYABLE.has(error?.parent?.errno ?? error?.original?.errno ?? error?.errno);

/** Runs fn(transaction) at READ COMMITTED; a deadlock or lock timeout runs the whole function again (up to 3 times). */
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
const sha256 = (text) => crypto.createHash("sha256").update(String(text)).digest("hex");

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * An idempotent command. The request row is inserted first, in the same transaction as the work:
 * - the same request id again (a double click, a retry after a lost response) returns the stored result;
 * - a concurrent duplicate waits on the row lock, then gets the stored result;
 * - the same id with a different payload is refused (409);
 * - if the work fails, everything rolls back, the request row included, so a retry can run again.
 */
const runCommand = async (sequelize, { requestId, command, payload, userId }, fn) => {
  if (!REQUEST_ID.test(String(requestId || ""))) {
    throw httpError(400, "A request id (8–64 letters, digits, - or _) is required for this action.", "request_id_required");
  }
  const hash = payloadHash(payload);
  return withTransaction(sequelize, async (transaction) => {
    try {
      await sequelize.query("INSERT INTO opexRequests (requestId, command, payloadSha256, status, userId) VALUES (:requestId, :command, :hash, 'in_progress', :userId)", {
        replacements: { requestId, command, hash, userId: userId || null },
        transaction,
      });
    } catch (error) {
      if (error?.parent?.code !== "ER_DUP_ENTRY" && error?.original?.code !== "ER_DUP_ENTRY") throw error;
      const [[row]] = await sequelize.query("SELECT command, payloadSha256, userId, resultJson FROM opexRequests WHERE requestId = :requestId", { replacements: { requestId }, transaction });
      if (!row || row.command !== command || row.payloadSha256 !== hash || Number(row.userId) !== Number(userId)) {
        throw httpError(409, "This request id was already used for a different action.", "request_id_reused");
      }
      const result = typeof row.resultJson === "string" ? JSON.parse(row.resultJson) : row.resultJson;
      return { ...result, replayed: true };
    }
    const result = await fn(transaction);
    await sequelize.query("UPDATE opexRequests SET status = 'succeeded', resultJson = :result, completedAt = CURRENT_TIMESTAMP(3) WHERE requestId = :requestId", {
      replacements: { requestId, result: JSON.stringify(result ?? {}) },
      transaction,
    });
    return { ...result, replayed: false };
  });
};

/** Appends one row to opexHistory (append-only by trigger). */
const recordHistory = (sequelize, transaction, h) =>
  sequelize.query(
    `INSERT INTO opexHistory (userId, action, entityType, entityId, changeKind, reason, affectedMonths, earliestAffectedDate, effectJson, beforeJson, afterJson, requestId)
     VALUES (:userId, :action, :entityType, :entityId, :changeKind, :reason, :affectedMonths, :earliest, :effect, :before, :after, :requestId)`,
    {
      replacements: {
        userId: h.userId,
        action: h.action,
        entityType: h.entityType,
        entityId: h.entityId ?? null,
        changeKind: h.changeKind || "normal",
        reason: h.reason || null,
        affectedMonths: h.affectedMonths && h.affectedMonths.length ? JSON.stringify(h.affectedMonths) : null,
        earliest: h.earliestAffectedDate || null,
        effect: h.effect === undefined ? null : JSON.stringify(h.effect),
        before: h.before === undefined ? null : JSON.stringify(h.before),
        after: h.after === undefined ? null : JSON.stringify(h.after),
        requestId: h.requestId || null,
      },
      transaction,
    }
  );

// "Today" is the Eastern date (as every Inventoz cron). Tests pin it.
let pinnedToday = null;
const today = () => pinnedToday || todayIn();
const setTodayForTests = (date) => {
  pinnedToday = date || null;
};

module.exports = { httpError, withTransaction, runCommand, recordHistory, payloadHash, sha256, today, setTodayForTests };
