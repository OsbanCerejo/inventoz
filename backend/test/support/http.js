"use strict";

// A minimal Express app around the routers under test, on a random loopback port. It never loads
// index.js, so no scheduled job, startup task or other router is started.

const express = require("express");

const startApp = async (mount) => {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const request = async (method, path, { token, body } = {}) => {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (error) {
      json = text;
    }
    return { status: res.status, body: json };
  };

  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    });

  return { base, request, close };
};

module.exports = { startApp };
