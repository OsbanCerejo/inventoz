"use strict";

// R0.1: the document manifest and the reference check, on invented files and rows.

require("../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { prepareDatabase, loadModels } = require("../support/db");
const { createUser } = require("../support/fixtures");
const { buildManifest, toCsv, parseCsv } = require("../../scripts/verify/document-manifest");
const { checkReferences, relativeToUploads, SOURCES } = require("../../scripts/verify/document-references");

let db;
let root;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-uploads-"));
  fs.mkdirSync(path.join(root, "invoice-tracker-attachments"));
  fs.mkdirSync(path.join(root, "invoice-payment-proofs"));
  fs.writeFileSync(path.join(root, "invoice-tracker-attachments", "inv-1.pdf"), "invoice one");
  fs.writeFileSync(path.join(root, "invoice-payment-proofs", "proof, with comma.png"), "proof");
  fs.writeFileSync(path.join(root, "invoice-payment-proofs", "orphan.png"), "nobody points here");
});

after(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  await db.sequelize.close();
});

test("the manifest lists every file with size and sha256, and survives a CSV round trip", async () => {
  const rows = await buildManifest(root);
  assert.equal(rows.length, 3);
  const inv = rows.find((r) => r.path === "invoice-tracker-attachments/inv-1.pdf");
  assert.equal(inv.size, 11);
  assert.equal(inv.sha256, crypto.createHash("sha256").update("invoice one").digest("hex"));
  assert.deepEqual(parseCsv(toCsv(rows)).map((r) => r.path), rows.map((r) => r.path));
});

test("stored container paths are compared relative to the uploads folder", () => {
  assert.equal(relativeToUploads("/workspace/uploads/invoice-payment-proofs/a.png"), "invoice-payment-proofs/a.png");
  assert.equal(relativeToUploads("C:\\app\\uploads\\pricelists\\b.xlsx"), "pricelists/b.xlsx");
});

test("covers every column that stores an uploaded file", () => {
  // If a model gains a new path column, add it to SOURCES (and this list) in the same change.
  assert.deepEqual(
    SOURCES.map((s) => `${s.table}.${s.column}`),
    [
      "invoiceTrackerInvoices.paymentProofImagePath",
      "invoiceTrackerInvoices.invoiceAttachmentPath",
      "invoiceTrackerPaymentProofs.filePath",
      "SalesOrders.invoiceAttachmentPath",
      "price_list_files.filePath",
      "PriceListUploads.filePath",
    ]
  );
});

test("references are found, missing ones are listed, and unreferenced files are counted", async () => {
  const { user } = await createUser(db);
  const make = (n, attachment) =>
    db.InvoiceTrackerInvoice.create({
      vendorName: "Cedar Bay Wholesale",
      invoiceNumber: `DOC-${n}`,
      orderDate: "2026-10-01",
      createdBy: user.id,
      invoiceAttachmentPath: attachment,
    });
  await make(1, "/workspace/uploads/invoice-tracker-attachments/inv-1.pdf");
  await make(2, "/workspace/uploads/invoice-tracker-attachments/lost-on-redeploy.pdf");
  const inv = await make(3, null);
  await db.InvoiceTrackerPaymentProof.create({
    invoiceId: inv.id,
    filePath: "/workspace/uploads/invoice-payment-proofs/proof, with comma.png",
    originalName: "proof.png",
    mimeType: "image/png",
    uploadedBy: user.id,
    uploadedAt: new Date(),
  });

  const { results, summary, unreferenced } = await checkReferences(db.sequelize, await buildManifest(root));
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.filter((r) => r.status === "missing").map((r) => r.path),
    ["invoice-tracker-attachments/lost-on-redeploy.pdf"]
  );
  assert.equal(summary.find((s) => s.source === "invoiceTrackerPaymentProofs.filePath").missing, 0);
  assert.deepEqual(unreferenced, ["invoice-payment-proofs/orphan.png"]);
});
