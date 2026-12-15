"use strict";

// One failed request must not stop the server (core/http/asyncErrors.js). No database needed. Without the fix, each
// "fails" route below ends this whole test process, as it ended the server.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { installAsyncErrors, passAsyncErrors, answerAsyncErrors } = require("../../../core/http/asyncErrors");
const { zipAnswers } = require("../../../core/http/zipAnswers");

const AGAIN = { error: "Something went wrong on the server. Please try again." };
const big = { rows: Array.from({ length: 3000 }, (_, i) => ({ i, name: "Eau de Parfum" })) };
const boom = async () => { throw new Error("no database connection"); };
// A file upload's middleware: calls back later, outside Express.
const upload = (req, res, done) => setImmediate(() => done(null));

let server;
let base;
const logged = [];
const realError = console.error;

before(async () => {
  console.error = (...args) => { logged.push(args); };
  installAsyncErrors();
  installAsyncErrors(); // a second call changes nothing
  const app = express();
  app.use(zipAnswers({ env: {} }));
  app.get("/ok", async (req, res) => res.json({ ok: true }));
  app.get("/fails", async (req, res) => { await boom(); res.json({}); });
  app.get("/fails/with-nothing", async () => Promise.reject()); // eslint-disable-line prefer-promise-reject-errors
  app.get("/fails/with-word", async () => Promise.reject("route")); // eslint-disable-line prefer-promise-reject-errors
  app.get("/fails/with-word", (req, res) => res.json({ wrong: "the next route ran" }));
  app.get("/middleware", async (req, res, next) => { await boom(); next(); }, (req, res) => res.json({}));
  app.get("/passes", async (req, res, next) => { await null; req.seen = 1; next(); }, async (req, res) => res.json({ seen: req.seen }));
  app.get("/handled", async (req, res) => {
    try { await boom(); } catch (error) { res.status(418).json({ error: error.message }); }
  });
  app.get("/late", async (req, res) => { res.json({ ok: true }); await boom(); });
  app.get("/late-big", async (req, res) => { res.json(big); await boom(); });
  app.get("/half", async (req, res) => { res.write("half an ans"); await boom(); });
  app.post("/upload", (req, res, next) => upload(req, res, passAsyncErrors(req, next, async () => { await boom(); })));
  app.post("/upload-ok", (req, res, next) => upload(req, res, passAsyncErrors(req, next, async (e) => { await null; res.json({ saved: true, e }); })));
  app.get("/thrown", () => { throw new Error("thrown at once"); });
  app.get("/passed-on", (req, res, next) => { const e = new Error("not found here"); e.status = 404; next(e); });
  const own = express.Router();
  own.get("/fails", async () => boom());
  own.use((error, req, res, next) => res.status(503).json({ error: "own handler", code: error.message })); // eslint-disable-line no-unused-vars
  app.use("/own", own);
  app.use(answerAsyncErrors);
  server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  console.error = realError;
  server.closeAllConnections();
  server.close();
});

const get = async (path, options) => {
  const r = await fetch(base + path, options);
  const text = await r.text();
  let body = text;
  try { body = JSON.parse(text); } catch (error) { /* not JSON */ }
  return { status: r.status, body };
};

test("a handler that fails answers 500 with a plain message, and the server keeps working", async () => {
  for (const path of ["/fails", "/fails/with-nothing", "/fails/with-word", "/middleware"]) {
    logged.length = 0;
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await get(`${path}?buyer=private`), { status: 500, body: AGAIN }, path);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], `Request failed: GET ${path}`); // the log names the request, not what was searched for
    assert.ok(logged[0][1] instanceof Error);
  }
  assert.deepEqual(await get("/ok"), { status: 200, body: { ok: true } });
});

test("a failed file upload answers 500; a good one is unchanged", async () => {
  assert.deepEqual(await get("/upload", { method: "POST" }), { status: 500, body: AGAIN });
  assert.deepEqual(await get("/upload-ok", { method: "POST" }), { status: 200, body: { saved: true, e: null } });
});

test("an error after the answer went out leaves the answer whole", async () => {
  assert.deepEqual(await get("/late"), { status: 200, body: { ok: true } });
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await get("/late-big"), { status: 200, body: big });
  }
});

test("half an answer is cut off, never shown as complete", async () => {
  await assert.rejects(get("/half"));
  assert.deepEqual(await get("/ok"), { status: 200, body: { ok: true } });
});

test("what already worked is unchanged: own catch, next(), thrown at once, next(error), a router's own handler", async () => {
  assert.deepEqual(await get("/handled"), { status: 418, body: { error: "no database connection" } });
  assert.deepEqual(await get("/passes"), { status: 200, body: { seen: 1 } });
  // These two reach Express's own handler, as before: an HTML page with the error's status.
  const thrown = await get("/thrown");
  assert.equal(thrown.status, 500);
  assert.match(thrown.body, /<!DOCTYPE html>/);
  const passedOn = await get("/passed-on");
  assert.equal(passedOn.status, 404);
  assert.match(passedOn.body, /<!DOCTYPE html>/);
  assert.deepEqual(await get("/own/fails"), { status: 503, body: { error: "own handler", code: "no database connection" } });
  assert.equal((await get("/nowhere")).status, 404);
});
