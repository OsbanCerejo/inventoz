"use strict";

// Copying the Invoice Tracker's old files into private storage (Release 4, decision R4-5), before the opening. Run by
// scripts/purchasing/copy-invoice-files.js. Every old invoice file and payment proof (legacyFiles.js) gets a copy
// through DocumentService, filed under its invoice (vendor_invoice or payment_proof, financial), with the original
// name, upload time and uploader, and its `legacyRef`. The originals are not touched: they stay until the owner
// decides to delete them.
//
// - plan() only reads: how many old files there are, how many are copied, which would be copied, which can't be
//   found on disk, which DocumentService would refuse (type or content), and copies whose original was removed in
//   the Invoice Tracker since they were made.
// - apply() copies what is missing and soft-deletes copies whose original is gone. Safe to run again: a file already
//   copied is skipped. A file that can't be read or is refused is reported and stays missing (the opening waits).
// - verify() only reads: every old file has exactly one copy, and each copy's bytes hash to the same SHA-256 as the
//   original (and as recorded).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { listLegacyFiles, notCopiedRefs, baseName, NOT_COPIED_ACTION } = require("./legacyFiles");
const { httpError, recordEvent } = require("../shared/db");

const MIME_BY_EXT = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

const createFileCopy = ({ sequelize, documents, uploadsDir = null, actor = { id: null, role: "admin", name: "copy-invoice-files" } }) => {
  const q = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];

  /** Where the original is: its stored path, else the same file name under uploadsDir/<its folder>. */
  const locate = (filePath) => {
    const candidates = [filePath];
    if (uploadsDir) {
      const parts = String(filePath).split(/[\\/]/).filter(Boolean);
      const folder = parts.length > 1 ? parts[parts.length - 2] : "";
      candidates.push(path.join(uploadsDir, folder, baseName(filePath)), path.join(uploadsDir, baseName(filePath)));
    }
    return candidates.find((c) => c && fs.existsSync(c) && fs.statSync(c).isFile()) || null;
  };

  const mimeOf = (f) => MIME_BY_EXT[path.extname(f.originalName || f.filePath).toLowerCase()] || MIME_BY_EXT[path.extname(f.filePath).toLowerCase()] || f.mimeType;

  /** The name DocumentService checks the type against: the original name, with the stored file's extension if it has none. */
  const nameOf = (f) => {
    const name = f.originalName || baseName(f.filePath);
    return path.extname(name) ? name : `${name}${path.extname(f.filePath)}`;
  };

  // Every copy ever made (a copy removed later still counts as copied); `active` tells the live ones.
  const copies = async () =>
    (await q("SELECT id, legacyRef, sha256, sizeBytes, deletedAt FROM purchasingDocuments WHERE ownerType = 'invoice' AND legacyRef LIKE 'it-%' ORDER BY id")).map((c) => ({
      ...c,
      active: !c.deletedAt,
    }));

  const plan = async () => {
    const files = await listLegacyFiles(sequelize);
    const existing = await copies();
    const byRef = new Map();
    existing.forEach((c) => byRef.set(c.legacyRef, [...(byRef.get(c.legacyRef) || []), c]));
    const current = new Set(files.map((f) => f.legacyRef));
    const accepted = await notCopiedRefs(sequelize);
    const toCopy = [];
    const missing = [];
    const refused = [];
    let copied = 0;
    let notCopied = 0;
    for (const f of files) {
      if (byRef.has(f.legacyRef)) {
        copied += 1;
        continue;
      }
      if (accepted.has(f.legacyRef)) {
        notCopied += 1;
        continue;
      }
      const found = locate(f.filePath);
      if (!found) {
        missing.push({ legacyRef: f.legacyRef, invoiceId: f.invoiceId, filePath: f.filePath });
        continue;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const buffer = await fs.promises.readFile(found);
        documents.checkFile({ buffer, originalName: nameOf(f), mimeType: mimeOf(f) });
        toCopy.push({ ...f, foundAt: found, sizeBytes: buffer.length });
      } catch (error) {
        refused.push({ legacyRef: f.legacyRef, invoiceId: f.invoiceId, filePath: f.filePath, reason: error.message });
      }
    }
    const stale = existing.filter((c) => c.active && !current.has(c.legacyRef)).map((c) => ({ documentId: Number(c.id), legacyRef: c.legacyRef }));
    return {
      total: files.length,
      invoiceFiles: files.filter((f) => f.kind === "vendor_invoice").length,
      proofs: files.filter((f) => f.kind === "payment_proof").length,
      copied,
      notCopied,
      toCopy: toCopy.map(({ legacyRef, invoiceId, kind, sizeBytes, foundAt }) => ({ legacyRef, invoiceId, kind, sizeBytes, foundAt })),
      missing,
      refused,
      stale,
      _toCopy: toCopy,
    };
  };

  const apply = async () => {
    const p = await plan();
    const done = [];
    const failed = [];
    for (const f of p._toCopy) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const buffer = await fs.promises.readFile(f.foundAt);
        // eslint-disable-next-line no-await-in-loop
        const document = await documents.store(
          {
            buffer,
            originalName: nameOf(f),
            mimeType: mimeOf(f),
            ownerType: "invoice",
            ownerId: f.invoiceId,
            kind: f.kind,
            legacyRef: f.legacyRef,
            uploadedAt: f.uploadedAt,
            uploadedBy: f.uploadedBy,
          },
          actor
        );
        done.push({ legacyRef: f.legacyRef, documentId: document.id, sha256: document.sha256 });
      } catch (error) {
        failed.push({ legacyRef: f.legacyRef, reason: error.message });
      }
    }
    const retired = [];
    for (const s of p.stale) {
      // eslint-disable-next-line no-await-in-loop
      await documents.softDelete(s.documentId, "Its original was removed or replaced in the Invoice Tracker before the opening", actor);
      retired.push(s);
    }
    const { _toCopy, ...rest } = p;
    return { ...rest, done, failed, retired };
  };

  /**
   * The owner accepts the old files that can't be copied (missing on disk or refused): one audit event each, with the
   * approval reference and reason. Nothing else changes. Only what plan() reports as missing or refused right now.
   */
  const acceptNotCopied = async ({ approvalRef, reason }) => {
    const ref = String(approvalRef || "").trim();
    const why = String(reason || "").trim();
    if (!ref) throw httpError(400, "Accepting files as not copied needs the owner's approval reference.", "approval_required");
    if (why.length < 5) throw httpError(400, "Accepting files as not copied needs a reason of at least 5 characters.", "reason_required");
    const p = await plan();
    const list = [...p.missing.map((m) => ({ ...m, why: "missing" })), ...p.refused.map((r) => ({ ...r, why: "refused" }))];
    if (!list.length) return { accepted: [] };
    await sequelize.transaction(async (transaction) => {
      for (const m of list) {
        // eslint-disable-next-line no-await-in-loop
        await recordEvent(sequelize, transaction, {
          userId: actor.id,
          action: NOT_COPIED_ACTION,
          entityType: "invoice",
          entityId: m.invoiceId,
          invoiceId: m.invoiceId,
          after: { legacyRef: m.legacyRef, why: m.why, detail: m.why === "missing" ? `not found: ${baseName(m.filePath)}` : m.reason, approvalRef: ref },
          reason: why.slice(0, 500),
        });
      }
    });
    return { accepted: list.map(({ legacyRef, invoiceId, why: w }) => ({ legacyRef, invoiceId, why: w })) };
  };

  const hashOfCopy = async (documentId) => {
    const { stream } = await documents.open(documentId);
    const hash = crypto.createHash("sha256");
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
  };

  const verify = async () => {
    const problems = [];
    const files = await listLegacyFiles(sequelize);
    const existing = await copies();
    const byRef = new Map();
    existing.forEach((c) => byRef.set(c.legacyRef, [...(byRef.get(c.legacyRef) || []), c]));
    const accepted = await notCopiedRefs(sequelize);
    for (const f of files) {
      const found = byRef.get(f.legacyRef) || [];
      if (!found.length && accepted.has(f.legacyRef)) continue; // accepted by the owner as not copyable
      if (!found.length) {
        problems.push(`${f.legacyRef}: no copy`);
        continue;
      }
      const live = found.filter((c) => c.active);
      if (live.length > 1) problems.push(`${f.legacyRef}: ${live.length} copies`);
      if (!live.length) continue; // copied, then removed on purpose in a screen: nothing to compare
      const copy = live[0];
      try {
        // eslint-disable-next-line no-await-in-loop
        const actual = await hashOfCopy(copy.id);
        if (actual !== copy.sha256) problems.push(`${f.legacyRef}: the copy's bytes don't match its recorded SHA-256`);
        const original = locate(f.filePath);
        // eslint-disable-next-line no-await-in-loop
        if (original && sha256(await fs.promises.readFile(original)) !== copy.sha256) problems.push(`${f.legacyRef}: the copy differs from the original`);
      } catch (error) {
        problems.push(`${f.legacyRef}: ${error.message}`);
      }
    }
    const current = new Set(files.map((f) => f.legacyRef));
    existing.filter((c) => c.active && !current.has(c.legacyRef)).forEach((c) => problems.push(`${c.legacyRef}: a copy whose original is gone (run --apply again)`));
    return { checked: files.length, problems };
  };

  return {
    plan: async () => {
      const { _toCopy, ...rest } = await plan();
      return rest;
    },
    apply,
    verify,
    acceptNotCopied,
  };
};

module.exports = { createFileCopy };
