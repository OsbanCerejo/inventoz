const { User } = require('../models');
const { verifyAccessToken } = require('../utils/authTokens');
const UserSessionService = require('../Services/UserSessionService');
const { securityStore } = require('../core/security/store');
const { mfaService } = require('../core/security/mfaService');
const { getClientIp } = require('../utils/requestContext');

/**
 * The signed-in user behind a request, or null. A token is accepted only when:
 * - it is a valid access token that names a session;
 * - its user exists, is active and has the same tokenVersion (raised by "log out everywhere" and password changes);
 * - its session is still open: not logged out, not ended by an admin, not idle and not past its maximum age.
 * The session row is read on every request, so ending a session takes effect at once in every process.
 * Also returns the person's security settings (owner, two-step sign-in on) and the session's second-step time.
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

  const [user, session, security] = await Promise.all([
    User.findOne({ where: { id: decoded.id } }),
    UserSessionService.findSession(decoded.sessionId),
    securityStore().securityOf(decoded.id),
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
  return { token, user, sessionId: decoded.sessionId, session, security };
};

const attach = (req, found) => {
  req.token = found.token;
  req.user = found.user;
  req.sessionId = found.sessionId;
  req.authSession = found.session;
  req.security = found.security;
  req.authIp = getClientIp(req) || null;
};

const MFA_MESSAGES = {
  enroll: 'Set up two-step sign-in to continue.',
  confirm: 'Confirm your sign-in with your security key or code to continue.',
};

/**
 * Signed in, and, where two-step sign-in applies to this person, confirmed in this session. Until then every route
 * answers 403 { code: "mfa_required" } except the two-step routes themselves (authAllowingPendingMfa).
 */
const auth = async (req, res, next) => {
  try {
    const found = await authenticate(req);
    if (!found) return res.status(401).json({ error: 'Please authenticate.' });
    attach(req, found);
    const blocked = await mfaService().gate(found.user, found.security, found.session);
    if (blocked) {
      return res.status(403).json({
        error: blocked.enroll ? MFA_MESSAGES.enroll : MFA_MESSAGES.confirm,
        code: blocked.code,
        enroll: blocked.enroll,
      });
    }
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Please authenticate.' });
  }
};

/** Signed in; the second step may still be missing. Only for the two-step sign-in routes and "who am I". */
const authAllowingPendingMfa = async (req, res, next) => {
  try {
    const found = await authenticate(req);
    if (!found) return res.status(401).json({ error: 'Please authenticate.' });
    attach(req, found);
    return next();
  } catch (error) {
    return res.status(401).json({ error: 'Please authenticate.' });
  }
};

const adminAuth = async (req, res, next) => {
  return auth(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Access denied. Admin privileges required.' });
    }
    return next();
  });
};

/**
 * For sensitive actions (changing people's access, two-step sign-in changes): a person who uses two-step sign-in must
 * have confirmed it in the last 10 minutes, even in an open session. Use after auth.
 */
const requireRecentMfa = (req, res, next) => {
  if (!req.security || !req.security.mfaEnabled) return next();
  if (mfaService().recent(req.authSession)) return next();
  return res.status(403).json({
    error: 'Confirm with your security key or code to do this.',
    code: 'mfa_recent_required',
  });
};

module.exports = { auth, adminAuth, authenticate, authAllowingPendingMfa, requireRecentMfa };
