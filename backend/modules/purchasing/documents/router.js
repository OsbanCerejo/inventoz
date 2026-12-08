"use strict";

// Routes of the documents package, mounted at /api/purchasing/documents by http/router.js.
//   POST   /                 multipart upload: file + ownerType, ownerId, kind (fields or query string)
//   GET    /?ownerType=&ownerId=   documents of one owner the user may open (others are counted, not listed)
//   GET    /?vendorId=             every document filed under a vendor, same filtering
//   GET    /:id              metadata
//   GET    /:id/download     the file, streamed after the permission check for its sensitivity; sensitive reads are audited
//   DELETE /:id              soft delete with a reason
// Access rules: documents/access.js.

const express = require("express");
const multer = require("multer");
const { httpError } = require("../shared/db");
const { can } = require("../shared/access");
const { createDocumentService, sensitivityForKind, OWNERS, MAX_BYTES } = require("./documentService");
const { createDocumentAccess } = require("./access");

const contentDisposition = (name) => {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

const createDocumentsRouter = ({ featureFlags, sequelize, documentRoot = null }) => {
  const router = express.Router();
  const documents = createDocumentService({ sequelize, root: documentRoot });
  const access = createDocumentAccess({ featureFlags });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 10, fieldSize: 1024 } }).single("file");

  const areaOf = (ownerType) => OWNERS[ownerType]?.area || "vendors";

  // Release 4: an invoice's files (its invoice file and payment proofs) are the Invoice Tracker's until the opening
  // moves documents.proofs_attachments to Purchasing; until then they are added and removed there only.
  const assertInvoiceFilesHere = async (ownerType) => {
    if (ownerType !== "invoice") return;
    let owner = "legacy_route";
    try {
      const [rows] = await sequelize.query("SELECT owner FROM purchasingAuthority WHERE writeType = 'documents.proofs_attachments'");
      if (rows.length) owner = rows[0].owner;
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) !== "ER_NO_SUCH_TABLE") throw error;
    }
    if (owner !== "service") {
      throw httpError(409, "Invoice files and payment proofs are still added in the Invoice Tracker. Nothing was saved.", "not_moved_to_purchasing");
    }
  };

  // Cheap gate before the body is read: only users who may upload anything get their file parsed.
  const mayUpload = async (req, res, next) => {
    try {
      if (!(await can(req.user, "purchasingDocuments", "upload"))) {
        return res.status(403).json({ error: "You don't have permission for this.", code: "forbidden", permission: "purchasingDocuments.upload" });
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };

  router.post("/", mayUpload, (req, res, next) => {
    upload(req, res, async (uploadError) => {
      try {
        if (uploadError) {
          if (uploadError.code === "LIMIT_FILE_SIZE") throw httpError(413, `Files can be ${MAX_BYTES / 1024 / 1024} MB at most.`, "file_too_large");
          throw httpError(400, "The upload could not be read. Send one file in the field \"file\".", "bad_upload");
        }
        const fields = { ...req.query, ...(req.body || {}) };
        if (!req.file) throw httpError(400, "No file was sent (field \"file\").", "no_file");
        const owner = documents.parseOwner(fields.ownerType, fields.ownerId);
        const kind = documents.checkKind(fields.kind);
        await access.assertCanWrite(req.user, { area: owner.area, sensitivity: sensitivityForKind(kind) });
        await assertInvoiceFilesHere(owner.ownerType);
        const document = await documents.store(
          {
            buffer: req.file.buffer,
            originalName: req.file.originalname,
            mimeType: req.file.mimetype,
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
            kind,
            legacyRef: fields.legacyRef || null,
          },
          req.user
        );
        res.status(201).json({ document });
      } catch (error) {
        next(error);
      }
    });
  });

  router.get("/", async (req, res, next) => {
    try {
      if (req.query.vendorId && !req.query.ownerType) {
        // Everything filed under one vendor (its own, its agreements', invoices', bank accounts'), each checked
        // against its own area and sensitivity.
        const vendorId = Number(req.query.vendorId);
        if (!Number.isInteger(vendorId) || vendorId <= 0) throw httpError(400, "vendorId must be a positive id.", "invalid_owner");
        await access.checkFlag(req.user, "vendors", "read");
        const all = await documents.listByVendor(vendorId);
        const items = [];
        for (const doc of all) {
          // eslint-disable-next-line no-await-in-loop
          if (await access.canRead(req.user, { area: areaOf(doc.ownerType), sensitivity: doc.sensitivity })) items.push(doc);
        }
        res.json({ items, hiddenCount: all.length - items.length });
        return;
      }
      const owner = documents.parseOwner(req.query.ownerType, req.query.ownerId);
      await access.checkFlag(req.user, owner.area, "read");
      const all = await documents.listByOwner(owner.ownerType, owner.ownerId);
      const items = [];
      for (const doc of all) {
        // eslint-disable-next-line no-await-in-loop
        if (await access.canRead(req.user, { area: owner.area, sensitivity: doc.sensitivity })) items.push(doc);
      }
      res.json({ items, hiddenCount: all.length - items.length });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const doc = await documents.get(req.params.id);
      await access.assertCanRead(req.user, { area: areaOf(doc.ownerType), sensitivity: doc.sensitivity });
      res.json({ document: doc });
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id/download", async (req, res, next) => {
    try {
      const doc = await documents.get(req.params.id);
      await access.assertCanRead(req.user, { area: areaOf(doc.ownerType), sensitivity: doc.sensitivity });
      const { document, stream } = await documents.open(doc.id);
      if (document.sensitivity !== "normal") await documents.recordRead(document, req.user);
      res.setHeader("Content-Type", document.mimeType || "application/octet-stream");
      res.setHeader("Content-Length", String(document.sizeBytes));
      res.setHeader("Content-Disposition", contentDisposition(document.originalName));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      stream.on("error", (error) => (res.headersSent ? res.destroy(error) : next(error)));
      stream.pipe(res);
    } catch (error) {
      next(error);
    }
  });

  router.delete("/:id", async (req, res, next) => {
    try {
      const doc = await documents.get(req.params.id);
      await access.assertCanWrite(req.user, { area: areaOf(doc.ownerType), sensitivity: doc.sensitivity });
      await assertInvoiceFilesHere(doc.ownerType);
      res.json({ document: await documents.softDelete(doc.id, req.body?.reason, req.user) });
    } catch (error) {
      next(error);
    }
  });

  // Client errors carry their detail (area, permission); server errors go to the Purchasing handler.
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    const status = Number(error.status) || 500;
    if (status >= 500) return next(error);
    return res.status(status).json({
      error: error.message,
      code: error.code || "request_error",
      ...(error.details && typeof error.details === "object" ? error.details : {}),
    });
  });

  return router;
};

module.exports = { createDocumentsRouter };
