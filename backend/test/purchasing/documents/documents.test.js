"use strict";

// Private Purchasing documents: storage outside anything served, size and type limits, sha256, sensitivity by
// kind, permission checks per sensitivity (banking also needs the capability), audited sensitive reads, soft
// delete, and proof that express.static (as backend/index.js mounts /uploads today) never serves the folder.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.PURCHASING_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-docs-"));
const UPLOADS = path.join(TMP, "uploads");
const ROOT = path.join(UPLOADS, ".purchasing-private");
process.env.PURCHASING_DOCUMENT_ROOT = ROOT;

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { startApp } = require("../../support/http");
const h = require("../vendors/helpers");
const documentsPublic = require("../../../modules/purchasing/documents/public");

let db;
let app;
let admin;
let vendor;

const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from("fictional test document\n%%EOF\n")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really an image")]);

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await h.checkSchema(db);
  app = await h.mountApp();
});

beforeEach(async () => {
  await reset();
  fs.rmSync(ROOT, { recursive: true, force: true });
  admin = await h.makeAdmin(db);
  await h.setFlag(db, admin.user, "vendors", "write");
  vendor = (await h.client(app, admin).post(h.V, { name: "Document Test Vendor" })).body.vendor;
});

after(async () => {
  await app.close();
  await db.sequelize.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const upload = async (who, { ownerType = "vendor", ownerId = vendor.id, kind = "contract", name = "contract.pdf", type = "application/pdf", content = PDF } = {}) => {
  const form = new FormData();
  form.append("ownerType", ownerType);
  form.append("ownerId", String(ownerId));
  form.append("kind", kind);
  form.append("file", new Blob([content], { type }), name);
  const res = await fetch(`${app.base}/api/purchasing/documents`, { method: "POST", headers: { authorization: `Bearer ${who.token}` }, body: form });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    body = text;
  }
  return { status: res.status, body };
};

const download = async (who, id) => {
  const res = await fetch(`${app.base}/api/purchasing/documents/${id}/download`, { headers: { authorization: `Bearer ${who.token}` } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, headers: res.headers, json: () => JSON.parse(buf.toString("utf8")) };
};

const filesUnder = (dir) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
};

test("sensitivity follows the kind", () => {
  const s = documentsPublic.sensitivityForKind;
  assert.equal(s("w9"), "tax");
  assert.equal(s("tax"), "tax");
  assert.equal(s("banking_instructions"), "banking");
  ["credit_application", "credit_agreement", "statement", "vendor_invoice", "payment_proof", "credit_memo", "remittance"].forEach((k) => assert.equal(s(k), "financial", k));
  ["contract", "price_list", "catalog", "packing_slip", "other"].forEach((k) => assert.equal(s(k), "normal", k));
  assert.ok(documentsPublic.DOCUMENT_KINDS.includes("packing_slip"), "a packing slip is an accepted kind (Dec 10)");
  assert.equal(documentsPublic.resolveDocumentRoot({}), path.resolve(__dirname, "..", "..", "..", "uploads", ".purchasing-private"));
});

test("upload stores the file privately with sha256 and size; download streams the same bytes", async () => {
  const res = await upload(admin, { name: "Signed Contract 2026.pdf" });
  assert.equal(res.status, 201);
  const doc = res.body.document;
  assert.equal(doc.sensitivity, "normal");
  assert.equal(doc.sizeBytes, PDF.length);
  assert.equal(doc.sha256, crypto.createHash("sha256").update(PDF).digest("hex"));
  assert.equal(doc.vendorId, vendor.id);
  assert.equal(doc.originalName, "Signed Contract 2026.pdf");
  assert.ok(!("storageKey" in doc), "the storage path is never sent to clients");

  const [[row]] = await db.sequelize.query("SELECT storageKey FROM purchasingDocuments WHERE id = :id", { replacements: { id: doc.id } });
  assert.match(row.storageKey, /^\d{4}\/\d{2}\/\.[0-9a-f]{48}$/);
  const onDisk = path.join(ROOT, ...row.storageKey.split("/"));
  assert.deepEqual(fs.readFileSync(onDisk), PDF);

  const got = await download(admin, doc.id);
  assert.equal(got.status, 200);
  assert.deepEqual(got.buf, PDF);
  assert.equal(got.headers.get("content-type"), "application/pdf");
  assert.match(got.headers.get("content-disposition"), /^attachment; filename="Signed Contract 2026.pdf"/);
  assert.equal(got.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM purchasingEvents WHERE action = 'document.uploaded'"), 1);
});

test("limits: 20 MB, allowed types only, extension and content must match the type", async () => {
  const big = Buffer.alloc(20 * 1024 * 1024 + 1, 0x20);
  PDF.copy(big);
  const tooBig = await upload(admin, { content: big });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.code, "file_too_large");

  const cases = [
    [{ name: "a.gif", type: "image/gif", content: Buffer.from("GIF89a") }, 415, "unsupported_type"],
    [{ name: "a.exe", type: "application/pdf" }, 415, "unsupported_type"],
    [{ name: "fake.pdf", type: "application/pdf", content: Buffer.from("MZ this is not a pdf") }, 415, "content_mismatch"],
    [{ name: "fake.png", type: "image/png", content: PDF }, 415, "content_mismatch"],
    [{ name: "binary.txt", type: "text/plain", content: Buffer.from([0x41, 0x00, 0x42]) }, 415, "content_mismatch"],
    [{ kind: "selfie" }, 400, "invalid_kind"],
    [{ ownerType: "planet" }, 400, "invalid_owner"],
    [{ ownerId: 999999 }, 404, "owner_not_found"],
  ];
  for (const [opts, status, code] of cases) {
    // eslint-disable-next-line no-await-in-loop
    const res = await upload(admin, opts);
    assert.equal(res.status, status, JSON.stringify(opts.name || opts));
    assert.equal(res.body.code, code, JSON.stringify(opts.name || opts));
  }
  // Accepted: PNG, CSV labeled the Windows way, plain text.
  assert.equal((await upload(admin, { name: "scan.png", type: "image/png", content: PNG })).status, 201);
  assert.equal((await upload(admin, { name: "prices.csv", type: "application/vnd.ms-excel", content: Buffer.from("sku,price\nA,1.00\n"), kind: "price_list" })).status, 201);
  assert.equal((await upload(admin, { name: "notes.txt", type: "text/plain", content: Buffer.from("hello") })).status, 201);
  // Refused uploads leave no file behind (the owner check runs after the file is written, then removes it).
  assert.equal(filesUnder(ROOT).length, 3);
  assert.equal(await h.count(db, "SELECT COUNT(*) AS n FROM purchasingDocuments"), 3);
});

test("access by sensitivity: view for normal, financial for financial and tax, banking needs vendorBanking.view and the capability", async () => {
  const normal = (await upload(admin, { kind: "contract" })).body.document;
  const financial = (await upload(admin, { kind: "statement", name: "statement.pdf" })).body.document;
  const tax = (await upload(admin, { kind: "w9", name: "w9.pdf" })).body.document;

  // Banking documents can't even be uploaded while the capability is off.
  const off = await upload(admin, { kind: "banking_instructions", name: "bank.pdf" });
  assert.equal(off.status, 404);
  assert.equal(off.body.code, "area_off");
  await h.setFlag(db, admin.user, "vendor_banking", "write");
  const banking = (await upload(admin, { kind: "banking_instructions", name: "bank.pdf" })).body.document;
  assert.equal(banking.sensitivity, "banking");

  const viewer = await h.makeUser(db, ["purchasingDocuments.view"]);
  const finance = await h.makeUser(db, ["purchasingDocuments.view", "purchasingDocuments.financial"]);
  const banker = await h.makeUser(db, ["vendorBanking.view"]);

  assert.equal((await download(viewer, normal.id)).status, 200);
  const denied = await download(viewer, financial.id);
  assert.equal(denied.status, 403);
  assert.equal(denied.json().permission, "purchasingDocuments.financial");
  assert.equal((await download(viewer, tax.id)).status, 403);
  assert.equal((await download(viewer, banking.id)).status, 403);
  assert.equal((await download(finance, financial.id)).status, 200);
  assert.equal((await download(finance, tax.id)).status, 200);
  assert.equal((await download(finance, banking.id)).status, 403);
  assert.equal((await download(banker, banking.id)).status, 200);
  assert.equal((await download(banker, normal.id)).status, 403);

  // Listing shows only what the user may open; the rest is counted.
  const list = await app.request("GET", `/api/purchasing/documents?ownerType=vendor&ownerId=${vendor.id}`, { token: viewer.token });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((d) => d.id), [normal.id]);
  assert.equal(list.body.hiddenCount, 3);
  assert.equal((await app.request("GET", `/api/purchasing/documents/${financial.id}`, { token: viewer.token })).status, 403);

  // Turning the capability off hides banking documents again, from admins too.
  await h.setFlag(db, admin.user, "vendor_banking", "off");
  assert.equal((await download(banker, banking.id)).status, 404);
  assert.equal((await download(admin, banking.id)).status, 404);
  // And the vendors area off hides every vendor document.
  await h.setFlag(db, admin.user, "vendors", "off");
  assert.equal((await download(admin, normal.id)).status, 404);
});

