"use strict";

// DocumentService: private documents for any Purchasing owner (vendor, agreement, credit confirmation, bank
// account, invoice, payment). Files live under PURCHASING_DOCUMENT_ROOT (default backend/uploads/.purchasing-private)
// at <yyyy>/<mm>/.<random>, with no extension and no user-supplied part in the path.
// Why the file name itself starts with a dot: Express 4's static middleware (send 0.19, default options) ignores a
// dot only in the LAST path segment, so a plain file inside a dot-directory under /uploads WOULD be served. A
// dot-named file is refused (404) by today's /uploads mount whatever folder it is in. Closing /uploads (R1.1) or
// mounting it with { dotfiles: "ignore" } removes the dependency on this naming. Size and sha256 are recorded; the type is checked against an allowlist by mime type,
// extension and the file's first bytes. Deletion is soft (the file stays for audit and backup).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { httpError, withTransaction, recordEvent } = require("../shared/db");
const { toSqlDateTimeMs } = require("../../../core/cost/sqlTime");

const MAX_BYTES = 20 * 1024 * 1024;

const SENSITIVITY_BY_KIND = Object.freeze({
  w9: "tax",
  tax: "tax",
  banking_instructions: "banking",
  credit_application: "financial",
  credit_agreement: "financial",
  statement: "financial",
  vendor_invoice: "financial",
  payment_proof: "financial",
  credit_memo: "financial",
  remittance: "financial",
});
// packing_slip: the shipment's packing slip, filed under its invoice (Dec 10). Not shown in the Invoice Tracker.
const NORMAL_KINDS = ["contract", "price_list", "catalog", "certificate", "correspondence", "photo", "packing_slip", "other"];
const DOCUMENT_KINDS = Object.freeze([...Object.keys(SENSITIVITY_BY_KIND), ...NORMAL_KINDS]);

/** w9, tax → tax; banking_instructions → banking; credit, statement, invoice, payment documents → financial; others → normal. */
const sensitivityForKind = (kind) => SENSITIVITY_BY_KIND[kind] || "normal";

// Owner types, the table that holds their vendor, and the Purchasing area that governs them.
const OWNERS = Object.freeze({
  vendor: { area: "vendors", sql: "SELECT id AS vendorId FROM invoiceTrackerVendors WHERE id = :ownerId" },
  agreement: { area: "vendors", sql: "SELECT vendorId FROM vendorAgreements WHERE id = :ownerId" },
  credit_confirmation: { area: "vendors", sql: "SELECT vendorId FROM vendorCreditConfirmations WHERE id = :ownerId" },
  bank_account: { area: "vendors", sql: "SELECT vendorId FROM vendorBankAccounts WHERE id = :ownerId" },
  invoice: { area: "invoices", sql: "SELECT vendorId FROM invoiceTrackerInvoices WHERE id = :ownerId" },
  payment: { area: "payments", sql: "SELECT vendorId FROM vendorTransactions WHERE id = :ownerId" },
});

