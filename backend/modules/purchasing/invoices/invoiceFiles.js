"use strict";

// An invoice's files after the opening (Release 4, decision R4-5): once `documents.proofs_attachments` is owned by
// Purchasing, the Invoice Tracker's invoice file and payment proofs are kept in private storage through
// DocumentService, the same records Purchasing's Files panel shows. The Invoice Tracker's routes keep their URLs and
// their answers' shape; only where the files live changes:
// - its "invoice file" is the newest active vendor_invoice document of the invoice; uploading one replaces it (the
//   one before is soft-deleted, so it stays for audit and backup);
// - its payment proofs are the invoice's active payment_proof documents (the old single proof image, copied, is one
//   of them), each addressed by its document id;
// - nothing is ever deleted from disk; a removal is a soft delete with a reason;
// - every read is in the audit trail (they are financial documents).
// Before the opening none of this is used and the Invoice Tracker works with its old files as before.

const { httpError } = require("../shared/db");

const WRITE_TYPE = "documents.proofs_attachments";
const KINDS = ["vendor_invoice", "payment_proof"];

const createInvoiceFiles = ({ sequelize, documents }) => {
  const q = async (sql, replacements, transaction) => (await sequelize.query(sql, { replacements, transaction }))[0];

  /** True once Purchasing owns invoice files and proofs. Exact, no cache. */
  const isOpen = async (transaction = null) => {
    try {
      const rows = await q("SELECT owner FROM purchasingAuthority WHERE writeType = :w", { w: WRITE_TYPE }, transaction);
      return rows.length > 0 && rows[0].owner === "service";
    } catch (error) {
      const code = error?.parent?.code || error?.original?.code;
      if (code === "ER_NO_SUCH_TABLE") return false;
      throw error;
    }
  };

  const activeDocs = async (invoiceIds) => {
    if (!invoiceIds.length) return [];
    return q(
      `SELECT d.id, d.ownerId, d.kind, d.originalName, d.mimeType, d.sizeBytes, d.uploadedAt, d.uploadedBy,
              COALESCE(u.name, u.username) AS uploaderName
         FROM purchasingDocuments d LEFT JOIN Users u ON u.id = d.uploadedBy
        WHERE d.ownerType = 'invoice' AND d.ownerId IN (:ids) AND d.deletedAt IS NULL AND d.kind IN (:kinds)
        ORDER BY d.uploadedAt DESC, d.id DESC`,
      { ids: invoiceIds, kinds: KINDS }
    );
  };

  const uploaderOf = (d) => (d ? d.uploaderName || (d.uploadedBy ? `User ${d.uploadedBy}` : null) : null);

  /**
   * The Invoice Tracker's invoice answers with their files from private storage, in the old fields. The old single
   * proof image is no longer separate: its copy is one of the payment proofs.
   */
  const overlay = async (invoices) => {
    const list = invoices.filter(Boolean);
    const docs = await activeDocs([...new Set(list.map((i) => Number(i.id)))]);
    return invoices.map((inv) => {
      if (!inv) return inv;
      const mine = docs.filter((d) => Number(d.ownerId) === Number(inv.id));
      const attachment = mine.find((d) => d.kind === "vendor_invoice") || null;
      return {
        ...inv,
        filesInPurchasing: true,
        invoiceAttachmentAvailable: Boolean(attachment),
        invoiceAttachmentOriginalName: attachment ? attachment.originalName : null,
        invoiceAttachmentMimeType: attachment ? attachment.mimeType : null,
        invoiceAttachmentUploadedAt: attachment ? attachment.uploadedAt : null,
        invoiceAttachmentUploaderDisplay: uploaderOf(attachment),
        invoiceAttachmentDocumentId: attachment ? Number(attachment.id) : null,
        paymentProofImageAvailable: false,
        paymentProofOriginalName: null,
        paymentProofUploadedAt: null,
        paymentProofUploaderDisplay: null,
        paymentProofs: mine
          .filter((d) => d.kind === "payment_proof")
          .map((d) => ({
            id: Number(d.id),
            originalName: d.originalName,
            mimeType: d.mimeType,
            uploadedAt: d.uploadedAt,
            uploaderDisplay: uploaderOf(d),
          })),
      };
    });
  };

  const invoiceFor = async (invoiceId, { forWrite = false } = {}) => {
    const [row] = await q("SELECT id, isArchived FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId });
    if (!row) throw httpError(404, "Invoice not found");
    if (forWrite && Number(row.isArchived)) throw httpError(400, "Archived invoices cannot be updated");
    return row;
  };

  const activeOfKind = (invoiceId, kind) =>
    q("SELECT id FROM purchasingDocuments WHERE ownerType = 'invoice' AND ownerId = :id AND kind = :kind AND deletedAt IS NULL ORDER BY uploadedAt DESC, id DESC", {
      id: invoiceId,
      kind,
    });

  const toDoc = (file) => ({ buffer: file.buffer, originalName: file.originalname, mimeType: file.mimetype });

  /** The invoice file: stored, and the one it replaces soft-deleted. */
  const attach = async (invoiceId, file, actor) => {
    await invoiceFor(invoiceId, { forWrite: true });
    if (!file) throw httpError(400, "No file uploaded");
    documents.checkFile(toDoc(file));
    const previous = await activeOfKind(invoiceId, "vendor_invoice");
    const document = await documents.store({ ...toDoc(file), ownerType: "invoice", ownerId: invoiceId, kind: "vendor_invoice" }, actor);
    for (const p of previous) {
      // eslint-disable-next-line no-await-in-loop
      await documents.softDelete(p.id, "Replaced by a newer invoice file in the Invoice Tracker", actor);
    }
    return document;
  };

  const removeAttachment = async (invoiceId, actor) => {
    await invoiceFor(invoiceId);
    const active = await activeOfKind(invoiceId, "vendor_invoice");
    if (!active.length) throw httpError(404, "Invoice attachment not found");
    for (const d of active) {
      // eslint-disable-next-line no-await-in-loop
      await documents.softDelete(d.id, "Removed in the Invoice Tracker", actor);
    }
  };

  /** Payment proofs: every file is checked before any is stored, so a bad one stores none. */
  const addProofs = async (invoiceId, files, actor) => {
    await invoiceFor(invoiceId, { forWrite: true });
    if (!Array.isArray(files) || !files.length) throw httpError(400, "No payment proof files uploaded");
    files.forEach((f) => documents.checkFile(toDoc(f)));
    const stored = [];
    for (const f of files) {
      // eslint-disable-next-line no-await-in-loop
      stored.push(await documents.store({ ...toDoc(f), ownerType: "invoice", ownerId: invoiceId, kind: "payment_proof" }, actor));
    }
    return stored;
  };

  const proofOf = async (invoiceId, documentId) => {
    let doc;
    try {
      doc = await documents.get(documentId);
    } catch (error) {
      if (error.status === 404) throw httpError(404, "Payment proof not found");
      throw error;
    }
    if (doc.ownerType !== "invoice" || Number(doc.ownerId) !== Number(invoiceId) || doc.kind !== "payment_proof") {
      throw httpError(404, "Payment proof not found");
    }
    return doc;
  };

  const removeProof = async (invoiceId, documentId, actor) => {
    await invoiceFor(invoiceId);
    const doc = await proofOf(invoiceId, documentId);
    await documents.softDelete(doc.id, "Removed in the Invoice Tracker", actor);
  };

  /** Opens the invoice file, or one payment proof, for reading; the read is audited. */
  const open = async (invoiceId, { kind, documentId = null }, actor) => {
    await invoiceFor(invoiceId);
    let id = documentId;
    if (kind === "payment_proof") {
      id = (await proofOf(invoiceId, documentId)).id;
    } else {
      const [latest] = await activeOfKind(invoiceId, "vendor_invoice");
      if (!latest) throw httpError(404, "Invoice attachment not found");
      id = latest.id;
    }
    const opened = await documents.open(id);
    await documents.recordRead(opened.document, actor);
    return opened;
  };

  return { isOpen, overlay, attach, removeAttachment, addProofs, removeProof, open, WRITE_TYPE };
};

module.exports = { createInvoiceFiles, WRITE_TYPE };