test("sensitive reads are audited (banking also in vendorBankingAudit); normal reads are not", async () => {
  await h.setFlag(db, admin.user, "vendor_banking", "write");
  const normal = (await upload(admin, { kind: "contract" })).body.document;
  const tax = (await upload(admin, { kind: "w9", name: "w9.pdf" })).body.document;
  const banking = (await upload(admin, { kind: "banking_instructions", name: "bank.pdf" })).body.document;
  await download(admin, normal.id);
  await download(admin, tax.id);
  await download(admin, banking.id);
  const [events] = await db.sequelize.query("SELECT entityId, userId FROM purchasingEvents WHERE action = 'document.downloaded' ORDER BY id");
  assert.deepEqual(events.map((e) => Number(e.entityId)), [tax.id, banking.id]);
  assert.ok(events.every((e) => e.userId === admin.user.id));
  const [bankAudit] = await db.sequelize.query("SELECT action, userId FROM vendorBankingAudit");
  assert.deepEqual(bankAudit.map((r) => r.action), ["document_view"]);
});

test("upload needs the upload permission plus the permission for the sensitivity; delete is soft and needs a reason", async () => {
  const uploaderOnly = await h.makeUser(db, ["purchasingDocuments.upload", "purchasingDocuments.view"]);
  assert.equal((await upload(uploaderOnly, { kind: "contract" })).status, 201);
  const w9 = await upload(uploaderOnly, { kind: "w9", name: "w9.pdf" });
  assert.equal(w9.status, 403);
  assert.equal(w9.body.permission, "purchasingDocuments.financial");
  const viewerOnly = await h.makeUser(db, ["purchasingDocuments.view"]);
  assert.equal((await upload(viewerOnly)).status, 403);

  const doc = (await upload(admin, { kind: "statement", name: "s.pdf" })).body.document;
  const noReason = await app.request("DELETE", `/api/purchasing/documents/${doc.id}`, { token: admin.token, body: {} });
  assert.equal(noReason.status, 400);
  const del = await app.request("DELETE", `/api/purchasing/documents/${doc.id}`, { token: admin.token, body: { reason: "uploaded to the wrong vendor" } });
  assert.equal(del.status, 200);
  assert.equal(del.body.document.deletedReason, "uploaded to the wrong vendor");
  assert.equal((await download(admin, doc.id)).status, 404);
  const [[row]] = await db.sequelize.query("SELECT storageKey, deletedBy FROM purchasingDocuments WHERE id = :id", { replacements: { id: doc.id } });
  assert.equal(row.deletedBy, admin.user.id);
  assert.ok(fs.existsSync(path.join(ROOT, ...row.storageKey.split("/"))), "the file is kept after a soft delete");
  const list = await app.request("GET", `/api/purchasing/documents?ownerType=vendor&ownerId=${vendor.id}`, { token: admin.token });
  assert.ok(!list.body.items.some((d) => d.id === doc.id));
});

