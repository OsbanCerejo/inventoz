"use strict";

// Phase 0 security, over HTTP against the test database with the real routers. For each route that was open or too
// loose, the outcome is checked three ways: no login (401), signed in without the permission (403), and signed in
// with it (let through: any answer but 401/403). Plus: audit entries can't be forged, the fulfillment migration keeps
// everyone's access, and /uploads is closed.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser } = require("../support/fixtures");
const { grant, keysOf, call } = require("./helpers");

let db;
let app;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/ebayAPI", require("../../routes/EbayAPI"));
    a.use("/ebayOrders", require("../../routes/EbayOrders"));
    a.use("/listings", require("../../routes/Listings"));
    a.use("/logs", require("../../routes/Logs"));
    a.use("/productDetails", require("../../routes/ProductDetails"));
    a.use("/sephora", require("../../routes/Sephora"));
    a.use("/tiktok/fulfillment", require("../../routes/tiktokFulfillment"));
    a.use("/whatnot/fulfillment", require("../../routes/whatnotFulfillment"));
    a.use("/invoice-tracker", require("../../routes/InvoiceTracker"));
  });
});
after(async () => {
  if (app) await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const letThrough = (res, what) => assert.ok(![401, 403].includes(res.status), `${what}: expected to pass the access check, got ${res.status}`);

/** [method, path, body, permission keys that let it through ("admin" = admins only)] */
const OPENED = [
  ["GET", "/ebayAPI/getItem?sku=TST-1", undefined, "admin"],
  ["POST", "/ebayAPI/updateQuantity", { sku: "TST-1", quantity: 1 }, "admin"],
  ["POST", "/ebayAPI/updatePrice", { sku: "TST-1", price: 1 }, "admin"],
  ["GET", "/ebayAPI/testebay", undefined, "admin"],
  ["GET", "/ebayAPI/bulk-migrate", undefined, "admin"],
  ["GET", "/ebayOrders/sync", undefined, "admin"],
  ["POST", "/listings", { sku: "TST-1" }, ["products.create"]],
  ["GET", "/listings/bySku?sku=TST-1", undefined, ["products.view"]],
  ["PUT", "/listings", { sku: "TST-1" }, ["products.edit"]],
  ["POST", "/listings/updateQuantities", [], "admin"],
  ["POST", "/logs/addLog", { type: "Product", action: "update", entityType: "product", entityId: "TST-1" }, []],
  ["GET", "/productDetails", undefined, ["products.view"]],
  ["GET", "/productDetails/bySku?sku=TST-1", undefined, ["products.view"]],
  ["GET", "/sephora/search?searchString=1", undefined, ["products.view"]],
  ["GET", "/sephora/getMoreDetails?productId=1", undefined, ["products.view"]],
];
// Routes that would reach eBay or start the old migration: only the refusals are checked (no admin call).
const NOT_CALLED_AS_ADMIN = new Set(["/ebayAPI/getItem", "/ebayAPI/testebay", "/ebayAPI/bulk-migrate", "/ebayOrders/sync", "/ebayAPI/updateQuantity", "/ebayAPI/updatePrice"]);

test("every route that had no login check now refuses strangers and people without the permission", async () => {
  const admin = await createUser(db, { role: "admin" });
  const nobody = await createUser(db, { role: "listing" }); // signed in, no permissions at all
  for (const [method, url, body, need] of OPENED) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await call(app, method, url, { body })).status, 401, `${method} ${url} without a login`);
    if (Array.isArray(need) && need.length === 0) continue; // any signed-in person
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await call(app, method, url, { body, token: nobody.token })).status, 403, `${method} ${url} without the permission`);
    if (need === "admin") {
      // eslint-disable-next-line no-await-in-loop
      const holder = await createUser(db, { role: "warehouse_l2" });
      // eslint-disable-next-line no-await-in-loop
      await grant(db, holder.user, ["products.view", "products.create", "products.edit"]);
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await call(app, method, url, { body, token: holder.token })).status, 403, `${method} ${url}: admins only`);
      if (!NOT_CALLED_AS_ADMIN.has(url.split("?")[0])) {
        // eslint-disable-next-line no-await-in-loop
        letThrough(await call(app, method, url, { body, token: admin.token }), `${method} ${url} as admin`);
      }
    } else {
      // eslint-disable-next-line no-await-in-loop
      const holder = await createUser(db, { role: "listing" });
      // eslint-disable-next-line no-await-in-loop
      await grant(db, holder.user, need);
      // eslint-disable-next-line no-await-in-loop
      letThrough(await call(app, method, url, { body, token: holder.token }), `${method} ${url} with ${need.join(", ")}`);
    }
  }
});

