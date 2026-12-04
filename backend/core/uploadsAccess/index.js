"use strict";

// Counts requests to /uploads (addendum R1.1): which folder, from which website's pages, by what kind of
// client, with what result. The owner reads 14 days of counts before /uploads stops being public
// (docs/purchasing/runbooks/uploads-access.md).
//
// It never changes or slows a request: the details are read when the request arrives, the count is added in
// memory when the response ends, and the counts are written once a minute. If the table is missing (the
// backend started before `npm run migrate`) or the database is down, the counts stay in memory (bounded) and
// are written later. Up to one minute of counts can be lost at a restart.
//
// Kept: day (New York), first folder under /uploads, the referring site's host name, a client label
// (browser, a bot's name, or a tool's name), status class, and one example path. Not kept: IP addresses,
// user ids, query strings, full referring URLs.

const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const dayOf = (date) => DAY.format(date); // en-CA formats as YYYY-MM-DD

// eslint-disable-next-line no-control-regex
const clean = (value, max) => String(value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max);

/** "/products/abc.jpg" (relative to the /uploads mount) → "products". A file directly in uploads → "(root)". */
const folderOf = (path) => {
  const parts = String(path || "").split("/").filter(Boolean);
  if (parts.length <= 1) return "(root)";
  let segment = parts[0];
  try {
    segment = decodeURIComponent(segment);
  } catch {
    // keep it as sent
  }
  return clean(segment, 64) || "(root)";
};

/** The host name of the page that linked the file, or (none) when the client sent no referrer. */
const refererHostOf = (referer) => {
  if (!referer) return "(none)";
  try {
    return clean(new URL(String(referer)).host.toLowerCase(), 190) || "(none)";
  } catch {
    return "(invalid)";
  }
};

const BOT = /([a-z0-9._-]*(?:bot|crawler|spider|slurp|facebookexternalhit)[a-z0-9._-]*)/i;
/** "browser", a bot's own name (googlebot, facebookexternalhit…), or a tool's first word (curl, python-requests…). */
const agentOf = (userAgent) => {
  const s = String(userAgent || "").trim();
  if (!s) return "(none)";
  const bot = s.match(BOT);
  if (bot) return clean(bot[1].toLowerCase(), 60);
  if (/^Mozilla\//.test(s)) return "browser";
  return clean(s.split(/[\s/;(]/)[0].toLowerCase(), 60) || "(other)";
};

const statusClassOf = (status) => `${Math.min(5, Math.max(1, Math.floor(Number(status) / 100) || 5))}xx`;

const OVERFLOW = { folder: "(overflow)", refererHost: "(overflow)", agent: "(overflow)" };
const keyOf = (e) => [e.day, e.folder, e.refererHost, e.agent, e.statusClass].join("\u0001");

const createUploadsAccessCounter = ({ sequelize, flushMs = 60 * 1000, maxKeys = 5000, chunkSize = 500, now = () => new Date(), log = console } = {}) => {
  let pending = new Map();
  let timer = null;
  let flushing = null;
  let lastProblem = null;

  const add = (entry, n) => {
    let e = entry;
    let key = keyOf(e);
    // Bounded memory: past maxKeys distinct rows, new combinations are counted together as (overflow).
    if (!pending.has(key) && pending.size >= maxKeys) {
      e = { ...e, ...OVERFLOW };
      key = keyOf(e);
    }
    const current = pending.get(key);
    if (current) {
      current.requests += n;
      current.examplePath = e.examplePath;
    } else {
      pending.set(key, { ...e, requests: n });
    }
  };

  const middleware = (req, res, next) => {
    let seen = null;
    try {
      seen = {
        day: dayOf(now()),
        folder: folderOf(req.path),
        refererHost: refererHostOf(req.get("referer")),
        agent: agentOf(req.get("user-agent")),
        examplePath: clean(String(req.originalUrl || "").split("?")[0], 255),
      };
      // 'close' also fires for downloads the client abandoned, so every attempt is counted.
      res.once("close", () => {
        try {
          add({ ...seen, statusClass: statusClassOf(res.statusCode) }, 1);
        } catch {
          // counting never affects a request
        }
      });
    } catch {
      // counting never affects a request
    }
    next();
  };

  const write = async () => {
    if (pending.size === 0) return { written: 0 };
    const rows = [...pending.values()];
    pending = new Map();
    let done = 0;
    try {
      for (; done < rows.length; done += chunkSize) {
        const chunk = rows.slice(done, done + chunkSize);
        // eslint-disable-next-line no-await-in-loop
        await sequelize.query(
          `INSERT INTO uploadsAccessDaily (day, folder, refererHost, agent, statusClass, requests, examplePath)
           VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ")} AS fresh
           ON DUPLICATE KEY UPDATE requests = uploadsAccessDaily.requests + fresh.requests,
                                   examplePath = fresh.examplePath,
                                   lastSeenAt = CURRENT_TIMESTAMP(3)`,
          { replacements: chunk.flatMap((r) => [r.day, r.folder, r.refererHost, r.agent, r.statusClass, r.requests, r.examplePath]) }
        );
      }
      lastProblem = null;
      return { written: rows.length };
    } catch (error) {
      // Chunks already written stay written; the rest go back into memory for the next attempt.
      rows.slice(done).forEach((r) => add(r, r.requests));
      const problem = (error && error.original && error.original.code) || (error && error.code) || "error";
      if (problem !== lastProblem) {
        log.warn(`Uploads access counts not saved yet (${problem}); kept in memory and retried every minute.`);
        lastProblem = problem;
      }
      return { written: Math.min(done, rows.length), kept: rows.length - Math.min(done, rows.length), problem };
    }
  };

  /** Writes the counts gathered so far. Never throws. One write at a time. */
  const flush = () => {
    if (!flushing) {
      flushing = write().finally(() => {
        flushing = null;
      });
    }
    return flushing;
  };

  const api = {
    middleware,
    flush,
    start() {
      if (!timer) {
        timer = setInterval(() => {
          flush();
        }, flushMs);
        if (timer.unref) timer.unref();
      }
      return api;
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (flushing) await flushing;
      return flush();
    },
    pendingRows: () => pending.size,
  };
  return api;
};

module.exports = { createUploadsAccessCounter, folderOf, refererHostOf, agentOf, statusClassOf, dayOf };
