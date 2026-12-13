const { User } = require('../models');
const { verifyAccessToken } = require('../utils/authTokens');
const UserSessionService = require('../Services/UserSessionService');

/**
 * The signed-in user behind a request, or null. A token is accepted only when:
 * - it is a valid access token that names a session;
 * - its user exists, is active and has the same tokenVersion (raised by "log out everywhere" and password changes);
 * - its session is still open: not logged out, not ended by an admin, not idle and not past its maximum age.
 * The session row is read on every request, so ending a session takes effect at once in every process.
 */
const authenticate = async (req) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return null;

  let decoded;
  try {
    decoded = verifyAccessToken(token);
  } catch (error) {
    return null;
  }
  if (!decoded || decoded.type !== 'access' || !decoded.sessionId) return null;

  const [user, session] = await Promise.all([
    User.findOne({ where: { id: decoded.id } }),
    UserSessionService.findSession(decoded.sessionId),
  ]);
  if (!user || !user.isActive || Number(user.tokenVersion || 0) !== Number(decoded.tokenVersion || 0)) {
    return null;
  }

  const dead = UserSessionService.deadReason(session, user.id);
  if (dead) {
    // Close an idle or too-old session so the sessions list shows it ended.
    if (dead === 'idle' || dead === 'expired') UserSessionService.closeSession(decoded.sessionId).catch(() => {});
    return null;
  }

  UserSessionService.touchSession(decoded.sessionId).catch(() => {});
  return { token, user, sessionId: decoded.sessionId };
};

const auth = async (req, res, next) => {
  try {
    const found = await authenticate(req);
    if (!found) return res.status(401).json({ error: 'Please authenticate.' });
    req.token = found.token;
    req.user = found.user;
    req.sessionId = found.sessionId;
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Please authenticate.' });
  }
};

const adminAuth = async (req, res, next) => {
  try {
    const found = await authenticate(req);
    if (!found) return res.status(401).json({ error: 'Please authenticate.' });
    if (found.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Admin privileges required.' });
    }
    req.token = found.token;
    req.user = found.user;
    req.sessionId = found.sessionId;
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Please authenticate.' });
  }
};

module.exports = { auth, adminAuth, authenticate };
