"use strict";

// Release 4, decision R4-5: the Invoice Tracker's invoice files and payment proofs move into private storage.
// Through the real scripts and routes, in order:
//
// - scripts/purchasing/copy-invoice-files.js: the dry run lists every old file (an original found under the uploads
//   folder after the app moved folders counts as found), copies nothing; --apply copies with the original name, time,
//   uploader and a legacyRef and leaves the originals alone; a second run copies nothing; --verify compares bytes.
// - A file missing on disk or refused holds up the opening until the owner accepts it (--accept-not-copied).
// - A file replaced in the Invoice Tracker after it was copied: the opening waits until --apply runs again.
// - After the opening, the Invoice Tracker's file routes keep their URLs and answers, but the files are kept in private
//   storage: nothing is written to uploads/, nothing is deleted from disk, every read is audited, the old single proof
//   image is one of the payment proofs, and Purchasing's documents API shows the same files.
// Every name and amount is invented. Files go to temporary folders, never into the project's uploads folder.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-r4-files-"));
const ROOT = path.join(TMP, "private");
const OLD = path.join(TMP, "old-uploads"); // stands in for the server's uploads folder
process.env.PURCHASING_DOCUMENT_ROOT = ROOT;
if (!process.env.PURCHASING_ENCRYPTION_KEY) process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const schemaGuard = require("../../../core/schema/schemaGuard");
const { mountInvoiceTracker, baseInvoice, setupWorld } = require("../../invoiceTracker/helpers");
const { createPaymentMove } = require("../../../modules/purchasing/ledger/public");
const { createInvoiceEntryOpening } = require("../../../modules/purchasing/invoices/public");
const copyScript = require("../../../scripts/purchasing/copy-invoice-files");
const { one, count } = require("../ledger/support/fixtures");

