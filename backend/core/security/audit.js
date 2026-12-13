"use strict";

// The security history (design section 9). One row per security-sensitive event: sign-ins, two-step sign-in changes,
// ended sessions, account and permission changes, owner recovery.
//
// Tamper-evident:
// - rows are numbered 1, 2, 3 ... without gaps (seq), taken from securityAuditHead under a row lock, so two servers
//   writing at the same moment can't take the same number;
// - each row stores the SHA-256 of its own content plus the previous row's hash, so editing or removing a row, even
//   with direct database access, breaks the chain from that row on (verify() below; the nightly check runs it);
// - database triggers refuse UPDATE and DELETE on the table (where production allows triggers).
//
// Never recorded: passwords, PINs, tokens, two-step secrets, backup or recovery codes, full bank numbers. Callers pass
// only the fields they mean to record; anything whose name looks like a secret is dropped anyway (scrub()).

const crypto = require("crypto");
const { securityTablesReady } = require("./ready");

const GENESIS = "0".repeat(64);
const SECRET_NAME = /pass(word)?|(^|[^a-z])pin|token|secret|otp|cookie|authori[sz]ation|backup|recovery|^codes?$|publickey|attestation|assertion|signature|account(number)?$|routing|iban/i;
// Names that look like secrets but only say whether something happened.
const SAFE_NAMES = new Set(["passwordChanged", "backupCodesLeft", "backupCodesMade", "usedBackupCode", "usedRecoveryCode"]);
const MAX_STRING = 500;
const MAX_DETAILS = 8000;
const MAX_DEPTH = 5;

/** Copy of `value` without secret-looking keys, long strings cut, depth limited. */
const scrub = (value, depth = 0) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return "[nested]";
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => scrub(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_NAME.test(k) && !SAFE_NAMES.has(k)) continue;
      if (v === undefined) continue;
      out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  return String(value);
};

