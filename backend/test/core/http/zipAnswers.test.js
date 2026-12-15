"use strict";

// Zipped JSON answers (core/http/zipAnswers.js). No database needed. Every check compares with the same routes served
// without zipping: the browser must end up with exactly the same answer.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const zlib = require("node:zlib");
const express = require("express");
const cors = require("cors");
const { zipAnswers } = require("../../../core/http/zipAnswers");

const big = { rows: Array.from({ length: 400 }, (_, i) => ({ sku: `TST-${i}`, itemName: `Eau de Parfum Café Noël ${i} 香水 “x”` })) };
const seen = { finished: 0, sentAtOnce: null, second: null };

const build = (zip) => {
  const app = express();
  app.use(cors({ origin: (origin, cb) => cb(null, true), credentials: true }));
  if (zip) app.use(zip);
  app.use((req, res, next) => {
    res.on("finish", () => { seen.finished += 1; });
    next();
  });
  app.get("/big", (req, res) => res.json(big));
  app.get("/small", (req, res) => res.json({ ok: true }));
  app.get("/refused", (req, res) => res.status(409).json({ error: "QUANTITY_CHANGED", ...big }));
  app.get("/numbered/:n", (req, res) => res.json({ n: req.params.n, pad: req.params.n.repeat(3000) }));
  app.get("/twice", (req, res) => {
    res.json(big);
    seen.sentAtOnce = res.headersSent;
    try {
      res.status(500).json({ error: "late" });
    } catch (error) {
      seen.second = error.code;
    }
  });
  app.get("/csv", (req, res) => { res.setHeader("Content-Type", "text/csv"); res.send("sku,qty\n".repeat(1000)); });
  app.get("/pdf", (req, res) => { res.setHeader("Content-Type", "application/pdf"); res.send(Buffer.alloc(5000, 7)); });
  app.get("/pieces", (req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.write('{"a":"');
    res.write("x".repeat(3000));
    res.end('"}');
  });
  app.get("/nothing", (req, res) => res.status(204).end());
  app.get("/auth/me", (req, res) => res.json(big));
  app.get("/authors", (req, res) => res.json(big));
  return app;
};

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });

/** The answer as it travels: nothing is unzipped on the way in. */
const raw = (server, path, { headers = {}, method = "GET", agent } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path, method, headers, agent }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });

const GZIP = { "accept-encoding": "gzip, deflate, br" };
let zipped;
let plain;

before(async () => {
  zipped = await listen(build(zipAnswers({ env: {} })));
  plain = await listen(build(null));
});

after(() => {
  zipped.closeAllConnections();
  plain.closeAllConnections();
  zipped.close();
  plain.close();
});

test("a big JSON answer arrives zipped, and unzips to exactly the same bytes", async () => {
  const a = await raw(zipped, "/big", { headers: { ...GZIP, origin: "http://example.test" } });
  const b = await raw(plain, "/big", { headers: { ...GZIP, origin: "http://example.test" } });
  assert.equal(a.status, 200);
  assert.equal(a.headers["content-encoding"], "gzip");
  assert.ok(a.body.length < b.body.length / 4, `${a.body.length} of ${b.body.length}`);
  assert.deepEqual(zlib.gunzipSync(a.body), b.body);
  assert.equal(a.headers["content-type"], b.headers["content-type"]);
  assert.equal(a.headers.etag, b.headers.etag);
  assert.equal(a.headers["access-control-allow-origin"], "http://example.test");
  assert.equal(a.headers["access-control-allow-credentials"], "true");
  assert.match(a.headers.vary, /Origin/);
  assert.match(a.headers.vary, /Accept-Encoding/);
});

test("fetch, as the browser uses it, reads the same answer", async () => {
  const r = await fetch(`http://127.0.0.1:${zipped.address().port}/big`);
  assert.equal(r.headers.get("content-encoding"), "gzip");
  assert.deepEqual(await r.json(), big);
});

test("a client that can't unzip gets the plain answer, with its length", async () => {
  for (const headers of [{}, { "accept-encoding": "identity" }, { "accept-encoding": "gzip;q=0" }, { "accept-encoding": "br" }]) {
    // eslint-disable-next-line no-await-in-loop
    const a = await raw(zipped, "/big", { headers });
    // eslint-disable-next-line no-await-in-loop
    const b = await raw(plain, "/big", { headers });
    assert.equal(a.headers["content-encoding"], undefined);
    assert.equal(a.headers["content-length"], b.headers["content-length"]);
    assert.deepEqual(a.body, b.body);
  }
});

test("small answers, files, CSV, answers sent in pieces, empty answers and /auth go out exactly as before", async () => {
  for (const path of ["/small", "/csv", "/pdf", "/pieces", "/nothing", "/auth/me"]) {
    // eslint-disable-next-line no-await-in-loop
    const a = await raw(zipped, path, { headers: GZIP });
    // eslint-disable-next-line no-await-in-loop
    const b = await raw(plain, path, { headers: GZIP });
    delete a.headers.date;
    delete b.headers.date;
    assert.deepEqual(a, b, path);
  }
  assert.equal((await raw(zipped, "/authors", { headers: GZIP })).headers["content-encoding"], "gzip");
});

test("the status stays, and an unchanged answer is still a 304 with no body", async () => {
  const refused = await raw(zipped, "/refused", { headers: GZIP });
  assert.equal(refused.status, 409);
  assert.equal(JSON.parse(zlib.gunzipSync(refused.body)).error, "QUANTITY_CHANGED");
  const first = await raw(zipped, "/big", { headers: GZIP });
  const again = await raw(zipped, "/big", { headers: { ...GZIP, "if-none-match": first.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  const head = await raw(zipped, "/big", { headers: GZIP, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
});

test("code that answers twice is refused as before, and the first answer arrives whole", async () => {
  const before2 = seen.finished;
  const a = await raw(zipped, "/twice", { headers: GZIP });
  assert.equal(seen.sentAtOnce, true);
  assert.equal(seen.second, "ERR_HTTP_HEADERS_SENT");
  assert.equal(a.status, 200);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(a.body)), big);
  assert.equal(seen.finished, before2 + 1);
});

test("many answers at once on kept-open connections never mix", async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => raw(zipped, `/numbered/${i}`, { headers: GZIP, agent })));
  answers.forEach((a, i) => {
    const body = JSON.parse(a.headers["content-encoding"] === "gzip" ? zlib.gunzipSync(a.body) : a.body);
    assert.equal(body.n, String(i));
    assert.equal(body.pad, String(i).repeat(3000));
  });
  agent.destroy();
});

test("a browser that leaves before the answer arrives does no harm", async () => {
  await Promise.all(
    Array.from({ length: 30 }, (_, i) => new Promise((resolve) => {
      const req = http.get({ host: "127.0.0.1", port: zipped.address().port, path: "/big", headers: GZIP });
      req.on("error", resolve);
      req.on("response", (res) => { res.destroy(); resolve(); });
      setTimeout(() => { req.destroy(); resolve(); }, i % 5);
    }))
  );
  assert.deepEqual(JSON.parse(zlib.gunzipSync((await raw(zipped, "/big", { headers: GZIP })).body)), big);
});

test("ZIP_ANSWERS=off sends everything plain", async () => {
  const off = await listen(build(zipAnswers({ env: { ZIP_ANSWERS: "Off" } })));
  const a = await raw(off, "/big", { headers: GZIP });
  const b = await raw(plain, "/big", { headers: GZIP });
  assert.equal(a.headers["content-encoding"], undefined);
  assert.deepEqual(a.body, b.body);
  off.closeAllConnections();
  off.close();
});
