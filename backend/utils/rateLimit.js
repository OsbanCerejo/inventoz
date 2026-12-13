"use strict";

// A small in-memory limit for public routes (Phase 0 security). Two caps in a fixed window:
// - perKey: requests from one key (usually the client address);
// - overall: requests from everyone together, so made-up addresses (X-Forwarded-For can be forged) can't flood the
//   database either.
// Memory stays bounded: at most maxKeys keys are remembered per window.

const createRateLimiter = ({ windowMs, perKey, overall, maxKeys = 5000, now = () => Date.now() }) => {
  let windowStart = now();
  let total = 0;
  let counts = new Map();

  const roll = () => {
    const t = now();
    if (t - windowStart >= windowMs) {
      windowStart = t;
      total = 0;
      counts = new Map();
    }
    return t;
  };

  /** Counts one request for `key`; { limited, retryAfterSeconds }. */
  const hit = (key) => {
    const t = roll();
    const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - t) / 1000));
    if (overall && total >= overall) return { limited: true, retryAfterSeconds };
    const k = String(key || "(none)");
    const used = counts.get(k) || 0;
    if (perKey && used >= perKey) return { limited: true, retryAfterSeconds };
    total += 1;
    if (counts.has(k) || counts.size < maxKeys) counts.set(k, used + 1);
    return { limited: false, retryAfterSeconds: 0 };
  };

  /** Express middleware; keyOf(req) gives the key. */
  const middleware = (keyOf, message = "Too many requests. Please wait a moment and try again.") => (req, res, next) => {
    const { limited, retryAfterSeconds } = hit(keyOf(req));
    if (!limited) return next();
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ error: message });
  };

  return { hit, middleware };
};

module.exports = { createRateLimiter };
