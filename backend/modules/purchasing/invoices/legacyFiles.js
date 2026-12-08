"use strict";

// The Invoice Tracker's old files (Release 4, decision R4-5): each invoice's attachment, the single payment-proof
// image an invoice could carry before proofs became a list, and the payment-proof rows. Each gets a stable
// `legacyRef`, kept on its copy in private storage (purchasingDocuments.legacyRef), so the copy
// (scripts/purchasing/copy-invoice-files.js) can run again safely and the opening can see what is still missing.
// The file name is part of the reference: a file replaced after it was copied counts as a new file.

const KIND = { attachment: "vendor_invoice", proof_image: "payment_proof", proof: "payment_proof" };

const baseName = (p) => String(p || "").split(/[\\/]/).pop();

const refFor = (source, { invoiceId, proofId, filePath }) => {
  if (source === "attachment") return `it-attachment:${invoiceId}:${baseName(filePath)}`;
  if (source === "proof_image") return `it-proof-image:${invoiceId}:${baseName(filePath)}`;
  return `it-proof:${proofId}`;
};

/** Every old file the Invoice Tracker knows of, archived invoices included. */
const listLegacyFiles = async (sequelize, { transaction = null } = {}) => {
  const [invoices] = await sequelize.query(
    `SELECT id, vendorId, invoiceAttachmentPath, invoiceAttachmentOriginalName, invoiceAttachmentMimeType,
            invoiceAttachmentUploadedAt, invoiceAttachmentUploadedBy,
            paymentProofImagePath, paymentProofOriginalName, paymentProofUploadedAt, paymentProofUploadedBy
       FROM invoiceTrackerInvoices
      WHERE invoiceAttachmentPath IS NOT NULL OR paymentProofImagePath IS NOT NULL
      ORDER BY id`,
    { transaction }
  );
  const [proofs] = await sequelize.query(
    `SELECT p.id, p.invoiceId, i.vendorId, p.filePath, p.originalName, p.mimeType, p.uploadedAt, p.uploadedBy
       FROM invoiceTrackerPaymentProofs p JOIN invoiceTrackerInvoices i ON i.id = p.invoiceId
      ORDER BY p.id`,
    { transaction }
  );
  const files = [];
  invoices.forEach((r) => {
    if (r.invoiceAttachmentPath) {
      files.push({
        source: "attachment",
        invoiceId: Number(r.id),
        vendorId: r.vendorId ? Number(r.vendorId) : null,
        proofId: null,
        filePath: r.invoiceAttachmentPath,
        originalName: r.invoiceAttachmentOriginalName || baseName(r.invoiceAttachmentPath),
        mimeType: r.invoiceAttachmentMimeType || null,
        uploadedAt: r.invoiceAttachmentUploadedAt || null,
        uploadedBy: r.invoiceAttachmentUploadedBy || null,
      });
    }
    if (r.paymentProofImagePath) {
      files.push({
        source: "proof_image",
        invoiceId: Number(r.id),
        vendorId: r.vendorId ? Number(r.vendorId) : null,
        proofId: null,
        filePath: r.paymentProofImagePath,
        originalName: r.paymentProofOriginalName || baseName(r.paymentProofImagePath),
        mimeType: null,
        uploadedAt: r.paymentProofUploadedAt || null,
        uploadedBy: r.paymentProofUploadedBy || null,
      });
    }
  });
  proofs.forEach((r) => {
    files.push({
      source: "proof",
      invoiceId: Number(r.invoiceId),
      vendorId: r.vendorId ? Number(r.vendorId) : null,
      proofId: Number(r.id),
      filePath: r.filePath,
      originalName: r.originalName || baseName(r.filePath),
      mimeType: r.mimeType || null,
      uploadedAt: r.uploadedAt || null,
      uploadedBy: r.uploadedBy || null,
    });
  });
  return files.map((f) => ({ ...f, kind: KIND[f.source], legacyRef: refFor(f.source, f) }));
};

/**
 * The legacyRefs that have a copy in private storage. With includeDeleted, also copies removed since (after the
 * opening a removal in either screen is a decision about the file, not a missing copy).
 */
const copiedRefs = async (sequelize, { transaction = null, includeDeleted = false } = {}) => {
  const [rows] = await sequelize.query(
    `SELECT id, legacyRef, sha256 FROM purchasingDocuments WHERE legacyRef LIKE 'it-%'${includeDeleted ? "" : " AND deletedAt IS NULL"} ORDER BY id`,
    { transaction }
  );
  return new Map(rows.map((r) => [r.legacyRef, { documentId: Number(r.id), sha256: r.sha256 }]));
};

// An old file that can't be copied (its original is gone from disk, or DocumentService refuses its content) is
// accepted as such by the owner (copy-invoice-files.js --accept-not-copied, with an approval reference and a reason):
// one audit event per file. It then no longer holds up the opening; it was unreadable before the move too.
const NOT_COPIED_ACTION = "invoice_file.not_copied";

/** The legacyRefs the owner accepted as not copyable. */
const notCopiedRefs = async (sequelize, { transaction = null } = {}) => {
  const [rows] = await sequelize.query(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(afterJson, '$.legacyRef')) AS legacyRef FROM purchasingEvents WHERE action = :action`,
    { replacements: { action: NOT_COPIED_ACTION }, transaction }
  );
  return new Set(rows.map((r) => r.legacyRef).filter(Boolean));
};

/** Old files that were never copied (and not accepted as not copyable). */
const pendingCopies = async (sequelize, options = {}) => {
  const files = await listLegacyFiles(sequelize, options);
  const copied = await copiedRefs(sequelize, { ...options, includeDeleted: true });
  const accepted = await notCopiedRefs(sequelize, options);
  return files.filter((f) => !copied.has(f.legacyRef) && !accepted.has(f.legacyRef));
};

/** Active copies whose original was removed or replaced in the Invoice Tracker since they were made. */
const staleCopies = async (sequelize, options = {}) => {
  const current = new Set((await listLegacyFiles(sequelize, options)).map((f) => f.legacyRef));
  const copied = await copiedRefs(sequelize, { ...options, includeDeleted: false });
  return [...copied.entries()].filter(([ref]) => !current.has(ref)).map(([legacyRef, c]) => ({ legacyRef, documentId: c.documentId }));
};

module.exports = { listLegacyFiles, copiedRefs, notCopiedRefs, pendingCopies, staleCopies, refFor, baseName, KIND, NOT_COPIED_ACTION };
