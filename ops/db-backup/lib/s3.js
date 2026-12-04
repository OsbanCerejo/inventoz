"use strict";

// One S3 call: PUT an object (a file or a small buffer), signed with SigV4. Content-MD5 makes S3 itself
// refuse a body that arrived damaged; x-amz-content-sha256 is the signed hash of the same bytes.
// Objects up to 5 GB (a single PUT); the nightly dump is far below that.

const fs = require("fs");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { sign, uriEncode } = require("./sigv4");

const MAX_SINGLE_PUT = 5 * 1024 ** 3;

/** sha256 (hex), md5 (base64) and size of a file or buffer. */
const digestOf = async (source) => {
  const sha = crypto.createHash("sha256");
  const md5 = crypto.createHash("md5");
  let size = 0;
  if (Buffer.isBuffer(source)) {
    sha.update(source);
    md5.update(source);
    size = source.length;
  } else {
    for await (const chunk of fs.createReadStream(source)) {
      sha.update(chunk);
      md5.update(chunk);
      size += chunk.length;
    }
  }
  return { sha256: sha.digest("hex"), md5Base64: md5.digest("base64"), size };
};

const s3Error = (status, body) => {
  const code = (String(body).match(/<Code>([^<]+)<\/Code>/) || [])[1] || `HTTP ${status}`;
  const message = (String(body).match(/<Message>([^<]+)<\/Message>/) || [])[1] || "";
  return Object.assign(new Error(`S3 refused the upload: ${code}${message ? ` (${message})` : ""}`), { status, code, retryable: status >= 500 || status === 429 });
};

/**
 * PUT `body` (a file path or a Buffer) at `key`. With `endpoint` (tests) the URL is path-style
 * <endpoint>/<bucket>/<key>; otherwise https://<bucket>.s3.<region>.amazonaws.com/<key>.
 */
const putObject = async ({ bucket, region, key, body, contentType = "application/octet-stream", credentials, endpoint, now = () => new Date(), timeoutMs = 30 * 60 * 1000 }) => {
  const digest = await digestOf(body);
  if (digest.size > MAX_SINGLE_PUT) throw new Error(`The file is ${digest.size} bytes; a single upload is limited to 5 GB.`);
  const target = endpoint ? new URL(endpoint) : new URL(`https://${bucket}.s3.${region}.amazonaws.com`);
  const path = endpoint ? `/${bucket}/${key}` : `/${key}`;
  const signed = sign({
    method: "PUT",
    host: target.host,
    path,
    headers: {
      "content-length": String(digest.size),
      "content-md5": digest.md5Base64,
      "content-type": contentType,
      "x-amz-content-sha256": digest.sha256,
    },
    payloadHash: digest.sha256,
    region,
    service: "s3",
    credentials,
    date: now(),
  });
  const lib = target.protocol === "http:" ? http : https;
  const encodedPath = path.split("/").map(uriEncode).join("/");
  const result = await new Promise((resolve, reject) => {
    const req = lib.request(
      { method: "PUT", hostname: target.hostname, port: target.port || undefined, path: encodedPath, headers: signed.headers, timeout: timeoutMs },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          if (text.length < 4096) text += c;
        });
        res.on("end", () => (res.statusCode === 200 ? resolve({ etag: res.headers.etag || null }) : reject(s3Error(res.statusCode, text))));
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("S3 upload timed out."), { retryable: true })));
    req.on("error", (e) => reject(Object.assign(e, { retryable: e.retryable !== false })));
    if (Buffer.isBuffer(body)) req.end(body);
    else fs.createReadStream(body).on("error", reject).pipe(req);
  });
  return { ...result, ...digest, key };
};

/** Retries network errors, timeouts, 5xx and 429; never 4xx (wrong key, no permission, bad digest). */
const withRetries = async (fn, { attempts = 3, delaysMs = [5000, 30000], log = () => {} } = {}) => {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await fn(i + 1);
    } catch (error) {
      last = error;
      if (!error.retryable || i === attempts - 1) break;
      const wait = delaysMs[Math.min(i, delaysMs.length - 1)];
      log(`upload attempt ${i + 1} failed (${error.message}); retrying in ${Math.round(wait / 1000)} s`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw last;
};

module.exports = { putObject, withRetries, digestOf, MAX_SINGLE_PUT };
