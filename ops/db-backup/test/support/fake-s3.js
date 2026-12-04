"use strict";

// A stand-in for S3 in tests. It accepts path-style PUTs and is strict the way S3 is: the signature is
// recomputed from the signed headers (wrong secret → 403 SignatureDoesNotMatch), content-md5 and
// x-amz-content-sha256 must match the bytes received, and the payload headers must be among the signed ones.
// failPlan injects errors for the next PUTs (e.g. [500, 500] or [403]).
//
// In a container: node fake-s3.js   (FAKE_S3_PORT, FAKE_S3_DATA, FAKE_S3_KEY_ID, FAKE_S3_SECRET, FAKE_S3_FAIL_PLAN)

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { sign } = require("../../lib/sigv4");

const createFakeS3 = ({ dataDir, credentials, region = "us-east-1", failPlan = [] }) => {
  const plan = [...failPlan];
  const received = [];
  const errorXml = (code, message) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
  const server = http.createServer(async (req, res) => {
    const reply = (status, code, message) => {
      res.writeHead(status, { "content-type": "application/xml" });
      res.end(errorXml(code, message));
    };
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      if (req.method !== "PUT") return reply(405, "MethodNotAllowed", "PUT only");
      const injected = plan.shift();
      if (injected) return reply(injected, injected === 403 ? "AccessDenied" : "InternalError", "injected by the test");
      const sha = crypto.createHash("sha256").update(body).digest("hex");
      const md5 = crypto.createHash("md5").update(body);
      const md5Hex = md5.copy().digest("hex");
      if (req.headers["x-amz-content-sha256"] !== sha) return reply(400, "XAmzContentSHA256Mismatch", "payload hash mismatch");
      if (req.headers["content-md5"] !== md5.digest("base64")) return reply(400, "BadDigest", "content-md5 mismatch");
      const m = String(req.headers.authorization || "").match(
        /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/
      );
      if (!m) return reply(400, "AuthorizationHeaderMalformed", "bad authorization header");
      const names = m[4].split(";");
      for (const required of ["content-md5", "host", "x-amz-content-sha256", "x-amz-date"]) {
        if (!names.includes(required)) return reply(400, "AccessDenied", `${required} must be signed`);
      }
      const headers = {};
      names.filter((n) => n !== "host" && n !== "x-amz-date").forEach((n) => {
        headers[n] = req.headers[n];
      });
      const d = String(req.headers["x-amz-date"]);
      const date = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
      const objectPath = decodeURIComponent(req.url.split("?")[0]);
      const expected = sign({ method: "PUT", host: req.headers.host, path: objectPath, headers, payloadHash: sha, region: m[3], service: "s3", credentials: { accessKeyId: m[1], secretAccessKey: credentials.secretAccessKey }, date });
      if (m[1] !== credentials.accessKeyId || m[3] !== region || expected.signature !== m[5]) return reply(403, "SignatureDoesNotMatch", "signature mismatch");
      const target = path.resolve(dataDir, `.${objectPath}`);
      if (!target.startsWith(path.resolve(dataDir) + path.sep)) return reply(400, "InvalidURI", "outside the bucket folder");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
      received.push({ key: objectPath, size: body.length, contentType: req.headers["content-type"] });
      process.stdout.write(`PUT ${objectPath} ${body.length}\n`);
      res.writeHead(200, { etag: `"${md5Hex}"` });
      return res.end();
    } catch (error) {
      return reply(500, "InternalError", error.message);
    }
  });
  return {
    server,
    received,
    listen: (port = 0, host = "127.0.0.1") => new Promise((resolve) => server.listen(port, host, () => resolve(`http://${host}:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

if (require.main === module) {
  const s3 = createFakeS3({
    dataDir: process.env.FAKE_S3_DATA || "/data",
    credentials: { accessKeyId: process.env.FAKE_S3_KEY_ID, secretAccessKey: process.env.FAKE_S3_SECRET },
    region: process.env.FAKE_S3_REGION || "us-east-1",
    failPlan: String(process.env.FAKE_S3_FAIL_PLAN || "")
      .split(",")
      .filter(Boolean)
      .map(Number),
  });
  s3.listen(Number(process.env.FAKE_S3_PORT || 9000), "0.0.0.0").then((url) => process.stdout.write(`fake S3 listening on ${url}\n`));
}

module.exports = { createFakeS3 };