/** JSON with object keys sorted, so the same content always gives the same text (and hash). */
const canonical = (value) => {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

/** 'YYYY-MM-DD HH:MM:SS.mmm' in UTC: written as text, read back with DATE_FORMAT, so the hash never meets a time zone. */
const formatAt = (date) => date.toISOString().replace("T", " ").replace("Z", "");

const short = (value, max) => (value === null || value === undefined || value === "" ? null : String(value).slice(0, max));

const hashOf = (prevHash, row) =>
  crypto
    .createHash("sha256")
    .update(
      `${prevHash}\n${canonical([
        row.seq,
        row.at,
        row.actorUserId,
        row.actorSessionId,
        row.event,
        row.targetType,
        row.targetId,
        row.details,
        row.reason,
        row.ip,
      ])}`
    )
    .digest("hex");

const detailsText = (details) => {
  if (details === null || details === undefined) return null;
  const text = canonical(scrub(details));
  return text.length > MAX_DETAILS ? canonical({ truncated: true, size: text.length }) : text;
};

const createSecurityAudit = ({ sequelize } = {}) => {
  const db = () => sequelize || require("../../models").sequelize;

  /** Writes one row. Throws if it can't (use it where the change must not happen unrecorded). */
  const record = async ({ event, actor = {}, target = {}, details = null, reason = null, ip = null }, { transaction } = {}) => {
    if (!event) throw new Error("securityAudit: event is required");
    const run = async (t) => {
      const [[head]] = await db().query("SELECT lastSeq, lastHash FROM securityAuditHead WHERE id = 1 FOR UPDATE", {
        transaction: t,
      });
      if (!head) throw new Error("securityAudit: head row missing");
      const actorUserId = actor.userId === null || actor.userId === undefined ? null : Number(actor.userId);
      const row = {
        seq: Number(head.lastSeq) + 1,
        at: formatAt(new Date()),
        actorUserId: Number.isInteger(actorUserId) ? actorUserId : null,
        actorSessionId: short(actor.sessionId, 64),
        event: String(event).slice(0, 64),
        targetType: short(target.type, 32),
        targetId: short(target.id, 64),
        details: detailsText(details),
        reason: short(reason, 255),
        ip: short(ip, 64),
      };
      row.prevHash = head.lastHash;
      row.hash = hashOf(head.lastHash, row);
      await db().query(
        `INSERT INTO securityAudit (seq, at, actorUserId, actorSessionId, event, targetType, targetId, details, reason, ip, prevHash, hash)
         VALUES (:seq, :at, :actorUserId, :actorSessionId, :event, :targetType, :targetId, :details, :reason, :ip, :prevHash, :hash)`,
        { replacements: row, transaction: t }
      );
      await db().query("UPDATE securityAuditHead SET lastSeq = :seq, lastHash = :hash WHERE id = 1", {
        replacements: { seq: row.seq, hash: row.hash },
        transaction: t,
      });
      return row;
    };
    if (transaction) return run(transaction);
    return db().transaction((t) => run(t));
  };

  /** Writes one row if the history table exists; never throws (sign-in must not fail because history can't be written). */
  const note = async (entry, options) => {
    try {
      if (!(await securityTablesReady(db()))) return null;
      return await record(entry, options);
    } catch (error) {
      console.error(`securityAudit: could not record "${entry && entry.event}": ${error.message}`);
      return null;
    }
  };

  /**
   * Walks the whole chain. { ok: true, rows, lastSeq } or { ok: false, problem, seq } where problem is "missing" (a
   * number is skipped), "changed" (a row's content or link doesn't match its hash) or "head" (the last row doesn't
   * match the head).
   */
  const verify = async ({ batch = 2000 } = {}) => {
    let prev = GENESIS;
    let expected = 1;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const [rows] = await db().query(
        `SELECT seq, DATE_FORMAT(at, '%Y-%m-%d %H:%i:%s.%f') AS atText, actorUserId, actorSessionId, event, targetType,
                targetId, details, reason, ip, prevHash, hash
           FROM securityAudit WHERE seq >= :from ORDER BY seq LIMIT ${Number(batch)}`,
        { replacements: { from: expected } }
      );
      for (const r of rows) {
        const seq = Number(r.seq);
        if (seq !== expected) return { ok: false, problem: "missing", seq: expected };
        const row = {
          seq,
          at: String(r.atText).slice(0, 23),
          actorUserId: r.actorUserId === null ? null : Number(r.actorUserId),
          actorSessionId: r.actorSessionId,
          event: r.event,
          targetType: r.targetType,
          targetId: r.targetId,
          details: r.details,
          reason: r.reason,
          ip: r.ip,
        };
        if (r.prevHash !== prev || hashOf(prev, row) !== r.hash) return { ok: false, problem: "changed", seq };
        prev = r.hash;
        expected += 1;
      }
      if (rows.length < batch) break;
    }
    const [[head]] = await db().query("SELECT lastSeq, lastHash FROM securityAuditHead WHERE id = 1");
    if (!head || Number(head.lastSeq) !== expected - 1 || head.lastHash !== prev) {
      return { ok: false, problem: "head", seq: expected - 1 };
    }
    return { ok: true, rows: expected - 1, lastSeq: expected - 1 };
  };

  /** Recent rows about one person (as actor or as target), newest first, for their own Security page. */
  const listForUser = async (userId, { limit = 30 } = {}) => {
    const id = Number(userId);
    const [rows] = await db().query(
      `SELECT seq, DATE_FORMAT(at, '%Y-%m-%dT%H:%i:%s.%fZ') AS at, actorUserId, event, targetType, targetId, details, ip
         FROM securityAudit
        WHERE actorUserId = :id OR (targetType = 'user' AND targetId = :idText)
        ORDER BY seq DESC LIMIT ${Math.min(Math.max(Number(limit) || 30, 1), 100)}`,
      { replacements: { id, idText: String(id) } }
    );
    return rows.map((r) => ({
      seq: Number(r.seq),
      at: String(r.at).replace(/(\.\d{3})\d*Z$/, "$1Z"),
      byThisPerson: Number(r.actorUserId) === id,
      event: r.event,
      details: r.details ? JSON.parse(r.details) : null,
      ip: r.ip,
    }));
  };

  return { record, note, verify, listForUser };
};

let shared = null;
/** The app-wide instance (uses models/index.js's connection). */
const securityAudit = () => {
  if (!shared) shared = createSecurityAudit();
  return shared;
};

module.exports = { createSecurityAudit, securityAudit, scrub, canonical, hashOf, GENESIS };