// Allowed types: mime → { extensions, signature check }.
const isPdf = (b) => b.subarray(0, 5).toString("latin1") === "%PDF-";
const isPng = (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const isJpeg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isWebp = (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
const isZip = (b) => b.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
const isOle = (b) => b.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
const isText = (b) => !b.subarray(0, 8192).includes(0);

const TYPES = Object.freeze({
  "application/pdf": { ext: [".pdf"], check: isPdf },
  "image/png": { ext: [".png"], check: isPng },
  "image/jpeg": { ext: [".jpg", ".jpeg"], check: isJpeg },
  "image/webp": { ext: [".webp"], check: isWebp },
  // Windows browsers label .csv files as application/vnd.ms-excel.
  "application/vnd.ms-excel": { ext: [".xls", ".csv"], check: (b, ext) => (ext === ".csv" ? isText(b) : isOle(b)) },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { ext: [".xlsx"], check: isZip },
  "text/csv": { ext: [".csv"], check: isText },
  "application/msword": { ext: [".doc"], check: isOle },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { ext: [".docx"], check: isZip },
  "text/plain": { ext: [".txt", ".csv"], check: isText },
});
const ALLOWED_MIME_TYPES = Object.freeze(Object.keys(TYPES));

const BACKEND_DIR = path.join(__dirname, "..", "..", "..");
const resolveDocumentRoot = (env = process.env) =>
  path.resolve(env.PURCHASING_DOCUMENT_ROOT || path.join(BACKEND_DIR, "uploads", ".purchasing-private"));

const bad = (message, code) => httpError(400, message, code);

const cleanName = (name) => {
  const base = path.basename(String(name || "").replace(/\\/g, "/"));
  // eslint-disable-next-line no-control-regex
  const out = base.replace(/[\u0000-\u001f\u007f"<>|*?]/g, "").trim().slice(-255);
  return out || "document";
};

const iso = (value) => (value instanceof Date ? value.toISOString() : value ?? null);

const serialize = (r) => ({
  id: r.id,
  ownerType: r.ownerType,
  ownerId: r.ownerId,
  vendorId: r.vendorId,
  kind: r.kind,
  sensitivity: r.sensitivity,
  originalName: r.originalName,
  mimeType: r.mimeType,
  sizeBytes: Number(r.sizeBytes),
  sha256: r.sha256,
  legacyRef: r.legacyRef,
  uploadedBy: r.uploadedBy,
  uploadedAt: iso(r.uploadedAt),
  deletedAt: iso(r.deletedAt),
  deletedBy: r.deletedBy,
  deletedReason: r.deletedReason,
});

const createDocumentService = ({ sequelize, root = null, maxBytes = MAX_BYTES }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });
  const rootDir = () => root || resolveDocumentRoot();

  const parseOwner = (ownerType, ownerId) => {
    if (!OWNERS[ownerType]) throw bad(`ownerType must be one of: ${Object.keys(OWNERS).join(", ")}.`, "invalid_owner");
    const n = Number(ownerId);
    if (!Number.isInteger(n) || n <= 0) throw bad("ownerId must be a positive id.", "invalid_owner");
    return { ownerType, ownerId: n, area: OWNERS[ownerType].area };
  };

  /** The owner's vendor id (null for an invoice without one); 404 when the owner doesn't exist. */
  const resolveOwner = async (ownerType, ownerId, transaction) => {
    const owner = parseOwner(ownerType, ownerId);
    const [rows] = await q(OWNERS[ownerType].sql, { ownerId: owner.ownerId }, transaction);
    if (!rows.length) throw httpError(404, `The ${ownerType.replace("_", " ")} this document belongs to was not found.`, "owner_not_found");
    return { ...owner, vendorId: rows[0].vendorId ?? null };
  };

  const checkKind = (kind) => {
    if (!DOCUMENT_KINDS.includes(kind)) throw bad(`kind must be one of: ${DOCUMENT_KINDS.join(", ")}.`, "invalid_kind");
    return kind;
  };

  /** Validates size, type, extension and signature. Returns the cleaned name and the mime type. */
  const checkFile = ({ buffer, originalName, mimeType }) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw bad("The file is empty.", "empty_file");
    if (buffer.length > maxBytes) throw httpError(413, `Files can be ${Math.floor(maxBytes / 1024 / 1024)} MB at most.`, "file_too_large");
    const mime = String(mimeType || "").toLowerCase().split(";")[0].trim();
    const type = TYPES[mime];
    if (!type) throw httpError(415, "This file type is not accepted. Use PDF, PNG, JPEG, WebP, Excel, CSV, Word or text.", "unsupported_type");
    const name = cleanName(originalName);
    const ext = path.extname(name).toLowerCase();
    if (!type.ext.includes(ext)) throw httpError(415, `A ${mime} file must end in ${type.ext.join(" or ")}.`, "unsupported_type");
    if (!type.check(buffer, ext)) throw httpError(415, "The file's content doesn't match its type.", "content_mismatch");
    return { name, mime };
  };

  const absolutePath = (storageKey) => {
    const base = rootDir();
    const full = path.resolve(base, storageKey);
    if (!full.startsWith(base + path.sep)) throw httpError(500, "Document path is outside the document folder.", "bad_storage_key");
    return full;
  };

  /**
   * Stores a file and its record. `owner` = { ownerType, ownerId }. The file is written first (exclusive create),
   * then the row in a transaction; if the row fails the file is removed.
   * A copy of an old file (Release 4, copy-invoice-files.js) keeps its original `uploadedAt` and `uploadedBy`.
   */
  const store = async ({ buffer, originalName, mimeType, ownerType, ownerId, kind, legacyRef = null, uploadedAt = null, uploadedBy }, actor) => {
    checkKind(kind);
    const { name, mime } = checkFile({ buffer, originalName, mimeType });
    parseOwner(ownerType, ownerId);
    const now = new Date();
    const storageKey = [String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"), `.${crypto.randomBytes(24).toString("hex")}`].join("/");
    const full = absolutePath(storageKey);
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, buffer, { flag: "wx" });
    try {
      return await withTransaction(sequelize, async (transaction) => {
        const owner = await resolveOwner(ownerType, ownerId, transaction);
        const sensitivity = sensitivityForKind(kind);
        const [id] = await q(
          `INSERT INTO purchasingDocuments (ownerType, ownerId, vendorId, kind, sensitivity, storageKey, originalName, mimeType, sizeBytes, sha256, legacyRef, uploadedBy, uploadedAt)
           VALUES (:ownerType, :ownerId, :vendorId, :kind, :sensitivity, :storageKey, :name, :mime, :size, :sha256, :legacyRef, :userId, COALESCE(:uploadedAt, CURRENT_TIMESTAMP(3)))`,
          {
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
            vendorId: owner.vendorId,
            kind,
            sensitivity,
            storageKey,
            name,
            mime,
            size: buffer.length,
            sha256,
            legacyRef: legacyRef ? String(legacyRef).slice(0, 255) : null,
            userId: uploadedBy !== undefined ? uploadedBy || null : actor?.id || null,
            // In the connection's zone, as the Invoice Tracker's models stored the original (core/cost/sqlTime.js).
            uploadedAt: uploadedAt ? toSqlDateTimeMs(sequelize, new Date(uploadedAt)) : null,
          },
          transaction
        );
        await recordEvent(sequelize, transaction, {
          userId: actor?.id,
          action: "document.uploaded",
          entityType: "purchasing_document",
          entityId: id,
          vendorId: owner.vendorId,
          invoiceId: owner.ownerType === "invoice" ? owner.ownerId : null,
          after: { ownerType: owner.ownerType, ownerId: owner.ownerId, kind, sensitivity, sizeBytes: buffer.length, sha256, ...(legacyRef ? { legacyRef } : {}) },
        });
        const [[row]] = await q("SELECT * FROM purchasingDocuments WHERE id = :id", { id }, transaction);
        return serialize(row);
      });
    } catch (error) {
      await fs.promises.unlink(full).catch(() => {});
      throw error;
    }
  };

  const get = async (id, { includeDeleted = false, transaction } = {}) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) throw httpError(404, "Document not found.", "document_not_found");
    const [rows] = await q(`SELECT * FROM purchasingDocuments WHERE id = :n${includeDeleted ? "" : " AND deletedAt IS NULL"}`, { n }, transaction);
    if (!rows.length) throw httpError(404, "Document not found.", "document_not_found");
    return serialize(rows[0]);
  };

  const listByOwner = async (ownerType, ownerId, { includeDeleted = false } = {}) => {
    const owner = parseOwner(ownerType, ownerId);
    const [rows] = await q(
      `SELECT * FROM purchasingDocuments WHERE ownerType = :ownerType AND ownerId = :ownerId${includeDeleted ? "" : " AND deletedAt IS NULL"} ORDER BY uploadedAt DESC, id DESC`,
      { ownerType: owner.ownerType, ownerId: owner.ownerId }
    );
    return rows.map(serialize);
  };

  const listByVendor = async (vendorId) => {
    const [rows] = await q("SELECT * FROM purchasingDocuments WHERE vendorId = :vendorId AND deletedAt IS NULL ORDER BY uploadedAt DESC, id DESC", { vendorId });
    return rows.map(serialize);
  };

  /** Opens the file for streaming. The caller has already checked permissions. */
  const open = async (id) => {
    const [rows] = await q("SELECT * FROM purchasingDocuments WHERE id = :id AND deletedAt IS NULL", { id: Number(id) });
    if (!rows.length) throw httpError(404, "Document not found.", "document_not_found");
    const full = absolutePath(rows[0].storageKey);
    try {
      await fs.promises.access(full, fs.constants.R_OK);
    } catch (error) {
      throw httpError(410, "The stored file is missing. Restore it from backup.", "file_missing");
    }
    return { document: serialize(rows[0]), stream: fs.createReadStream(full) };
  };

  /** Audit trail for a read of a sensitive document (never its content). */
  const recordRead = (document, actor) =>
    withTransaction(sequelize, async (transaction) => {
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "document.downloaded",
        entityType: "purchasing_document",
        entityId: document.id,
        vendorId: document.vendorId,
        invoiceId: document.ownerType === "invoice" ? document.ownerId : null,
        after: { kind: document.kind, sensitivity: document.sensitivity },
      });
      if (document.sensitivity === "banking" && document.vendorId) {
        await q(
          "INSERT INTO vendorBankingAudit (vendorId, bankAccountId, action, userId, reason) VALUES (:vendorId, :bankAccountId, 'document_view', :userId, :reason)",
          {
            vendorId: document.vendorId,
            bankAccountId: document.ownerType === "bank_account" ? document.ownerId : null,
            userId: actor?.id || null,
            reason: `Opened document ${document.id}`,
          },
          transaction
        );
      }
    });

  /** Soft delete with a reason. The file stays on disk. */
  const softDelete = (id, reasonText, actor) => {
    const reason = String(reasonText || "").trim();
    if (reason.length < 5 || reason.length > 500) throw bad("A reason of 5 to 500 characters is required.", "reason_required");
    return withTransaction(sequelize, async (transaction) => {
      const [rows] = await q("SELECT * FROM purchasingDocuments WHERE id = :id FOR UPDATE", { id: Number(id) }, transaction);
      if (!rows.length) throw httpError(404, "Document not found.", "document_not_found");
      if (rows[0].deletedAt) throw httpError(409, "This document was already deleted.", "already_deleted");
      await q("UPDATE purchasingDocuments SET deletedAt = NOW(), deletedBy = :userId, deletedReason = :reason WHERE id = :id", { userId: actor?.id || null, reason, id: rows[0].id }, transaction);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "document.deleted",
        entityType: "purchasing_document",
        entityId: rows[0].id,
        vendorId: rows[0].vendorId,
        invoiceId: rows[0].ownerType === "invoice" ? rows[0].ownerId : null,
        before: { kind: rows[0].kind, sensitivity: rows[0].sensitivity },
        reason,
      });
      const [[row]] = await q("SELECT * FROM purchasingDocuments WHERE id = :id", { id: rows[0].id }, transaction);
      return serialize(row);
    });
  };

  return { store, get, listByOwner, listByVendor, open, recordRead, softDelete, resolveOwner, parseOwner, checkKind, checkFile, rootDir };
};

module.exports = {
  createDocumentService,
  sensitivityForKind,
  resolveDocumentRoot,
  SENSITIVITY_BY_KIND,
  DOCUMENT_KINDS,
  ALLOWED_MIME_TYPES,
  OWNERS,
  MAX_BYTES,
};
