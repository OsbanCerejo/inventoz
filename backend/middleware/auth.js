const { User } = require('../models');
const { verifyAccessToken } = require('../utils/authTokens');
const UserSessionService = require('../Services/UserSessionService');
const { securityStore } = require('../core/security/store');
const { mfaService } = require('../core/security/mfaService');
const { getClientIp } = require('../utils/requestContext');
const catalog = require('../core/access/catalog');
const { enforcer, decidedByNewRules } = require('../core/access/enforce');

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

/** "products.catalog.view" -> "View products (products.catalog.view)"; "a|b" -> "a or b". */
const permissionText = (key) =>
  String(key)
    .split('|')
    .map((k) => {
      const entry = catalog.get(k);
      return entry ? `${entry.label} (${k})` : k;
    })
    .join(' or ');

/**
 * The switch (checkpoint 3, core/access/enforce.js): for a person switched over to the new rules, the route's rule
 * decides here. Answers and returns false when the request stops; marks it (req.accessEnforced) when the new rules let
 * it through, so today's ticks and admins-only gates step aside. Not switched: nothing changes.
 */
const applySwitch = async (req, res) => {
  let result;
  try {
    result = await enforcer().check(req);
  } catch (error) {
    res.status(503).json({
      error: "Your access couldn't be checked just now. Try again in a moment.",
      code: 'access_check_failed',
    });
    return false;
  }
  if (!result || !result.enforced) return true;
  req.accessEnforced = result;
  // Checks inside actions ask PermissionService about the person (req.user): it answers from the new access.
  req.user.accessEnforced = result;
  if (result.allow) return true;
  if (result.reason === 'ownerOnly') {
    res.status(403).json({ error: 'Only the owner can do this.', code: 'access_denied', permission: null, permissions: [] });
    return false;
  }
  const missing = result.missing.filter((m) => !String(m).startsWith('switch:'));
  res.status(403).json({
    error: missing.length
      ? `You don't have access to this. It needs: ${missing.map(permissionText).join('; ')}.`
      : "You don't have access to this.",
    code: 'access_denied',
    permission: missing.length ? String(missing[0]).split('|')[0] : null,
    permissions: missing,
  });
  return false;
};

const MFA_MESSAGES = {
  enroll: 'Set up two-step sign-in to continue.',
  confirm: 'Confirm your sign-in with your security key or code to continue.',
};

/**
 * The check itself failed (the database couldn't be asked): refused, but not as "not signed in". The screens sign a
 * person out on a 401, so a database hiccup of a few seconds would send everyone back to the login page. A wrong,
 * expired or ended sign-in never comes here: authenticate() answers null for those, and that stays a 401.
 */
const checkFailed = (res, error) => {
  console.error('Sign-in check failed:', error && error.message);
  return res.status(503).json({
    error: "Your sign-in couldn't be checked just now. Try again in a moment.",
    code: 'auth_check_failed',
  });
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
    if (!(await applySwitch(req, res))) return undefined;
    return next();
  } catch (error) {
    return checkFailed(res, error);
  }
};

/** Signed in; the second step may still be missing. Only for the two-step sign-in routes and "who am I". */
const authAllowingPendingMfa = async (req, res, next) => {
  try {
    const found = await authenticate(req);
    if (!found) return res.status(401).json({ error: 'Please authenticate.' });
    attach(req, found);
    if (!(await applySwitch(req, res))) return undefined;
    return next();
  } catch (error) {
    return checkFailed(res, error);
  }
};

const adminAuth = async (req, res, next) => {
  return auth(req, res, () => {
    // A switched person: the route's rule already decided (above), in place of "admins only".
    if (decidedByNewRules(req)) return next();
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