test("invoice documents follow the invoices area flag; the vendor-wide list checks each document's own area", async () => {
  const invoiceId = await h.legacyInvoice(db, vendor.id);
  const blocked = await upload(admin, { ownerType: "invoice", ownerId: invoiceId, kind: "vendor_invoice", name: "inv.pdf" });
  assert.equal(blocked.status, 404);
  await h.setFlag(db, admin.user, "invoices", "write");
  // Release 4: an invoice's files stay the Invoice Tracker's until the opening moves documents.proofs_attachments.
  const notYet = await upload(admin, { ownerType: "invoice", ownerId: invoiceId, kind: "vendor_invoice", name: "inv.pdf" });
  assert.equal(notYet.status, 409);
  assert.equal(notYet.body.code, "not_moved_to_purchasing");
  assert.equal(await db.sequelize.query("SELECT COUNT(*) AS n FROM purchasingDocuments", { plain: true }).then((r) => Number(r.n)), 0);
  await db.sequelize.query("UPDATE purchasingAuthority SET owner = 'service', stage = 'S5' WHERE writeType = 'documents.proofs_attachments'");
  const ok = await upload(admin, { ownerType: "invoice", ownerId: invoiceId, kind: "vendor_invoice", name: "inv.pdf" });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.document.vendorId, vendor.id);
  assert.equal(ok.body.document.sensitivity, "financial");
  const own = (await upload(admin, { kind: "contract" })).body.document;

  const listAll = () => app.request("GET", `/api/purchasing/documents?vendorId=${vendor.id}`, { token: admin.token });
  assert.deepEqual((await listAll()).body.items.map((d) => d.id).sort((a, b) => a - b), [ok.body.document.id, own.id].sort((a, b) => a - b));
  await h.setFlag(db, admin.user, "invoices", "off");
  const partial = await listAll();
  assert.deepEqual(partial.body.items.map((d) => d.id), [own.id]);
  assert.equal(partial.body.hiddenCount, 1);
});

