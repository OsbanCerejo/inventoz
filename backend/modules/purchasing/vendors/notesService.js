"use strict";

// Vendor notes (add, soft delete) and the vendor's activity: its purchasingEvents, newest first, paged, with a
// redaction pass on top of the masking every writer already applies.

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const v = require("./validate");
const { lockVendor, requireVendor, assertNotMerged, iso, redact, parseJson } = require("./common");

const createNotesService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const serialize = (r) => ({
    id: r.id,
    vendorId: r.vendorId,
    body: r.body,
    pinned: Boolean(r.pinned),
    createdBy: r.createdBy,
    createdByName: r.createdByName ?? null,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    deletedAt: iso(r.deletedAt),
    deletedBy: r.deletedBy,
  });

  const list = async (vendorId, { includeDeleted = false } = {}) => {
    await requireVendor(sequelize, vendorId);
    const [rows] = await q(
      `SELECT n.*, u.name AS createdByName FROM vendorNotes n LEFT JOIN Users u ON u.id = n.createdBy
        WHERE n.vendorId = :vendorId ${includeDeleted ? "" : "AND n.deletedAt IS NULL"}
        ORDER BY n.pinned DESC, n.createdAt DESC, n.id DESC`,
      { vendorId }
    );
    return rows.map(serialize);
  };

  const add = (vendorId, body = {}, actor) => {
    Object.keys(body).forEach((k) => {
      if (!["body", "pinned", "requestId"].includes(k)) throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    const text = v.text(body.body, "body", { max: 10000, required: true });
    const pinned = v.bool(body.pinned, "pinned") ? 1 : 0;
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const [noteId] = await q(
        "INSERT INTO vendorNotes (vendorId, body, pinned, createdBy, createdAt, updatedAt) VALUES (:vendorId, :body, :pinned, :userId, NOW(), NOW())",
        { vendorId: vendor.id, body: text, pinned, userId: actor?.id || null },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.note_added",
        entityType: "vendor_note",
        entityId: noteId,
        vendorId: vendor.id,
        after: { pinned: Boolean(pinned), length: text.length },
      });
      const [[row]] = await q("SELECT * FROM vendorNotes WHERE id = :noteId", { noteId }, transaction);
      return { note: serialize(row) };
    });
  };

  const remove = (vendorId, noteId, body = {}, actor) => {
    const reasonText = v.reason(body.reason);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      const [rows] = await q("SELECT * FROM vendorNotes WHERE id = :noteId AND vendorId = :vendorId FOR UPDATE", { noteId, vendorId: vendor.id }, transaction);
      if (!rows.length) throw httpError(404, "Note not found.", "note_not_found");
      if (rows[0].deletedAt) throw httpError(409, "This note was already deleted.", "already_deleted");
      await q("UPDATE vendorNotes SET deletedAt = NOW(), deletedBy = :userId, updatedAt = NOW() WHERE id = :noteId", { userId: actor?.id || null, noteId }, transaction);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.note_deleted",
        entityType: "vendor_note",
        entityId: noteId,
        vendorId: vendor.id,
        reason: reasonText,
      });
      const [[row]] = await q("SELECT * FROM vendorNotes WHERE id = :noteId", { noteId }, transaction);
      return { note: serialize(row) };
    });
  };

  /** purchasingEvents for the vendor, newest first. */
  const activity = async (vendorId, query = {}) => {
    await requireVendor(sequelize, vendorId);
    const page = v.integer(query.page ?? 1, "page", { min: 1, max: 100000 });
    const pageSize = v.integer(query.pageSize ?? 50, "pageSize", { min: 1, max: 200 });
    const [[{ total }]] = await q("SELECT COUNT(*) AS total FROM purchasingEvents WHERE vendorId = :vendorId", { vendorId });
    const [rows] = await q(
      `SELECT e.id, e.occurredAt, e.userId, u.name AS userName, e.action, e.entityType, e.entityId, e.invoiceId, e.beforeJson, e.afterJson, e.reason, e.requestId
         FROM purchasingEvents e LEFT JOIN Users u ON u.id = e.userId
        WHERE e.vendorId = :vendorId
        ORDER BY e.occurredAt DESC, e.id DESC LIMIT :limit OFFSET :offset`,
      { vendorId, limit: pageSize, offset: (page - 1) * pageSize }
    );
    return {
      items: rows.map((r) => ({
        id: Number(r.id),
        occurredAt: iso(r.occurredAt),
        userId: r.userId,
        userName: r.userName,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        invoiceId: r.invoiceId,
        before: redact(parseJson(r.beforeJson)),
        after: redact(parseJson(r.afterJson)),
        reason: r.reason,
      })),
      total: Number(total),
      page,
      pageSize,
    };
  };

  return { list, add, remove, activity };
};

module.exports = { createNotesService };
