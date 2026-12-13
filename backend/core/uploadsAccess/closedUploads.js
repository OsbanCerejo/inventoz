"use strict";

// R1.1, done as part of the Phase 0 security fixes: /uploads is no longer public.
//
// Invoice files, payment proofs, sales invoices and price lists are opened only through signed-in routes with a
// permission check (Invoice Tracker, Sales, Purchasing documents). No screen builds an /uploads address. Everything
// under /uploads now answers 404, and the uploads counter (index.js, uploadsAccessDaily) still counts each try.
//
// UPLOADS_PUBLIC_FOLDERS: a comma list of folder names to keep public, for the case where the /uploads counts show
// something outside the app (a marketplace listing, say) still needs a non-financial folder. Hidden folders, the
// financial folders and loose files directly in uploads never reopen, whatever the list says.

const path = require("path");
const express = require("express");

const NEVER_PUBLIC = new Set(["invoice-payment-proofs", "invoice-tracker-attachments", "sales-invoices", "pricelists"]);

/** The folder names from UPLOADS_PUBLIC_FOLDERS that may be public (lower-cased checks; names kept as written). */
const publicFoldersFrom = (raw) =>
  String(raw || "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name && /^[A-Za-z0-9_-]+$/.test(name) && !NEVER_PUBLIC.has(name.toLowerCase()));

/**
 * Mounts /uploads: the allowed public folders (if any), then 404 for everything else.
 * mountClosedUploads(app, { uploadsDir, publicFolders })
 */
const mountClosedUploads = (app, { uploadsDir, publicFolders = [] }) => {
  publicFolders.forEach((folder) => {
    // Express matches paths without regard to case, so the folder is served only when the request names it exactly.
    const serve = express.static(path.join(uploadsDir, folder), { dotfiles: "ignore", index: false, redirect: false });
    app.use(`/uploads/${folder}`, (req, res, next) => (req.baseUrl === `/uploads/${folder}` ? serve(req, res, next) : next()));
  });
  app.use("/uploads", (req, res) => res.status(404).json({ error: "Not found" }));
  return { publicFolders };
};

module.exports = { mountClosedUploads, publicFoldersFrom, NEVER_PUBLIC };
