"use strict";

// Small, readable test data. Every value is invented; nothing comes from a real customer or vendor.

const crypto = require("crypto");
const { createAccessToken } = require("../../utils/authTokens");
const PermissionService = require("../../Services/PermissionService");

let counter = 0;
const next = () => {
  counter += 1;
  return counter;
};

const createUser = async (db, { role = "admin", name } = {}) => {
  const n = next();
  const user = await db.User.create({
    name: name || `Test ${role} ${n}`,
    username: `test_${role}_${n}`,
    email: `test_${role}_${n}@example.test`,
    password: `test-password-${n}`,
    role,
    isActive: true,
  });
  // Ids are reused after reset(), so a permission set cached for an earlier test's user must not carry over.
  PermissionService.clearUserCache(user.id);
  // Every access token names an open session (Phase 0 security), as a real sign-in does.
  const sessionId = await createSession(db, user);
  return { user, token: createAccessToken(user, sessionId), sessionId };
};

/** An open session row for the user, as POST /auth/login makes; returns its id. */
const createSession = async (db, user) => {
  const sessionId = crypto.randomUUID();
  const now = new Date();
  await db.UserSession.create({ sessionId, userId: user.id, deviceName: "Test", loginAt: now, lastSeenAt: now, isActive: true });
  return sessionId;
};

const createProduct = async (db, { sku, quantity = 0, itemName = "Test Eau de Parfum", brand = "Test Brand" } = {}) =>
  db.Products.create({
    sku: sku || `TST-${next()}`,
    brand,
    itemName,
    sizeOz: "3.4",
    sizeMl: "100",
    category: "Fragrance",
    quantity,
  });

module.exports = { createUser, createSession, createProduct };