const PROJECT_UPLOADS = path.join(__dirname, "..", "..", "..", "uploads");
const PDF = (label) => Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n`);
const PNG = (label) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]), Buffer.from(label)]);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

let db;
let sequelize;
let it;
let api;
let world;
const inv = {}; // a: attachment + old proof image, b: three proofs (one moved folder, one lost), c: refused attachment
const bytes = {};
const proofIds = {};

const itCall = (method, p, body) => it.request(method, `/invoice-tracker${p}`, { token: world.admin.token, body });
const script = async (...argv) => {
  const lines = [];
  const r = await copyScript.run({ argv, sequelize, root: ROOT, print: (l) => lines.push(l) });
  return { ...r, out: lines.join("\n") };
};
const writeOld = (folder, name, content) => {
  const file = path.join(OLD, folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const send = async (p, field, files, { base = it.base, prefix = "/invoice-tracker", extra = {} } = {}) => {
  const form = new FormData();
  Object.entries(extra).forEach(([k, v]) => form.append(k, String(v)));
  files.forEach(({ content, type, name }) => form.append(field, new Blob([content], { type }), name));
  const res = await fetch(`${base}${prefix}${p}`, { method: "POST", headers: { authorization: `Bearer ${world.admin.token}` }, body: form });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = text;
  }
  return { status: res.status, body };
};
const download = async (p) => {
  const res = await fetch(`${it.base}/invoice-tracker${p}`, { headers: { authorization: `Bearer ${world.admin.token}` } });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get("content-type") };
};
const projectUploads = () =>
  ["invoice-tracker-attachments", "invoice-payment-proofs"].flatMap((d) => {
    const dir = path.join(PROJECT_UPLOADS, d);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => `${d}/${f}`) : [];
  });
const docs = (invoiceId) =>
  sequelize
    .query("SELECT * FROM purchasingDocuments WHERE ownerType = 'invoice' AND ownerId = :id ORDER BY id", { replacements: { id: invoiceId } })
    .then(([rows]) => rows);
const opening = () => createInvoiceEntryOpening({ sequelize });

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  await schemaGuard.check(sequelize, { models: db });
  it = await mountInvoiceTracker();
  api = await startApp((a) => a.use("/api/purchasing", require("../../../modules/purchasing").router));
  world = await setupWorld(db);
  await sequelize.query("UPDATE purchasingFeatureFlags SET mode = 'write', audience = 'permitted' WHERE area IN ('invoices', 'payments', 'vendors')");

  const make = async (vendorName) => {
    const r = await itCall("POST", "", baseInvoice({ vendorName, items: [{ sku: "TST-ROSE-100", quantity: 1, unitPrice: 12 }] }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  inv.a = await make("Old Files Supply");
  inv.b = await make("Old Proofs Supply");
  inv.c = await make("Odd File Supply");
  const by = world.admin.user.id;

  bytes.a = PDF("invoice a");
  bytes.aImage = PNG("proof image a");
  bytes.b1 = PDF("wire b1");
  bytes.b2 = PNG("check b2");
  const aFile = writeOld("invoice-tracker-attachments", "1700000000000-a.pdf", bytes.a);
  const aImage = writeOld("invoice-payment-proofs", "1700000000001-a.png", bytes.aImage);
  await sequelize.query(
    `UPDATE invoiceTrackerInvoices SET invoiceAttachmentPath = :aFile, invoiceAttachmentOriginalName = 'invoice A.pdf', invoiceAttachmentMimeType = 'application/pdf',
            invoiceAttachmentUploadedAt = '2026-10-01 09:30:00', invoiceAttachmentUploadedBy = :by,
            paymentProofImagePath = :aImage, paymentProofOriginalName = 'proof A.png', paymentProofUploadedAt = '2026-12-02 10:00:00', paymentProofUploadedBy = :by
      WHERE id = :id`,
    { replacements: { aFile, aImage, by, id: inv.a } }
  );
  const b1 = writeOld("invoice-payment-proofs", "1700000000002-b1.pdf", bytes.b1);
  writeOld("invoice-payment-proofs", "1700000000003-b2.png", bytes.b2);
  const proof = (filePath, originalName, mimeType) =>
    db.InvoiceTrackerPaymentProof.create({ invoiceId: inv.b, filePath, originalName, mimeType, uploadedAt: new Date("2026-10-05T14:00:00Z"), uploadedBy: by });
  proofIds.b1 = (await proof(b1, "wire.pdf", "application/pdf")).id;
  // Stored with the path of the server it was uploaded on; the file is under today's uploads folder.
  proofIds.b2 = (await proof("/srv/old-app/backend/uploads/invoice-payment-proofs/1700000000003-b2.png", "check.png", "image/png")).id;
  proofIds.b3 = (await proof("/srv/old-app/backend/uploads/invoice-payment-proofs/1700000000004-lost.pdf", "lost.pdf", "application/pdf")).id;
  const cFile = writeOld("invoice-tracker-attachments", "1700000000005-c.pdf", Buffer.from("not a pdf at all"));
  await sequelize.query(
    "UPDATE invoiceTrackerInvoices SET invoiceAttachmentPath = :cFile, invoiceAttachmentOriginalName = 'c.pdf', invoiceAttachmentMimeType = 'application/pdf' WHERE id = :id",
    { replacements: { cFile, id: inv.c } }
  );

  const move = await createPaymentMove({ sequelize }).apply({ approvalRef: "TEST-R4-FILES", reason: "files test, payments first" });
  assert.equal(move.applied, true, JSON.stringify(move));
});

after(async () => {
  await it.close();
  await api.close();
  await sequelize.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("dry run: every old file is listed, a moved folder is found, a lost or refused file is named; nothing is written", async () => {
  const r = await script("--dry-run", "--uploads-dir", OLD);
  assert.equal(r.exitCode, 1, r.out); // something can't be copied
  const p = r.plan;
  assert.deepEqual([p.total, p.invoiceFiles, p.proofs, p.copied, p.toCopy.length], [6, 2, 4, 0, 4]);
  assert.deepEqual(p.missing.map((m) => m.legacyRef), [`it-proof:${proofIds.b3}`]);
  assert.deepEqual(p.refused.map((m) => m.legacyRef), [`it-attachment:${inv.c}:1700000000005-c.pdf`]);
  assert.match(p.refused[0].reason, /content doesn't match/);
  assert.ok(p.toCopy.some((t) => t.legacyRef === `it-proof:${proofIds.b2}` && t.foundAt === path.join(OLD, "invoice-payment-proofs", "1700000000003-b2.png")));
  assert.match(r.out, /Old files: 6 \(2 invoice file\(s\), 4 payment proof\(s\)\)/);
  assert.match(r.out, new RegExp(`MISSING: it-proof:${proofIds.b3} \\(invoice ${inv.b}\\)`));
  assert.match(r.out, /accept them with --accept-not-copied/);
  assert.equal(await count(sequelize, "purchasingDocuments"), 0);
  assert.equal(fs.existsSync(ROOT), false, "nothing written to private storage");

  const plan = await opening().plan();
  assert.ok(plan.blockers.some((b) => /6 old file\(s\) are not copied into private storage yet \(2 invoice file\(s\), 4 payment proof\(s\)\)/.test(b)), plan.blockers.join("\n"));
  assert.equal((await script("--apply", "--uploads-dir")).exitCode, 2, "a folder must follow --uploads-dir");
  assert.equal((await script("--dry-run", "--verify")).exitCode, 2);
});

test("apply copies with the original name, time, uploader and reference; originals stay; a second run copies nothing", async () => {
  const r = await script("--apply", "--uploads-dir", OLD);
  assert.equal(r.exitCode, 1, r.out); // two still can't be copied
  assert.match(r.out, /Copied: 4; already copied before: 0; retired copies: 0/);
  assert.match(r.out, /2 file\(s\) still have no copy\. The opening waits for them\./);

  const [attachment] = await docs(inv.a).then((rows) => rows.filter((d) => d.kind === "vendor_invoice"));
  assert.equal(attachment.legacyRef, `it-attachment:${inv.a}:1700000000000-a.pdf`);
  assert.equal(attachment.originalName, "invoice A.pdf");
  assert.equal(attachment.sensitivity, "financial");
  assert.equal(attachment.sha256, sha(bytes.a));
  assert.equal(Number(attachment.uploadedBy), world.admin.user.id);
  const when = await one(sequelize, "SELECT CAST(uploadedAt AS CHAR) AS t FROM purchasingDocuments WHERE id = :id", { id: attachment.id });
  assert.ok(when.t.startsWith("2026-10-01 09:30:00"), when.t);
  const image = (await docs(inv.a)).find((d) => d.kind === "payment_proof");
  assert.equal(image.legacyRef, `it-proof-image:${inv.a}:1700000000001-a.png`);
  assert.equal(image.originalName, "proof A.png");
  // A winter time too: stored exactly as the Invoice Tracker stored it, whatever the computer's own time zone.
  const imageWhen = await one(sequelize, "SELECT CAST(uploadedAt AS CHAR) AS t FROM purchasingDocuments WHERE id = :id", { id: image.id });
  assert.ok(imageWhen.t.startsWith("2026-12-02 10:00:00"), imageWhen.t);
  const bDocs = await docs(inv.b);
  assert.deepEqual(bDocs.map((d) => d.legacyRef).sort(), [`it-proof:${proofIds.b1}`, `it-proof:${proofIds.b2}`].sort());
  assert.equal(bDocs.find((d) => d.legacyRef === `it-proof:${proofIds.b2}`).sha256, sha(bytes.b2));
  assert.ok(fs.existsSync(path.join(OLD, "invoice-tracker-attachments", "1700000000000-a.pdf")), "the original is not touched");
  const event = await one(sequelize, "SELECT afterJson FROM purchasingEvents WHERE action = 'document.uploaded' AND entityId = :id", { id: String(attachment.id) });
  const after1 = typeof event.afterJson === "string" ? JSON.parse(event.afterJson) : event.afterJson;
  assert.equal(after1.legacyRef, attachment.legacyRef);

  const again = await script("--apply", "--uploads-dir", OLD);
  assert.match(again.out, /Copied: 0; already copied before: 4; retired copies: 0/);
  assert.equal(await count(sequelize, "purchasingDocuments"), 4);
});

test("verify compares every copy with its original and its recorded hash", async () => {
  const r = await script("--verify", "--uploads-dir", OLD);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.problems.sort(), [`it-attachment:${inv.c}:1700000000005-c.pdf: no copy`, `it-proof:${proofIds.b3}: no copy`].sort());

  const original = path.join(OLD, "invoice-tracker-attachments", "1700000000000-a.pdf");
  fs.writeFileSync(original, PDF("changed on disk afterwards"));
  try {
    const changed = await script("--verify", "--uploads-dir", OLD);
    assert.ok(changed.problems.includes(`it-attachment:${inv.a}:1700000000000-a.pdf: the copy differs from the original`), changed.problems.join("\n"));
  } finally {
    fs.writeFileSync(original, bytes.a);
  }
});

test("files that can't be copied hold up the opening until the owner accepts them, with an approval and a reason", async () => {
  assert.equal((await script("--accept-not-copied", "--reason", "lost in the 2025 server move")).exitCode, 2);
  const refused = await script("--accept-not-copied", "--approval", "OWNER-R4-FILES", "--reason", "x");
  assert.equal(refused.exitCode, 1);
  assert.match(refused.out, /reason of at least 5 characters/);

  const r = await script("--accept-not-copied", "--approval", "OWNER-R4-FILES", "--reason", "lost in the 2025 server move", "--uploads-dir", OLD);
  assert.equal(r.exitCode, 0, r.out);
  assert.match(r.out, /Accepted as not copyable: 2 file\(s\)/);
  const events = (await sequelize.query("SELECT invoiceId, afterJson, reason FROM purchasingEvents WHERE action = 'invoice_file.not_copied' ORDER BY id"))[0];
  assert.equal(events.length, 2);
  const parsed = events.map((e) => ({ ...e, after: typeof e.afterJson === "string" ? JSON.parse(e.afterJson) : e.afterJson }));
  assert.ok(parsed.every((e) => e.reason === "lost in the 2025 server move" && e.after.approvalRef === "OWNER-R4-FILES"));
  assert.deepEqual(parsed.map((e) => e.after.why).sort(), ["missing", "refused"]);

  const plan = await opening().plan();
  assert.equal(plan.files.pending, 0);
  assert.equal(plan.files.notCopied, 2);
  assert.deepEqual(plan.blockers, []);
  assert.equal((await script("--verify", "--uploads-dir", OLD)).exitCode, 0);
  assert.equal((await script("--accept-not-copied", "--approval", "OWNER-R4-FILES", "--reason", "again, nothing left", "--uploads-dir", OLD)).out, "No file is missing or refused. Nothing was changed.");
});

test("a file replaced in the Invoice Tracker after it was copied: the opening waits until the copy is redone", async () => {
  bytes.a2 = PDF("invoice a, corrected");
  const a2 = writeOld("invoice-tracker-attachments", "1700000000009-a2.pdf", bytes.a2);
  await sequelize.query("UPDATE invoiceTrackerInvoices SET invoiceAttachmentPath = :a2, invoiceAttachmentOriginalName = 'invoice A corrected.pdf' WHERE id = :id", {
    replacements: { a2, id: inv.a },
  });
  const plan = await opening().plan();
  assert.ok(plan.blockers.some((b) => /1 old file\(s\) are not copied/.test(b)));
  assert.ok(plan.blockers.some((b) => /1 copied file\(s\) were removed or replaced in the Invoice Tracker since/.test(b)));

  const r = await script("--apply", "--uploads-dir", OLD);
  assert.equal(r.exitCode, 0, r.out);
  // a2 is new; the image and two of b's proofs were copied before; b3 and c were accepted as not copyable.
  assert.match(r.out, /Copied: 1; already copied before: 3; retired copies: 1/);
  const attachments = (await docs(inv.a)).filter((d) => d.kind === "vendor_invoice");
  assert.equal(attachments.length, 2);
  assert.ok(attachments[0].deletedAt, "the copy of the replaced file is retired");
  assert.equal(attachments[0].deletedReason, "Its original was removed or replaced in the Invoice Tracker before the opening");
  assert.equal(attachments[1].sha256, sha(bytes.a2));
  assert.deepEqual((await opening().plan()).blockers, []);
  assert.equal((await script("--verify", "--uploads-dir", OLD)).exitCode, 0);
});

test("after the opening the Invoice Tracker's files live in private storage: same URLs and answers, nothing in uploads/", async () => {
  const opened = await opening().apply({ approvalRef: "OWNER-R4-OPEN", reason: "files test opening" });
  assert.equal(opened.applied, true, JSON.stringify(opened));
  const uploadsBefore = projectUploads();

  // The copies are what the Invoice Tracker shows; the old single proof image is one of the payment proofs.
  const a = (await itCall("GET", `/${inv.a}`)).body;
  assert.equal(a.filesInPurchasing, true);
  assert.equal(a.invoiceAttachmentAvailable, true);
  assert.equal(a.invoiceAttachmentOriginalName, "invoice A corrected.pdf");
  assert.equal(a.paymentProofImageAvailable, false);
  assert.deepEqual(a.paymentProofs.map((p) => p.originalName), ["proof A.png"]);
  const got = await download(`/${inv.a}/invoice-attachment`);
  assert.equal(got.status, 200);
  assert.ok(got.bytes.equals(bytes.a2));
  assert.equal(await count(sequelize, "purchasingEvents", "action = 'document.downloaded' AND invoiceId = :id", { id: inv.a }), 1, "the read is audited");
  const proofCopy = await download(`/${inv.a}/payment-proofs/${a.paymentProofs[0].id}`);
  assert.ok(proofCopy.bytes.equals(bytes.aImage));
  assert.equal((await download(`/${inv.a}/payment-proof`)).status, 404, "the old single image is listed with the proofs now");
  const list = (await itCall("GET", "")).body;
  assert.equal(list.find((i) => i.id === inv.a).invoiceAttachmentAvailable, true);

  // Replacing the invoice file: the new one is stored, the one before soft-deleted; the old path column is left as it was.
  const columnBefore = (await one(sequelize, "SELECT invoiceAttachmentPath FROM invoiceTrackerInvoices WHERE id = :id", { id: inv.a })).invoiceAttachmentPath;
  bytes.a3 = PNG("invoice a, photo");
  const replaced = await send(`/${inv.a}/invoice-attachment`, "file", [{ content: bytes.a3, type: "image/png", name: "invoice A photo.png" }]);
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(replaced.body.invoiceAttachmentOriginalName, "invoice A photo.png");
  assert.ok((await download(`/${inv.a}/invoice-attachment`)).bytes.equals(bytes.a3));
  const aDocs = (await docs(inv.a)).filter((d) => d.kind === "vendor_invoice");
  assert.equal(aDocs.filter((d) => !d.deletedAt).length, 1);
  assert.equal(aDocs.find((d) => d.sha256 === sha(bytes.a2)).deletedReason, "Replaced by a newer invoice file in the Invoice Tracker");
  assert.equal((await one(sequelize, "SELECT invoiceAttachmentPath FROM invoiceTrackerInvoices WHERE id = :id", { id: inv.a })).invoiceAttachmentPath, columnBefore);

  // Payment proofs: added (several, and through the old single-image URL), read, removed (soft; the file stays).
  const added = await send(`/${inv.b}/payment-proofs`, "files", [
    { content: PDF("wire b4"), type: "application/pdf", name: "wire 2.pdf" },
    { content: PNG("check b5"), type: "image/png", name: "check 2.png" },
  ]);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.paymentProofs.length, 4); // two copies + two new
  const single = await send(`/${inv.b}/payment-proof`, "file", [{ content: PNG("screenshot b6"), type: "image/png", name: "screenshot.png" }]);
  assert.equal(single.status, 200, JSON.stringify(single.body));
  assert.equal(single.body.paymentProofs.length, 5);
  const wire2 = single.body.paymentProofs.find((p) => p.originalName === "wire 2.pdf");
  assert.ok((await download(`/${inv.b}/payment-proofs/${wire2.id}`)).bytes.equals(PDF("wire b4")));
  const removed = await itCall("DELETE", `/${inv.b}/payment-proofs/${wire2.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.paymentProofs.length, 4);
  assert.equal((await download(`/${inv.b}/payment-proofs/${wire2.id}`)).status, 404);
  const gone = await one(sequelize, "SELECT storageKey, deletedReason FROM purchasingDocuments WHERE id = :id", { id: wire2.id });
  assert.equal(gone.deletedReason, "Removed in the Invoice Tracker");
  assert.ok(fs.existsSync(path.join(ROOT, ...gone.storageKey.split("/"))), "nothing is deleted from disk");
  assert.equal((await download(`/${inv.a}/payment-proofs/${wire2.id}`)).status, 404, "a proof is only reachable through its own invoice");

  // Refusals: a file type the Invoice Tracker never took, and an archived invoice.
  const txt = await send(`/${inv.b}/payment-proofs`, "files", [{ content: Buffer.from("hello"), type: "text/plain", name: "notes.txt" }]);
  assert.equal(txt.status, 400);
  assert.equal((await itCall("DELETE", `/${inv.c}`)).status, 200);
  const archived = await send(`/${inv.c}/invoice-attachment`, "file", [{ content: PDF("late"), type: "application/pdf", name: "late.pdf" }]);
  assert.equal(archived.status, 400);
  assert.match(archived.body.error, /Archived invoices cannot be updated/);

  // Removing the invoice file.
  const del = await itCall("DELETE", `/${inv.a}/invoice-attachment`);
  assert.equal(del.status, 200);
  assert.equal(del.body.invoiceAttachmentAvailable, false);
  assert.equal((await download(`/${inv.a}/invoice-attachment`)).status, 404);

  assert.deepEqual(projectUploads(), uploadsBefore, "nothing was written to the project's uploads folder");
  assert.ok(fs.existsSync(path.join(OLD, "invoice-tracker-attachments", "1700000000009-a2.pdf")), "the old originals are not touched");
});