test("the DocumentService is usable by other packages through public.js", async () => {
  const service = documentsPublic.createDocumentService({ sequelize: db.sequelize, root: ROOT });
  const doc = await service.store({ buffer: PDF, originalName: "remit.pdf", mimeType: "application/pdf", ownerType: "vendor", ownerId: vendor.id, kind: "remittance" }, admin.user);
  assert.equal(doc.sensitivity, "financial");
  const { stream } = await service.open(doc.id);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  assert.deepEqual(Buffer.concat(chunks), PDF);
  assert.deepEqual((await service.listByVendor(vendor.id)).map((d) => d.id), [doc.id]);
});

test("express.static on /uploads (as backend/index.js mounts it) never serves a stored document", async () => {
  const docs = [
    (await upload(admin, { kind: "w9", name: "w9.pdf" })).body.document,
    (await upload(admin, { kind: "contract", name: "contract.pdf" })).body.document,
  ];
  const [rows] = await db.sequelize.query("SELECT storageKey FROM purchasingDocuments WHERE id IN (:ids)", { replacements: { ids: docs.map((d) => d.id) } });
  fs.writeFileSync(path.join(UPLOADS, "public-check.txt"), "public file");
  // A plain (not dot-named) file inside the private folder, to pin how Express 4 treats dot-directories.
  fs.writeFileSync(path.join(ROOT, "plain-probe.txt"), "probe");
  const staticApp = await startApp((a) => {
    a.use("/uploads", express.static(UPLOADS)); // same call as backend/index.js: express.static(path.join(__dirname, 'uploads'))
    a.use("/uploads-fixed", express.static(UPLOADS, { dotfiles: "ignore" })); // the proposed shared fix
  });
  try {
    const pub = await fetch(`${staticApp.base}/uploads/public-check.txt`);
    assert.equal(pub.status, 200, "the static mount itself works");
    for (const { storageKey } of rows) {
      for (const url of [
        `/uploads/.purchasing-private/${storageKey}`,
        `/uploads/%2Epurchasing-private/${storageKey}`,
        `/uploads/.purchasing-private/${storageKey.replace(/\/\./, "/%2E")}`,
        `/uploads/.purchasing-private/${storageKey.split("/").slice(0, 2).join("/")}/`,
        `/uploads/.purchasing-private/`,
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const res = await fetch(`${staticApp.base}${url}`);
        assert.equal(res.status, 404, url);
      }
    }
    // Characterization: Express 4.21 / send 0.19 with default options ignores a dot only in the LAST segment, so a
    // plain file inside .purchasing-private IS served. This is why every stored file name starts with a dot.
    assert.equal((await fetch(`${staticApp.base}/uploads/.purchasing-private/plain-probe.txt`)).status, 200);
    // With { dotfiles: "ignore" } on the mount (proposed for backend/index.js), the whole folder is refused.
    assert.equal((await fetch(`${staticApp.base}/uploads-fixed/.purchasing-private/plain-probe.txt`)).status, 404);
    assert.equal((await fetch(`${staticApp.base}/uploads-fixed/public-check.txt`)).status, 200);
  } finally {
    await staticApp.close();
  }
});
