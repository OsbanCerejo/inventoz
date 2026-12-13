const crypto = require("crypto");
const { UserSession, sequelize } = require("../models");
const { securityTablesReady } = require("../core/security/ready");
const GeoIpService = require("./GeoIpService");
const { getClientIp, getDeviceNameFromUserAgent } = require("../utils/requestContext");

const TOUCH_INTERVAL_MS = Number(process.env.SESSION_TOUCH_INTERVAL_MS || 60000);
const touchTracker = new Map();

// Server-side session limits (Phase 0 security). Every request checks its session row, so a session that was logged
// out, ended by an admin, idle too long or older than the maximum stops working at once, on every device and in every
// backend process, whatever access token the browser still holds.
// - SESSION_IDLE_MINUTES: no request for this long ends the session (default 60; the screens log out after 30 minutes
//   without mouse or keyboard, so the server limit only catches closed tabs and copied tokens).
// - SESSION_MAX_HOURS: a session ends this long after sign-in, however active (default 16, so everyone signs in once a day).
const positive = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const idleLimitMs = () => positive(process.env.SESSION_IDLE_MINUTES, 60) * 60 * 1000;
const maxAgeMs = () => positive(process.env.SESSION_MAX_HOURS, 16) * 60 * 60 * 1000;

const shouldTouchNow = (sessionId) => {
  const now = Date.now();
  const last = touchTracker.get(sessionId) || 0;
  if (now - last < TOUCH_INTERVAL_MS) return false;
  touchTracker.set(sessionId, now);
  // Keep the tracker small: forget sessions not touched for a day.
  if (touchTracker.size > 5000) {
    for (const [sid, at] of touchTracker) if (now - at > 24 * 60 * 60 * 1000) touchTracker.delete(sid);
  }
  return true;
};

const toTime = (value) => (value instanceof Date ? value.getTime() : new Date(value).getTime());

class UserSessionService {
  static async createSession(req, userId) {
    const sessionId = crypto.randomUUID();
    const ipAddress = getClientIp(req);
    const userAgent = String(req.headers["user-agent"] || "");
    const deviceName = getDeviceNameFromUserAgent(userAgent);
    const geo = await GeoIpService.lookup(ipAddress);
    const now = new Date();

    await UserSession.create({
      sessionId,
      userId,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      deviceName,
      geoCountry: geo.country,
      geoRegion: geo.region,
      geoCity: geo.city,
      geoLat: geo.lat,
      geoLng: geo.lng,
      geoSource: geo.source,
      loginAt: now,
      lastSeenAt: now,
      isActive: true,
    });

    return sessionId;
  }

  /**
   * The session row as a plain object: id, sessionId, userId, loginAt, lastSeenAt, logoutAt, isActive, mfaAt (when this
   * session last confirmed its second step; null before the checkpoint 1 migration) and mfaAgeMs (how long ago, by the
   * database clock). Null when there is none.
   */
  static async findSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    const withMfa = await securityTablesReady(sequelize);
    const [rows] = await sequelize.query(
      `SELECT id, sessionId, userId, loginAt, lastSeenAt, logoutAt, isActive${
        withMfa ? ", mfaAt, TIMESTAMPDIFF(MICROSECOND, mfaAt, NOW(3)) DIV 1000 AS mfaAgeMs" : ""
      }
         FROM UserSessions WHERE sessionId = :sid LIMIT 1`,
      { replacements: { sid } }
    );
    if (!rows.length) return null;
    const row = rows[0];
    return {
      ...row,
      isActive: Boolean(Number(row.isActive)),
      mfaAt: withMfa ? row.mfaAt || null : null,
      mfaAgeMs: withMfa && row.mfaAgeMs !== null && row.mfaAgeMs !== undefined ? Number(row.mfaAgeMs) : null,
    };
  }

  /**
   * Why a session can't be used now, or null when it can. "ended": logged out or ended by an admin; "idle": no request
   * for SESSION_IDLE_MINUTES; "expired": older than SESSION_MAX_HOURS; "mismatch": the token names another user.
   */
  static deadReason(session, userId, now = Date.now()) {
    if (!session) return "ended";
    if (Number(session.userId) !== Number(userId)) return "mismatch";
    if (!session.isActive || session.logoutAt) return "ended";
    if (now - toTime(session.loginAt) > maxAgeMs()) return "expired";
    // lastSeenAt is written at most once a minute (TOUCH_INTERVAL_MS), so allow for that.
    if (now - toTime(session.lastSeenAt) > idleLimitMs() + TOUCH_INTERVAL_MS) return "idle";
    return null;
  }

  static async touchSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return;
    if (!shouldTouchNow(sid)) return;

    try {
      await UserSession.update(
        { lastSeenAt: new Date() },
        { where: { sessionId: sid, isActive: true } }
      );
    } catch (error) {
      // Keep auth flow non-blocking.
    }
  }

  static async closeSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return 0;
    touchTracker.delete(sid);
    const [count] = await UserSession.update(
      { isActive: false, logoutAt: new Date() },
      { where: { sessionId: sid, isActive: true } }
    );
    return count;
  }

  static async closeAllSessionsForUser(userId) {
    const [count] = await UserSession.update(
      { isActive: false, logoutAt: new Date() },
      { where: { userId, isActive: true } }
    );
    return count;
  }
}

UserSessionService.limits = () => ({ idleMinutes: idleLimitMs() / 60000, maxHours: maxAgeMs() / 3600000 });

module.exports = UserSessionService;
