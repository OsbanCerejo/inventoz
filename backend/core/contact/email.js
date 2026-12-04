"use strict";

// Email address check for contact records: one address, a plausible domain with a dot, 254 characters at most.
// The domain is lower-cased; the local part is kept as typed. Empty input → null.

const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const invalid = (field) => Object.assign(new Error(`${field} is not a valid email address.`), { status: 400, code: "invalid_email", field });

const normalizeEmail = (input, { field = "email" } = {}) => {
  if (input === null || input === undefined) return null;
  const text = String(input).trim();
  if (!text) return null;
  if (text.length > 254) throw invalid(field);
  const at = text.lastIndexOf("@");
  if (at < 1 || at !== text.indexOf("@")) throw invalid(field);
  const local = text.slice(0, at);
  const domain = text.slice(at + 1).toLowerCase();
  if (local.length > 64 || !LOCAL.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) {
    throw invalid(field);
  }
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || !/^[a-z]{2,63}$/.test(labels[labels.length - 1])) {
    throw invalid(field);
  }
  return `${local}@${domain}`;
};

module.exports = { normalizeEmail };
