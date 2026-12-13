"use strict";

// Shared helpers for the Phase 0 security tests: give a test user permissions by key, and call routes with any
// headers (cookies included), which test/support/http.js's request() doesn't do.

const PermissionService = require("../../Services/PermissionService");

/** Gives `user` exactly these permission keys (replacing what they had). */
const grant = async (db, user, keys) => {
  const rows = await db.Permission.findAll({ where: { key: keys } });
  const found = new Set(rows.map((r) => r.key));
  const missing = keys.filter((k) => !found.has(k));
  if (missing.length) throw new Error(`Unknown permission keys in the test: ${missing.join(", ")}`);
  await db.UserPermission.destroy({ where: { userId: user.id } });
  if (rows.length) {
    await db.UserPermission.bulkCreate(rows.map((p) => ({ userId: user.id, permissionId: p.id, allowed: true })));
  }
  PermissionService.clearUserCache(user.id);
};

/** The keys a user holds now, from the database. */
const keysOf = async (db, userId) => {
  const rows = await db.UserPermission.findAll({
    where: { userId, allowed: true },
    include: [{ model: db.Permission, as: "permission", required: true }],
  });
  return rows.map((r) => r.permission.key).sort();
};

/** fetch() against a started test app with optional token, cookie and body; returns { status, body, headers }. */
const call = async (app, method, path, { token, cookie, body, headers = {} } = {}) => {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  if (token) h.authorization = `Bearer ${token}`;
  if (cookie) h.cookie = cookie;
  const res = await fetch(app.base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (error) {
    json = text;
  }
  return { status: res.status, body: json, headers: res.headers };
};

/** The refresh cookie a response set, as a Cookie header value ("refreshToken=..."), or null. */
const refreshCookieFrom = (res) => {
  const all = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")];
  const raw = all.filter(Boolean).find((c) => c.startsWith("refreshToken=") && !c.startsWith("refreshToken=;"));
  return raw ? raw.split(";")[0] : null;
};

module.exports = { grant, keysOf, call, refreshCookieFrom };
