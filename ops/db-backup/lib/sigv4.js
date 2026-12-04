"use strict";

// AWS Signature Version 4, header form. Written out here instead of using the AWS SDK so the backup image
// needs only Node and the MySQL tools. Checked against AWS's own signing test suite (test/sigv4.test.js).

const crypto = require("crypto");

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

/** RFC 3986: unreserved characters stay, everything else becomes %XX with upper-case hex. */
const uriEncode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The path as the caller means it (not yet encoded), each segment encoded once, slashes kept. */
const canonicalPath = (path) => (path || "/").split("/").map(uriEncode).join("/");

const canonicalQuery = (query = {}) =>
  Object.entries(query)
    .map(([k, v]) => [uriEncode(k), uriEncode(v === undefined || v === null ? "" : String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

/** 2015-08-30T12:36:00.000Z → 20150830T123600Z */
const amzDateOf = (date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/**
 * Signs a request. Every header given is signed; host and x-amz-date are added. `payloadHash` is the hex
 * sha256 of the body (or of "" when there is none). Returns the headers to send, including authorization.
 */
const sign = ({ method, host, path, query, headers = {}, payloadHash, region, service, credentials, date = new Date() }) => {
  if (!credentials || !credentials.accessKeyId || !credentials.secretAccessKey) throw new Error("Signing needs an access key id and a secret access key.");
  const amzDate = amzDateOf(date);
  const day = amzDate.slice(0, 8);
  const all = {};
  Object.entries(headers).forEach(([name, value]) => {
    all[name.toLowerCase()] = value;
  });
  all.host = host;
  all["x-amz-date"] = amzDate;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [method.toUpperCase(), canonicalPath(path), canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, region), service), "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return {
    headers: { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
    canonicalRequest,
    stringToSign,
    signature,
  };
};

module.exports = { sign, sha256Hex, uriEncode, canonicalPath, canonicalQuery, amzDateOf };