test("an audit entry is always in the signed-in person's name and dated now, whatever the body says", async () => {
  const clerk = await createUser(db, { role: "listing" });
  const res = await call(app, "POST", "/logs/addLog", {
    token: clerk.token,
    body: {
      type: "Product",
      action: "update",
      entityType: "product",
      entityId: "TST-AUDIT",
      userId: "999",
      timestamp: "2020-01-01T00:00:00.000Z",
      id: 123456,
      metaData: { note: "kept" },
    },
  });
  assert.equal(res.status, 200);
  const row = await db.Logs.findOne({ where: { entityId: "TST-AUDIT" } });
  assert.equal(row.userId, String(clerk.user.id));
  assert.notEqual(row.id, 123456);
  assert.ok(Math.abs(new Date(row.timestamp).getTime() - Date.now()) < 5 * 60 * 1000, "dated now, not 2020");
  const meta = typeof row.metaData === "string" ? JSON.parse(row.metaData) : row.metaData;
  assert.deepEqual(meta, { note: "kept" });
});

const SCAN_ROUTES = ["shipment", "scan-item", "scan-product", "close-shipment", "delete-link", "reset-unlinked-auction-scans"];

test("scanning, linking, unlinking and closing shipments need edit; view alone only looks", async () => {
  for (const [mount, resource] of [["/tiktok/fulfillment", "tiktokFulfillment"], ["/whatnot/fulfillment", "whatnotFulfillment"]]) {
    // eslint-disable-next-line no-await-in-loop
    const viewer = await createUser(db, { role: "packing" });
    // eslint-disable-next-line no-await-in-loop
    await grant(db, viewer.user, [`${resource}.view`]);
    // eslint-disable-next-line no-await-in-loop
    const packer = await createUser(db, { role: "packing" });
    // eslint-disable-next-line no-await-in-loop
    await grant(db, packer.user, [`${resource}.view`, `${resource}.edit`]);
    // eslint-disable-next-line no-await-in-loop
    letThrough(await call(app, "GET", `${mount}/summary`, { token: viewer.token }), `${mount}/summary with view`);
    for (const route of SCAN_ROUTES) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await call(app, "POST", `${mount}/${route}`, { token: viewer.token, body: {} })).status, 403, `${mount}/${route} with view only`);
      // eslint-disable-next-line no-await-in-loop
      letThrough(await call(app, "POST", `${mount}/${route}`, { token: packer.token, body: {} }), `${mount}/${route} with edit`);
    }
  }
});

test("the migration gives edit to everyone who has view today (not admins), and undoing it removes only those", async () => {
  const migration = require("../../migrations/20261213_security_010_fulfillment_edit");
  const qi = db.sequelize.getQueryInterface();
  const tiktokViewer = await createUser(db, { role: "packing" });
  await grant(db, tiktokViewer.user, ["tiktokFulfillment.view", "products.view"]);
  const both = await createUser(db, { role: "packing" });
  await grant(db, both.user, ["tiktokFulfillment.view", "whatnotFulfillment.view"]);
  const alreadyEdit = await createUser(db, { role: "packing" });
  await grant(db, alreadyEdit.user, ["whatnotFulfillment.view", "whatnotFulfillment.edit"]);
  const admin = await createUser(db, { role: "admin" });
  await grant(db, admin.user, ["tiktokFulfillment.view"]);
  const unrelated = await createUser(db, { role: "listing" });
  await grant(db, unrelated.user, ["products.view"]);

  await migration.up(qi);
  assert.deepEqual(await keysOf(db, tiktokViewer.user.id), ["products.view", "tiktokFulfillment.edit", "tiktokFulfillment.view"]);
  assert.deepEqual(await keysOf(db, both.user.id), ["tiktokFulfillment.edit", "tiktokFulfillment.view", "whatnotFulfillment.edit", "whatnotFulfillment.view"]);
  assert.deepEqual(await keysOf(db, alreadyEdit.user.id), ["whatnotFulfillment.edit", "whatnotFulfillment.view"]);
  assert.deepEqual(await keysOf(db, admin.user.id), ["tiktokFulfillment.view"]);
  assert.deepEqual(await keysOf(db, unrelated.user.id), ["products.view"]);

  const log = await db.Logs.findOne({ where: { type: "Security migration" } });
  const meta = typeof log.metaData === "string" ? JSON.parse(log.metaData) : log.metaData;
  assert.deepEqual(meta.granted["tiktokFulfillment.edit"], [tiktokViewer.user.id, both.user.id].sort((a, b) => a - b));
  assert.deepEqual(meta.granted["whatnotFulfillment.edit"], [both.user.id]);

  await migration.down(qi);
  assert.deepEqual(await keysOf(db, tiktokViewer.user.id), ["products.view", "tiktokFulfillment.view"]);
  assert.deepEqual(await keysOf(db, both.user.id), ["tiktokFulfillment.view", "whatnotFulfillment.view"]);
  assert.deepEqual(await keysOf(db, alreadyEdit.user.id), ["whatnotFulfillment.edit", "whatnotFulfillment.view"], "an edit they already had stays");
});

