"use strict";

// Zips the server's JSON answers (speed fixes, group 1). A list of products is 5 to 15 times smaller zipped, so it
// arrives sooner on the warehouse Wi-Fi. The browser unzips it by itself; the screens see the same answer.
//
// Only touched: JSON answers of 1 KB or more, sent in one piece (res.json / res.send), to a client that says it accepts
// gzip. Everything else goes out exactly as before: small answers, files, pictures, PDFs, CSV and zip downloads,
// "not changed" answers (304), and the sign-in routes (/auth).
//
// The headers go out at once, as they do without zipping, so code that checks res.headersSent or tries to answer twice
// sees the same thing. The zipping itself runs outside the main thread and doesn't hold up other requests.
//
// ZIP_ANSWERS=off in the environment turns it off at the next start, without a deploy.

const zlib = require("zlib");

const MIN_BYTES = 1024;
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b/i;

const zipping = new WeakSet();

/** True once the whole answer was handed over: sent, or on its way through the zipper. */
const answeredInFull = (res) => res.writableEnded || zipping.has(res);

const zipAnswers = ({ env = process.env, minBytes = MIN_BYTES } = {}) => {
  if (String(env.ZIP_ANSWERS || "").trim().toLowerCase() === "off") return (req, res, next) => next();

  return (req, res, next) => {
    if (/^\/auth(\/|\?|$)/i.test(req.originalUrl || req.url || "")) return next();
    const plainEnd = res.end;

    res.end = function endZipped(chunk, encoding, callback) {
      if (zipping.has(res)) return res; // already answered
      const whole = typeof chunk === "string" || Buffer.isBuffer(chunk);
      if (
        !whole ||
        res.headersSent ||
        req.method === "HEAD" ||
        res.statusCode === 204 ||
        res.statusCode === 206 ||
        res.statusCode === 304 ||
        res.getHeader("Content-Encoding") ||
        !JSON_TYPE.test(String(res.getHeader("Content-Type") || ""))
      ) {
        return plainEnd.apply(res, arguments); // eslint-disable-line prefer-rest-params
      }
      const body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
      if (body.length < minBytes) return plainEnd.apply(res, arguments); // eslint-disable-line prefer-rest-params

      res.vary("Accept-Encoding");
      if (!req.acceptsEncodings("gzip")) return plainEnd.apply(res, arguments); // eslint-disable-line prefer-rest-params

      const done = [encoding, callback].find((a) => typeof a === "function");
      zipping.add(res);
      res.setHeader("Content-Encoding", "gzip");
      res.removeHeader("Content-Length"); // the zipped size isn't known yet
      res.writeHead(res.statusCode);
      zlib.gzip(body, (error, zipped) => {
        if (error) {
          // Can't happen with a plain buffer short of no memory; the headers are out, so cut this answer off.
          console.error("Zipping an answer failed:", error.message);
          res.destroy();
          return;
        }
        plainEnd.call(res, zipped, done);
      });
      return res;
    };
    return next();
  };
};

module.exports = { zipAnswers, answeredInFull };
