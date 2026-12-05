"use strict";

// Write authority: which code path performs each kind of write (docs/purchasing/parallel-operation.md).
// Unlike exposure flags this is not a runtime toggle for convenience. It changes only through an
// approved cutover (a script with a dry-run and the owner's approval reference) and is forward only:
// once a record in the new format exists for a write type, it can't be handed back to the legacy route.
//
// Legacy Invoice Tracker routes consult it. While the legacy route owns a write type nothing changes.
// After the write type moves to its service, the route either calls that service (adapter) or refuses
// with 409 through legacyWriteGuard() below. Hiding a button is never the protection.

const { WRITE_TYPES, OWNERS, STAGES } = require("../constants");

const CACHE_TTL_MS = Number(process.env.PURCHASING_AUTHORITY_CACHE_MS || 5000);

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

const createAuthorityRegistry = ({ sequelize, now = () => Date.now() }) => {
  let cache = null;

  const getAll = async () => {
    if (cache && cache.expiresAt > now()) return cache.rows;
    const [rows] = await sequelize.query(
      "SELECT writeType, owner, stage, approvalRef, firstNewRecordAt, changedBy, changedAt FROM purchasingAuthority"
    );
    const byType = {};
    rows.forEach((row) => {
      byType[row.writeType] = row;
    });
    cache = { rows: byType, expiresAt: now() + CACHE_TTL_MS };
    return byType;
  };

  const invalidate = () => {
    cache = null;
  };

  const ownerOf = async (writeType) => {
    if (!WRITE_TYPES[writeType]) throw httpError(500, `Unknown write type: ${writeType}`, "unknown_write_type");
    const row = (await getAll())[writeType];
    // A missing row means the migration has not run; the legacy behaviour is the safe default.
    return row ? row.owner : "legacy_route";
  };

  /**
   * For legacy routes that cannot be adapted: refuse once the write type has moved to its service.
   * `message` tells the employee where to do it instead.
   */
  const legacyWriteGuard = (writeType, message) => async (req, res, next) => {
    try {
      const owner = await ownerOf(writeType);
      if (owner !== "service") return next();
      return res.status(409).json({
        error: message || "This change is now made in Purchasing.",
        code: "moved_to_purchasing",
        writeType,
      });
    } catch (error) {
      return next(error);
    }
  };

  /**
   * Moves a write type to a new owner. Used only by approved cutover scripts.
   * With dryRun the change is validated and described, not written.
   */
  const transfer = async (writeType, { to, stage, approvalRef, reason, dryRun = false, transaction: outer = null } = {}, actor) => {
    if (!WRITE_TYPES[writeType]) throw httpError(400, `Unknown write type: ${writeType}`, "unknown_write_type");
    if (!OWNERS.includes(to)) throw httpError(400, `Unknown owner: ${to}`, "bad_owner");
    if (!STAGES.includes(stage)) throw httpError(400, `Unknown stage: ${stage}`, "bad_stage");
    const ref = String(approvalRef || "").trim();
    if (!ref) throw httpError(400, "An approval reference is required for every authority change.", "approval_required");
    const text = String(reason || "").trim();
    if (text.length < 5) throw httpError(400, "A reason of at least 5 characters is required.", "reason_required");

    // With `transaction` the change commits or rolls back with the caller's work (the payment move).
    const within = outer ? (work) => work(outer) : (work) => sequelize.transaction(work);
    return within(async (transaction) => {
      const [rows] = await sequelize.query(
        "SELECT writeType, owner, stage, approvalRef, firstNewRecordAt FROM purchasingAuthority WHERE writeType = :writeType FOR UPDATE",
        { replacements: { writeType }, transaction }
      );
      if (!rows.length) throw httpError(409, `No authority row for ${writeType}. Run the migrations.`, "authority_missing");
      const before = rows[0];
      if (before.owner === to && before.stage === stage) {
        return { writeType, changed: false, before, after: before, dryRun };
      }
      if (before.firstNewRecordAt && to !== "service") {
        throw httpError(
          409,
          `${writeType} already has records in the new format (since ${new Date(before.firstNewRecordAt).toISOString()}). ` +
            "Returning it to the old write path is never automatic; follow the reverse-cutover procedure.",
          "forward_only"
        );
      }
      if (STAGES.indexOf(stage) < STAGES.indexOf(before.stage)) {
        throw httpError(409, `Stage can only move forward (${before.stage} → ${stage} refused).`, "forward_only");
      }
      const after = { owner: to, stage, approvalRef: ref };
      if (dryRun) return { writeType, changed: true, before, after, dryRun: true };

      await sequelize.query(
        `UPDATE purchasingAuthority
            SET owner = :owner, stage = :stage, approvalRef = :ref, changedBy = :userId, changedAt = CURRENT_TIMESTAMP(3)
          WHERE writeType = :writeType`,
        { replacements: { owner: to, stage, ref, userId: actor?.id || null, writeType }, transaction }
      );
      await sequelize.query(
        `INSERT INTO purchasingSettingsAudit (entityType, entityKey, beforeJson, afterJson, reason, userId)
         VALUES ('authority', :writeType, :before, :after, :reason, :userId)`,
        {
          replacements: {
            writeType,
            before: JSON.stringify({ owner: before.owner, stage: before.stage, approvalRef: before.approvalRef }),
            after: JSON.stringify(after),
            reason: text,
            userId: actor?.id || null,
          },
          transaction,
        }
      );
      invalidate();
      return { writeType, changed: true, before, after, dryRun: false };
    });
  };

  /**
   * Called by a service inside the transaction that posts the first record in the new format for a
   * write type. From then on the write type can't move back to the legacy route.
   */
  const recordFirstNewRecord = async (writeType, transaction) => {
    if (!WRITE_TYPES[writeType]) throw httpError(500, `Unknown write type: ${writeType}`, "unknown_write_type");
    await sequelize.query(
      "UPDATE purchasingAuthority SET firstNewRecordAt = CURRENT_TIMESTAMP(3) WHERE writeType = :writeType AND firstNewRecordAt IS NULL",
      { replacements: { writeType }, transaction }
    );
  };

  return { getAll, ownerOf, legacyWriteGuard, transfer, recordFirstNewRecord, invalidate };
};

module.exports = { createAuthorityRegistry };