test("Purchasing's documents API and the Invoice Tracker show the same files; the copy script finds nothing left to do", async () => {
  const up = await send("/documents", "file", [{ content: PDF("remittance b7"), type: "application/pdf", name: "from purchasing.pdf" }], {
    base: api.base,
    prefix: "/api/purchasing",
    extra: { ownerType: "invoice", ownerId: inv.b, kind: "payment_proof" },
  });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  const b = (await itCall("GET", `/${inv.b}`)).body;
  assert.ok(b.paymentProofs.some((p) => p.id === up.body.document.id && p.originalName === "from purchasing.pdf"));

  const plan = await script("--dry-run", "--uploads-dir", OLD);
  assert.equal(plan.exitCode, 0, plan.out);
  assert.equal(plan.plan.toCopy.length, 0);
  assert.equal((await script("--verify", "--uploads-dir", OLD)).exitCode, 0, "copies removed on purpose after the opening are not problems");
  assert.deepEqual(await opening().verify(), []);
});

test("Dec 10: a packing slip is filed under the invoice in Purchasing only; the Invoice Tracker's files don't change", async () => {
  const before = (await itCall("GET", `/${inv.b}`)).body;
  const up = await send("/documents", "file", [{ content: PDF("packing slip b"), type: "application/pdf", name: "packing slip B.pdf" }], {
    base: api.base,
    prefix: "/api/purchasing",
    extra: { ownerType: "invoice", ownerId: inv.b, kind: "packing_slip" },
  });
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.body.document.kind, "packing_slip");
  assert.equal(up.body.document.sensitivity, "normal");
  assert.ok((await docs(inv.b)).some((d) => d.id === up.body.document.id && !d.deletedAt), "Purchasing lists it with the invoice's files");

  const after = (await itCall("GET", `/${inv.b}`)).body;
  assert.equal(after.invoiceAttachmentAvailable, before.invoiceAttachmentAvailable);
  assert.equal(after.invoiceAttachmentOriginalName, before.invoiceAttachmentOriginalName);
  assert.deepEqual(after.paymentProofs.map((p) => p.id), before.paymentProofs.map((p) => p.id), "not a payment proof");
});