test("Invoice Tracker payments need Purchasing's record payments permission, not only invoice tracker edit", async () => {
  const editor = await createUser(db, { role: "accounts" });
  await grant(db, editor.user, ["invoiceTracker.view", "invoiceTracker.edit"]);
  const payer = await createUser(db, { role: "accounts" });
  await grant(db, payer.user, ["invoiceTracker.view", "invoiceTracker.edit", "payments.record"]);
  const routes = [
    ["POST", "/invoice-tracker/999999/partial-payments", { amount: 5, paymentDate: "2026-12-01" }],
    ["POST", "/invoice-tracker/999999/mark-paid", { paymentDate: "2026-12-01" }],
    ["DELETE", "/invoice-tracker/999999/partial-payments/1", undefined],
  ];
  for (const [method, url, body] of routes) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await call(app, method, url, { token: editor.token, body })).status, 403, `${method} ${url} with invoice tracker edit only`);
    // eslint-disable-next-line no-await-in-loop
    letThrough(await call(app, method, url, { token: payer.token, body }), `${method} ${url} with record payments`);
  }
  // Other invoice edits still need only invoice tracker edit.
  letThrough(await call(app, "POST", "/invoice-tracker/999999/reopen", { token: editor.token, body: {} }), "reopen with invoice tracker edit");
});

test("/uploads is closed: financial folders, loose files and hidden folders answer 404; only a named safe folder can stay open", async () => {
  const { mountClosedUploads, publicFoldersFrom } = require("../../core/uploadsAccess/closedUploads");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-uploads-"));
  try {
    const put = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    put("invoice-payment-proofs/proof.png", "proof");
    put("invoice-tracker-attachments/inv.pdf", "invoice");
    put("sales-invoices/s.pdf", "sale");
    put("pricelists/p.xlsx", "prices");
    put("PRICE LIST.xlsx", "loose");
    put(".purchasing-private/2026/12/doc", "private");
    put("product-images/a.jpg", "image");

    const folders = publicFoldersFrom(" product-images, pricelists, PriceLists, .purchasing-private, ../etc, invoice-payment-proofs ");
    assert.deepEqual(folders, ["product-images"], "the financial and hidden folders can't be reopened");

    const closed = await startApp((a) => mountClosedUploads(a, { uploadsDir: dir, publicFolders: [] }));
    const open = await startApp((a) => mountClosedUploads(a, { uploadsDir: dir, publicFolders: folders }));
    try {
      for (const p of ["invoice-payment-proofs/proof.png", "invoice-tracker-attachments/inv.pdf", "sales-invoices/s.pdf", "pricelists/p.xlsx", "PRICE%20LIST.xlsx", ".purchasing-private/2026/12/doc", "product-images/a.jpg", ""]) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await fetch(`${closed.base}/uploads/${p}`)).status, 404, `closed: ${p}`);
      }
      const img = await fetch(`${open.base}/uploads/product-images/a.jpg`);
      assert.equal(img.status, 200);
      assert.equal(await img.text(), "image");
      for (const p of ["Product-Images/a.jpg", "pricelists/p.xlsx", "invoice-payment-proofs/proof.png", "product-images/../pricelists/p.xlsx", "product-images/%2e%2e/pricelists/p.xlsx"]) {
        // eslint-disable-next-line no-await-in-loop
        assert.equal((await fetch(`${open.base}/uploads/${p}`)).status, 404, `open folder list: ${p}`);
      }
    } finally {
      await closed.close();
      await open.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(express); // express is the same package the server uses
});
