"use strict";

// /uploads access counts (core/uploadsAccess, migration 050): requests are served exactly as before, the
// counts are right and accumulate across writes, nothing is lost or double-counted when the table is missing
// or a write fails half-way, memory stays bounded, and odd input never breaks a request.

require("../../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const { prepareDatabase, reset, loadModels } = require("../../support/db");
const { createUploadsAccessCounter, folderOf, refererHostOf, agentOf, statusClassOf, dayOf } = require("../../../core/uploadsAccess");

let db;
let sequelize;
let dir;
const quiet = { warn: () => {} };
const APP = "https://inventoz-frontend.lprpnx.easypanel.host/products/12";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

before(async () => {
  await prepareDatabase();
  db = loadModels();
  sequelize = db.sequelize;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uploads-access-"));
  fs.mkdirSync(path.join(dir, "products"));
  fs.mkdirSync(path.join(dir, "invoices"));
  fs.mkdirSync(path.join(dir, ".purchasing-private"));
  fs.writeFileSync(path.join(dir, "products", "a.jpg"), "fake image bytes");
  fs.writeFileSync(path.join(dir, "invoices", "inv-1.pdf"), "fake pdf bytes");
  fs.writeFileSync(path.join(dir, ".purchasing-private", "secret.pdf"), "private");
  fs.writeFileSync(path.join(dir, "root.txt"), "root file");
});
beforeEach(() => reset());
after(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await sequelize.close();
});

/** The same wiring as index.js: the counter, then express.static with dotfiles ignored. */
const startApp = async (counter) => {
  const app = express();
  app.use("/uploads", counter.middleware);
  app.use("/uploads", express.static(dir, { dotfiles: "ignore" }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const get = (p, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: server.address().port, path: p, headers, agent: false }, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end();
    });
  return { get, close: () => new Promise((resolve) => server.close(resolve)) };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
const counts = async () =>
  (
    await sequelize.query(
      "SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, folder, refererHost, agent, statusClass, requests, examplePath FROM uploadsAccessDaily ORDER BY folder, refererHost, agent, statusClass"
    )
  )[0].map((r) => ({ ...r, requests: Number(r.requests) }));
const total = async () => (await counts()).reduce((s, r) => s + r.requests, 0);

test("labels: folder, referring site, client and status class", () => {
  assert.equal(folderOf("/products/a.jpg"), "products");
  assert.equal(folderOf("/products/sub/a.jpg"), "products");
  assert.equal(folderOf("/root.txt"), "(root)");
  assert.equal(folderOf("/"), "(root)");
  assert.equal(folderOf("/%E0%A4%A/x"), "%E0%A4%A"); // malformed escape kept as sent
  assert.equal(folderOf(`/${"x".repeat(200)}/a`).length, 64);
  assert.equal(refererHostOf(APP), "inventoz-frontend.lprpnx.easypanel.host");
  assert.equal(refererHostOf("https://WWW.EBAY.COM/itm/1?x=secret"), "www.ebay.com"); // host only, never the query
  assert.equal(refererHostOf(""), "(none)");
  assert.equal(refererHostOf("not a url"), "(invalid)");
  assert.equal(agentOf(CHROME), "browser");
  assert.equal(agentOf(GOOGLEBOT), "googlebot");
  assert.equal(agentOf("facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"), "facebookexternalhit");
  assert.equal(agentOf("curl/8.4.0"), "curl");
  assert.equal(agentOf("python-requests/2.31"), "python-requests");
  assert.equal(agentOf(""), "(none)");
  assert.equal(statusClassOf(200), "2xx");
  assert.equal(statusClassOf(304), "3xx");
  assert.equal(statusClassOf(404), "4xx");
  assert.equal(statusClassOf(undefined), "5xx");
  // The day is New York's: 03:00 UTC on Dec 5 is still Dec 4 there.
  assert.equal(dayOf(new Date("2026-12-05T03:00:00Z")), "2026-12-04");
  assert.equal(dayOf(new Date("2026-12-05T05:00:00Z")), "2026-12-05");
});

test("files are served exactly as before and every request is counted by folder, site, client and status", async () => {
  const counter = createUploadsAccessCounter({ sequelize, log: quiet });
  const app = await startApp(counter);
  try {
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
      assert.deepEqual(r, { status: 200, body: "fake image bytes" });
    }
    assert.deepEqual(await app.get("/uploads/products/a.jpg", { "user-agent": GOOGLEBOT }), { status: 200, body: "fake image bytes" });
    assert.equal((await app.get("/uploads/invoices/inv-1.pdf?download=1", { "user-agent": "curl/8.4.0" })).body, "fake pdf bytes");
    assert.equal((await app.get("/uploads/root.txt", { referer: APP, "user-agent": CHROME })).body, "root file");
    // Private documents stay hidden; the probe is counted.
    assert.equal((await app.get("/uploads/.purchasing-private/secret.pdf", { "user-agent": CHROME })).status, 404);
    assert.equal((await app.get("/uploads/invoices/missing.pdf", { referer: APP, "user-agent": CHROME })).status, 404);
    await settle();
    assert.deepEqual(await counter.flush(), { written: 6 });
    const day = dayOf(new Date());
    assert.deepEqual(await counts(), [
      { day, folder: ".purchasing-private", refererHost: "(none)", agent: "browser", statusClass: "4xx", requests: 1, examplePath: "/uploads/.purchasing-private/secret.pdf" },
      { day, folder: "(root)", refererHost: "inventoz-frontend.lprpnx.easypanel.host", agent: "browser", statusClass: "2xx", requests: 1, examplePath: "/uploads/root.txt" },
      { day, folder: "invoices", refererHost: "(none)", agent: "curl", statusClass: "2xx", requests: 1, examplePath: "/uploads/invoices/inv-1.pdf" },
      { day, folder: "invoices", refererHost: "inventoz-frontend.lprpnx.easypanel.host", agent: "browser", statusClass: "4xx", requests: 1, examplePath: "/uploads/invoices/missing.pdf" },
      { day, folder: "products", refererHost: "(none)", agent: "googlebot", statusClass: "2xx", requests: 1, examplePath: "/uploads/products/a.jpg" },
      { day, folder: "products", refererHost: "inventoz-frontend.lprpnx.easypanel.host", agent: "browser", statusClass: "2xx", requests: 3, examplePath: "/uploads/products/a.jpg" },
    ]);

    // A later write adds to the same rows instead of replacing them.
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    await settle();
    assert.deepEqual(await counter.flush(), { written: 1 });
    const row = (await counts()).find((r) => r.folder === "products" && r.agent === "browser");
    assert.equal(row.requests, 5);
    assert.equal(await total(), 10);
    assert.deepEqual(await counter.flush(), { written: 0 });
  } finally {
    await app.close();
  }
});

