"use strict";

// The real server (index.js), started as production starts it but with jobs, email and outside connections off:
// one failed request answers "try again" and everything after it still works (speed fixes, group 1). The server talks
// to the database through a small relay here, so the connection can be cut and restored while it runs.

const env = require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { prepareDatabase, loadModels } = require("../../support/db");
const { createUser, createProduct } = require("../../support/fixtures");

let db;
let server;
let base;
let token;
const log = [];
let exitCode = null;
let relay;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Passes the database connection on; cut() drops every connection and refuses new ones until restore(). */
const startRelay = (port) => new Promise((resolve) => {
  const open = new Set();
  let cut = false;
  const relayServer = net.createServer((near) => {
    if (cut) { near.destroy(); return; }
    const far = net.connect(port, env.host);
    [[near, far], [far, near]].forEach(([a, b]) => {
      open.add(a);
      a.pipe(b);
      a.on("error", () => {});
      a.on("close", () => { open.delete(a); b.destroy(); });
    });
  });
  relayServer.listen(0, "127.0.0.1", () => resolve({
    port: relayServer.address().port,
    cut: () => { cut = true; open.forEach((s) => s.destroy()); },
    restore: () => { cut = false; },
    close: () => { open.forEach((s) => s.destroy()); relayServer.close(); },
  }));
});

before(async () => {
  await prepareDatabase();
  db = loadModels();
  token = (await createUser(db, { role: "admin" })).token;
  for (let i = 0; i < 60; i += 1) await createProduct(db, { sku: `TST-${100 + i}`, quantity: i }); // eslint-disable-line no-await-in-loop
  const url = new URL(env.url);
  relay = await startRelay(Number(url.port) || 3306);
  url.hostname = "127.0.0.1";
  url.port = String(relay.port);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["index.js"], {
    cwd: path.join(__dirname, "..", "..", ".."),
    env: { ...process.env, PORT: String(port), DATABASE_URL: url.toString(), INVENTOZ_SIDE_EFFECTS: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => log.push(String(d)));
  server.stderr.on("data", (d) => log.push(String(d)));
  server.on("exit", (code) => { exitCode = code; });
  for (let i = 0; i < 240; i += 1) {
    const r = await fetch(`${base}/health`).catch(() => null); // eslint-disable-line no-await-in-loop
    if (r && r.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 250)); // eslint-disable-line no-await-in-loop
  }
  throw new Error(`The server did not start:\n${log.join("").slice(-2000)}`);
});

after(async () => {
  server.kill();
  relay.close();
  await db.sequelize.close();
});

const get = (url) => fetch(base + url, { headers: { authorization: `Bearer ${token}` } });

test("a failed product search answers 500 and the server keeps running", async () => {
  const others = Array.from({ length: 10 }, () => get("/products/list?page=1&pageSize=50"));
  const failed = await get("/products/search?searchType=noSuchColumn&searchString=x");
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: "Something went wrong on the server. Please try again." });
  for (const r of await Promise.all(others)) assert.equal(r.status, 200);
  for (let i = 0; i < 12; i += 1) {
    assert.equal((await get("/products/search?searchType=noSuchColumn&searchString=x")).status, 500); // eslint-disable-line no-await-in-loop
  }
  const ok = await get("/products/search?searchType=sku&searchString=TST-1");
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).length, 60);
  assert.equal(exitCode, null);
  assert.match(log.join(""), /Request failed: GET \/products\/search/);
});

test("a real list arrives zipped and complete", async () => {
  const r = await get("/products/list?page=1&pageSize=50");
  assert.equal(r.headers.get("content-encoding"), "gzip");
  const body = await r.json();
  assert.equal(body.total, 60);
  assert.equal(body.rows.length, 50);
});

test("the database connection drops for a moment: requests are refused, nobody is signed out, and it recovers", async () => {
  const pages = ["/products/list?page=1&pageSize=50", "/products/lookup", "/products/search?searchType=sku&searchString=TST-1", "/auth/me"];
  const inFlight = Promise.all(Array.from({ length: 40 }, (_, i) => get(pages[i % pages.length])));
  relay.cut();
  for (const r of await inFlight) assert.ok([200, 500, 503].includes(r.status), `at the cut: ${r.status}`);
  for (const page of pages) {
    const r = await get(page); // eslint-disable-line no-await-in-loop
    assert.equal(r.status, 503, page); // not 401: the screens sign a person out on a 401
    assert.equal((await r.json()).code, "auth_check_failed"); // eslint-disable-line no-await-in-loop
  }
  relay.restore();
  // The first requests may still meet a dropped connection while the pool replaces them.
  const until = Date.now() + 5000;
  while ((await get(pages[0])).status !== 200 && Date.now() < until) await new Promise((r) => setTimeout(r, 100)); // eslint-disable-line no-await-in-loop
  for (let i = 0; i < 20; i += 1) assert.equal((await get(pages[i % pages.length])).status, 200, pages[i % pages.length]); // eslint-disable-line no-await-in-loop
  assert.equal(exitCode, null);
});

test("a wrong, missing or ended sign-in is still a 401", async () => {
  const url = `${base}/products/lookup`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: "Bearer not-a-token" } })).status, 401);
  await db.UserSession.update({ isActive: false, loggedOutAt: new Date() }, { where: {} });
  assert.equal((await get("/products/lookup")).status, 401);
});