test("odd requests are still answered and counted: malformed escapes, bad referrer, no user agent", async () => {
  const counter = createUploadsAccessCounter({ sequelize, log: quiet });
  const app = await startApp(counter);
  try {
    const bad = await app.get("/uploads/%E0%A4%A", { referer: "not a url" });
    assert.ok([400, 404].includes(bad.status), `answered with ${bad.status}`);
    assert.equal((await app.get(`/uploads/products/${"y".repeat(300)}.jpg`, { referer: `https://${"h".repeat(250)}.example/` })).status, 404);
    await settle();
    await counter.flush();
    const rows = await counts();
    assert.equal(rows.length, 2);
    assert.ok(rows.some((r) => r.refererHost === "(invalid)" && r.agent === "(none)"));
    assert.ok(rows.every((r) => r.examplePath.length <= 255 && r.refererHost.length <= 190));
  } finally {
    await app.close();
  }
});

test("a missing table keeps the counts in memory and writes them once it exists, without loss or double counting", async () => {
  let failing = true;
  const flaky = {
    query: (...args) => {
      if (failing) return Promise.reject(Object.assign(new Error("Table 'uploadsAccessDaily' doesn't exist"), { original: { code: "ER_NO_SUCH_TABLE" } }));
      return sequelize.query(...args);
    },
  };
  const warnings = [];
  const counter = createUploadsAccessCounter({ sequelize: flaky, log: { warn: (m) => warnings.push(m) } });
  const app = await startApp(counter);
  try {
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    await settle();
    assert.deepEqual(await counter.flush(), { written: 0, kept: 1, problem: "ER_NO_SUCH_TABLE" });
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    await settle();
    await counter.flush(); // still failing: warned once only
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /kept in memory/);
    assert.equal(await total(), 0);
    failing = false;
    assert.deepEqual(await counter.flush(), { written: 1 });
    assert.equal(await total(), 2);
    assert.equal(counter.pendingRows(), 0);
  } finally {
    await app.close();
  }
});

test("a write that fails half-way keeps only the unwritten rows, so the totals stay exact", async () => {
  let calls = 0;
  const failSecond = {
    query: (...args) => {
      calls += 1;
      if (calls === 2) return Promise.reject(Object.assign(new Error("Lock wait timeout"), { original: { code: "ER_LOCK_WAIT_TIMEOUT" } }));
      return sequelize.query(...args);
    },
  };
  const counter = createUploadsAccessCounter({ sequelize: failSecond, chunkSize: 2, log: quiet });
  const app = await startApp(counter);
  try {
    for (const agent of ["a-tool/1", "b-tool/1", "c-tool/1", "d-tool/1", "e-tool/1"]) {
      // eslint-disable-next-line no-await-in-loop
      await app.get("/uploads/products/a.jpg", { "user-agent": agent });
    }
    await settle();
    const first = await counter.flush();
    assert.equal(first.written, 2);
    assert.equal(first.kept, 3);
    assert.equal(await total(), 2);
    assert.deepEqual(await counter.flush(), { written: 3 });
    assert.equal(await total(), 5);
    assert.equal((await counts()).length, 5);
  } finally {
    await app.close();
  }
});

test("memory stays bounded: past the limit, new combinations are counted together as (overflow)", async () => {
  const counter = createUploadsAccessCounter({ sequelize, maxKeys: 3, log: quiet });
  const app = await startApp(counter);
  try {
    for (let i = 0; i < 8; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await app.get("/uploads/products/a.jpg", { "user-agent": `tool${i}/1` });
    }
    await settle();
    assert.equal(counter.pendingRows(), 4); // 3 distinct + 1 overflow row
    await counter.flush();
    const rows = await counts();
    assert.equal(await total(), 8);
    assert.equal(rows.find((r) => r.agent === "(overflow)").requests, 5);
  } finally {
    await app.close();
  }
});

test("started, it writes on its own every interval; stop() writes what is left", async () => {
  const counter = createUploadsAccessCounter({ sequelize, flushMs: 50, log: quiet }).start();
  const app = await startApp(counter);
  try {
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    const deadline = Date.now() + 3000;
    // eslint-disable-next-line no-await-in-loop
    while ((await total()) < 1 && Date.now() < deadline) await settle();
    assert.equal(await total(), 1);
    await app.get("/uploads/products/a.jpg", { referer: APP, "user-agent": CHROME });
    await settle();
  } finally {
    await app.close();
    await counter.stop();
  }
  assert.equal(await total(), 2);
});
