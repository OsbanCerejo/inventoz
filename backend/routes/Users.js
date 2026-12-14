const express = require('express');
const router = express.Router();
const { User, UserSession, Logs, sequelize } = require('../models');
const { auth, requireRecentMfa } = require('../middleware/auth');
const { securityStore } = require('../core/security/store');
const { mfaService } = require('../core/security/mfaService');
const mfaPolicy = require('../core/security/mfaPolicy');
const { securityAudit } = require('../core/security/audit');
const { getClientIp } = require('../utils/requestContext');
const { checkPermission } = require('../middleware/permissions');
const PermissionService = require('../Services/PermissionService');
const UserSessionService = require('../Services/UserSessionService');
const { currentAccess } = require('../core/access');
const { ValidationError, Op } = require('sequelize');
const ACTIVE_SESSION_WINDOW_MINUTES = Number(process.env.ACTIVE_SESSION_WINDOW_MINUTES || 30);

// ---------------------------------------------------------------------------------------------------------------
// Who may change whom (Phase 0 security). Until the new roles arrive these rules stop anyone from raising their own
// access or taking over an admin account through this page:
// - nobody changes their own role, permissions or active status, or deletes themselves;
// - only an admin creates an admin, gives or removes the admin role, or changes, resets, deactivates or deletes an
//   admin account, or ends an admin's sessions;
// - someone who isn't an admin can only give permissions they have themselves;
// - the last active admin can't be demoted, deactivated or deleted;
// - a new password or a deactivation ends every session of that person at once;
// - every change is written to Logs (never a password).
// Checkpoint 1 (design sections 4c, 6 and 9):
// - nobody but the owner changes the owner's account, ends the owner's sessions or resets anyone's two-step sign-in;
// - people who use two-step sign-in confirm it within the last 10 minutes before changing anyone's access;
// - every change is also written to the security history.
// Checkpoint 3 (docs/security/CHECKPOINT3-PLAN.md section 2, questions 2 and 3):
// - only the owner makes someone an Administrator;
// - someone switched over to the new rules (other than the owner) acts only on accounts whose whole access is within
//   what they may give (the containment rule, core/access/service.js); the check and the change run in one
//   transaction holding that person's row, so a role given to them at the same moment waits;
// - today's ticks of a person switched over (or of everyone, once the switch is on Everyone) are read-only, and people
//   switched over give access with roles, not ticks;
// - roles on this page: the owner gives any role; others only roles in their grant authority (none at the start).
// ---------------------------------------------------------------------------------------------------------------
const VALID_ROLES = ['admin', 'listing', 'packing', 'warehouse_l1', 'warehouse_l2', 'accounts'];
const isAdmin = (user) => user?.role === 'admin';
const sameUser = (a, b) => Number(a?.id) === Number(b?.id);
const refuse = (res, error, status = 403) => res.status(status).json({ error, code: 'not_allowed' });

const isLastActiveAdmin = async (target) => {
  if (!isAdmin(target) || !target.isActive) return false;
  const activeAdmins = await User.count({ where: { role: 'admin', isActive: true } });
  return activeAdmins <= 1;
};

const writeUserLog = (req, action, target, metaData = {}) => {
  securityAudit().note({
    event: `user_${action}`,
    actor: { userId: req.user?.id, sessionId: req.sessionId },
    target: { type: 'user', id: target.id },
    details: { targetUser: { id: target.id, username: target.username, role: target.role }, ...metaData },
    ip: getClientIp(req),
  });
  return Logs.create({
    timestamp: new Date().toISOString(),
    type: 'User',
    action,
    entityType: 'user',
    entityId: String(target.id),
    userId: req.user?.id?.toString(),
    metaData: {
      targetUser: { id: target.id, username: target.username, role: target.role },
      sessionId: req.sessionId || null,
      ...metaData,
    },
  }).catch((error) => console.error('User change log failed:', error.message));
};

/** Refuses (and returns false) when the target is the owner and the person acting isn't. */
const ownerGuard = async (req, res, target) => {
  const targetSecurity = await securityStore().securityOf(target.id);
  if (targetSecurity.isOwner && !(req.security && req.security.isOwner)) {
    refuse(res, "Only the owner can change the owner's account.");
    return false;
  }
  return true;
};

/** Ends every session of a user now: raises tokenVersion (old tokens stop working) and closes the session rows. */
const endAllSessions = async (userId, transaction = null) => {
  await User.increment('tokenVersion', { by: 1, where: { id: userId }, transaction });
  return UserSessionService.closeAllSessionsForUser(userId);
};

const isOwnerReq = (req) => !!(req.security && req.security.isOwner);
const accessService = () => currentAccess().service;
const actorOf = (req) => ({
  userId: Number(req.user.id),
  sessionId: req.sessionId || null,
  ip: req.authIp || getClientIp(req) || null,
  isOwner: isOwnerReq(req),
  switched: !!(req.accessEnforced && req.accessEnforced.enforced),
});

/**
 * Checkpoint 3, the containment rule, for this page's own actions (edit, password, turn off, delete, sessions). For
 * someone switched over to the new rules (not the owner), fn(t) runs in a transaction that first holds the person's
 * row and checks the rule; refused, it answers 403 here and returns { refused: true }. Everyone else keeps today's
 * rules: fn(null) runs as before. allowSelf: acting on oneself is today's business (ending one's own sessions).
 */
const withinAuthority = async (req, res, targetId, fn, { allowSelf = false } = {}) => {
  const actor = actorOf(req);
  if (actor.isOwner || !actor.switched || (allowSelf && Number(targetId) === actor.userId)) return { value: await fn(null) };
  let refusal = null;
  const value = await sequelize.transaction(async (t) => {
    await sequelize.query('SELECT id FROM Users WHERE id = :id FOR UPDATE', { replacements: { id: Number(targetId) }, transaction: t });
    const verdict = await accessService().containment(actor, Number(targetId), t);
    if (!verdict.ok) {
      refusal = verdict;
      return null;
    }
    return fn(t);
  });
  if (refusal) {
    res.status(403).json({ error: refusal.why, code: 'outside_your_authority', rule: refusal.code });
    return { refused: true };
  }
  return { value };
};

/** Answers a checkpoint 3 call: its result, or its error's status, message and code. */
const handle = (fn) => async (req, res) => {
  try {
    return res.json(await fn(req));
  } catch (error) {
    if (error && error.status && (error.status < 500 || error.status === 503)) {
      return res.status(error.status).json({ error: error.message, code: error.code, rule: error.rule });
    }
    console.error('Users page (access):', error);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

const mapSessionPayload = (session) => ({
  id: session.id,
  sessionId: session.sessionId,
  userId: session.userId,
  ipAddress: session.ipAddress,
  userAgent: session.userAgent,
  deviceName: session.deviceName,
  geoCountry: session.geoCountry,
  geoRegion: session.geoRegion,
  geoCity: session.geoCity,
  geoLat: session.geoLat,
  geoLng: session.geoLng,
  geoSource: session.geoSource,
  loginAt: session.loginAt,
  lastSeenAt: session.lastSeenAt,
  logoutAt: session.logoutAt,
  isActive: session.isActive,
  user: session.user
    ? {
        id: session.user.id,
        name: session.user.name,
        username: session.user.username,
        email: session.user.email,
        role: session.user.role,
        isActive: session.user.isActive,
      }
    : null,
});

// Get all users (users permission required)
router.get('/', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: ['id', 'name', 'username', 'email', 'role', 'isActive', 'createdAt', 'updatedAt'],
      order: [['createdAt', 'DESC']]
    });

    const security = await securityStore().securityOfMany(users.map((u) => u.id));
    // Two-step sign-in is optional while MFA_ENFORCEMENT is off (owner, Dec 13): then nobody is shown as needing it.
    const enforced = mfaPolicy.enforcementOn();
    const out = [];
    for (const u of users) {
      const sec = security.get(Number(u.id)) || { isOwner: false, mfaEnabled: false };
      out.push({
        ...u.toJSON(),
        isOwner: sec.isOwner,
        mfaEnabled: sec.mfaEnabled,
        // eslint-disable-next-line no-await-in-loop
        mfaRequired: enforced && u.isActive ? await mfaService().isRequired(u, sec) : false,
      });
    }
    res.json(out);
  } catch (error) {
    console.error('Get users error:', error);
    res.status(500).json({ 
      error: 'Failed to retrieve users. Please try again.' 
    });
  }
});

router.get('/permissions/catalog', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const catalog = await PermissionService.getCatalog();
    res.json(catalog);
  } catch (error) {
    console.error('Get permissions catalog error:', error);
    res.status(500).json({
      error: 'Failed to retrieve permissions catalog. Please try again.',
    });
  }
});

router.get('/:id/permissions', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user id' });
    }

    const targetUser = await User.findByPk(userId, {
      attributes: ['id', 'name', 'username', 'email', 'role', 'isActive'],
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    const matrix = await PermissionService.getUserPermissionMatrix(userId);
    const state = await accessService().switchedStateOf(userId).catch(() => ({ mode: 'off', switched: false }));
    const readOnly = state.switched || state.mode === 'all';
    res.json({
      user: targetUser,
      isAdmin: targetUser.role === 'admin',
      permissions: matrix,
      // Checkpoint 3: the ticks of someone switched over are kept for reference and don't decide anything.
      readOnly,
      switched: state.switched,
      enforceMode: state.mode,
    });
  } catch (error) {
    console.error('Get user permissions error:', error);
    res.status(500).json({
      error: 'Failed to retrieve user permissions. Please try again.',
    });
  }
});

router.put('/:id/permissions', auth, checkPermission('users', 'edit'), requireRecentMfa, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user id' });
    }

    const targetUser = await User.findByPk(userId, {
      attributes: ['id', 'name', 'username', 'role'],
    });
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser.role === 'admin') {
      return res.status(400).json({ error: 'Admin permissions cannot be edited.' });
    }
    if (sameUser(targetUser, req.user)) {
      return refuse(res, "You can't change your own permissions. Ask an admin.");
    }
    // Checkpoint 3 (question 3): ticks of a person switched over, or of everyone once the switch is on Everyone, are
    // read-only; people switched over give access with roles.
    const state = await accessService().switchedStateOf(userId);
    if (state.switched || state.mode === 'all') {
      return res.status(409).json({
        error: "The new access rules decide for this person: their ticks are kept for reference only. Change their roles instead.",
        code: 'ticks_read_only',
      });
    }
    if (actorOf(req).switched && !isOwnerReq(req)) {
      return refuse(res, 'You give access with roles now. Ask the owner to change ticks.');
    }

    const { permissions = [] } = req.body || {};
    if (!Array.isArray(permissions)) {
      return res.status(400).json({ error: 'permissions must be an array' });
    }

    // What changes: compare with what the person has now, by permission key.
    const before = await PermissionService.getUserPermissionMatrix(userId);
    const keyById = new Map(before.map((p) => [Number(p.id), p.key]));
    const hadKeys = new Set(before.filter((p) => p.allowed).map((p) => p.key));
    const wantedKeys = new Set(
      permissions
        .filter((item) => item && !!item.allowed)
        .map((item) => keyById.get(Number(item.permissionId)))
        .filter(Boolean)
    );
    const added = [...wantedKeys].filter((key) => !hadKeys.has(key)).sort();
    const removed = [...hadKeys].filter((key) => !wantedKeys.has(key)).sort();

    // Nobody gives more than they have: someone who isn't an admin can only add permissions they hold.
    if (!isAdmin(req.user) && added.length > 0) {
      const mine = (await PermissionService.resolveForUser(req.user)).allowedKeys;
      const notMine = added.filter((key) => !mine.has(key));
      if (notMine.length > 0) {
        return res.status(403).json({
          error: `You can only give permissions you have yourself. Not yours: ${notMine.join(', ')}`,
          code: 'not_allowed',
          permissions: notMine,
        });
      }
    }

    await PermissionService.saveUserPermissionMatrix(userId, permissions);
    const updatedMatrix = await PermissionService.getUserPermissionMatrix(userId);

    await Logs.create({
      timestamp: new Date().toISOString(),
      type: 'User Permission',
      action: 'update',
      entityType: 'user_permission',
      entityId: String(userId),
      userId: req.user?.id?.toString(),
      metaData: {
        targetUser: {
          id: targetUser.id,
          username: targetUser.username,
          role: targetUser.role,
        },
        changedCount: permissions.length,
        added,
        removed,
        sessionId: req.sessionId || null,
      },
    }).catch(() => {});

    res.json({
      message: 'User permissions updated successfully',
      user: targetUser,
      permissions: updatedMatrix,
    });
  } catch (error) {
    console.error('Update user permissions error:', error);
    res.status(500).json({
      error: 'Failed to update user permissions. Please try again.',
    });
  }
});

// Get active login sessions (users permission required)
router.get('/sessions/active', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const activeThreshold = new Date(Date.now() - ACTIVE_SESSION_WINDOW_MINUTES * 60 * 1000);
    const sessions = await UserSession.findAll({
      where: {
        isActive: true,
        logoutAt: { [Op.is]: null },
        lastSeenAt: { [Op.gte]: activeThreshold },
      },
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'username', 'email', 'role', 'isActive'],
        },
      ],
      order: [['lastSeenAt', 'DESC']],
      limit: 200,
    });

    res.json(sessions.map(mapSessionPayload));
  } catch (error) {
    console.error('Get active sessions error:', error);
    res.status(500).json({
      error: 'Failed to retrieve active sessions. Please try again.',
    });
  }
});

router.get('/sessions/inactive', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const activeThreshold = new Date(Date.now() - ACTIVE_SESSION_WINDOW_MINUTES * 60 * 1000);
    const sessions = await UserSession.findAll({
      where: {
        [Op.or]: [
          { isActive: false },
          { logoutAt: { [Op.not]: null } },
          { lastSeenAt: { [Op.lt]: activeThreshold } },
        ],
      },
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'username', 'email', 'role', 'isActive'],
        },
      ],
      order: [['lastSeenAt', 'DESC']],
      limit: 200,
    });

    res.json(sessions.map(mapSessionPayload));
  } catch (error) {
    console.error('Get inactive sessions error:', error);
    res.status(500).json({
      error: 'Failed to retrieve inactive sessions. Please try again.',
    });
  }
});

// Get recent login sessions for a specific user (users permission required)
router.get('/sessions/user/:id', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user id' });
    }

    const sessions = await UserSession.findAll({
      where: { userId },
      order: [['createdAt', 'DESC']],
      limit: 100,
    });

    res.json(sessions);
  } catch (error) {
    console.error('Get user sessions error:', error);
    res.status(500).json({
      error: 'Failed to retrieve user sessions. Please try again.',
    });
  }
});

// End one session now (users edit). Its access token stops working on the next request.
router.post('/sessions/:sessionId/end', auth, checkPermission('users', 'edit'), requireRecentMfa, async (req, res) => {
  try {
    const session = await UserSession.findOne({ where: { sessionId: String(req.params.sessionId || '') } });
    if (!session) return res.status(404).json({ error: 'Session not found' });
    const owner = await User.findByPk(session.userId, { attributes: ['id', 'username', 'role'] });
    if (owner && isAdmin(owner) && !isAdmin(req.user) && !sameUser(owner, req.user)) {
      return refuse(res, "Only an admin can end an admin's session.");
    }
    if (owner && !sameUser(owner, req.user) && !(await ownerGuard(req, res, owner))) return undefined;
    const done = await withinAuthority(req, res, session.userId, () => UserSessionService.closeSession(session.sessionId), { allowSelf: true });
    if (done.refused) return undefined;
    const ended = done.value;
    if (owner) await writeUserLog(req, 'session_end', owner, { endedSessionId: session.sessionId, ended });
    return res.json({ ended: ended > 0 });
  } catch (error) {
    console.error('End session error:', error);
    return res.status(500).json({ error: 'Failed to end the session. Please try again.' });
  }
});

// End every session of one person now (users edit), on every device.
router.post('/:id/sessions/end-all', auth, checkPermission('users', 'edit'), requireRecentMfa, async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
    const user = await User.findByPk(userId, { attributes: ['id', 'username', 'role'] });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (isAdmin(user) && !isAdmin(req.user) && !sameUser(user, req.user)) {
      return refuse(res, "Only an admin can end an admin's sessions.");
    }
    if (!sameUser(user, req.user) && !(await ownerGuard(req, res, user))) return undefined;
    const done = await withinAuthority(req, res, user.id, (t) => endAllSessions(user.id, t), { allowSelf: true });
    if (done.refused) return undefined;
    const ended = done.value;
    await writeUserLog(req, 'sessions_end_all', user, { ended });
    return res.json({ ended });
  } catch (error) {
    console.error('End all sessions error:', error);
    return res.status(500).json({ error: 'Failed to end the sessions. Please try again.' });
  }
});

// Checkpoint 3: roles on the Users page. Reading needs "See people"; giving or taking back a role needs "Add people,
// edit them, turn them off" and, for anyone but the owner, the role in their grant authority and the person within
// it (core/access/service.js). Exceptions, the switch and grant authority are the owner's (/api/access).
router.get('/access/summary', auth, checkPermission('users', 'view'), handle(() => accessService().peopleSummary()));
router.get('/:id/access', auth, checkPermission('users', 'view'), handle((req) => accessService().userAccess(actorOf(req), req.params.id)));
router.post('/:id/access/preview', auth, checkPermission('users', 'view'), handle((req) => accessService().managePreview(actorOf(req), req.params.id, req.body || {})));
router.post(
  '/:id/access/roles',
  auth,
  checkPermission('users', 'edit'),
  requireRecentMfa,
  handle((req) => accessService().manageAssignRole(actorOf(req), req.params.id, req.body || {}))
);
router.post(
  '/:id/access/roles/:assignmentId/end',
  auth,
  checkPermission('users', 'edit'),
  requireRecentMfa,
  handle((req) => accessService().manageRemoveRole(actorOf(req), req.params.id, req.params.assignmentId, req.body || {}))
);

// Get user by ID (users permission required)
router.get('/:id', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    const user = await User.findByPk(req.params.id, {
      attributes: ['id', 'name', 'username', 'email', 'role', 'isActive', 'createdAt', 'updatedAt']
    });

    if (!user) {
      return res.status(404).json({ 
        error: 'User not found' 
      });
    }

    res.json(user);
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ 
      error: 'Failed to retrieve user. Please try again.' 
    });
  }
});

// Create new user (users permission required)
router.post('/', auth, checkPermission('users', 'create'), requireRecentMfa, async (req, res) => {
  try {
    const { name, username, email, password, role } = req.body;

    // Validate input
    if (!username || !email || !password) {
      return res.status(400).json({ 
        error: 'Username, email, and password are required' 
      });
    }

    // Validate role
    if (role && !VALID_ROLES.includes(role)) {
      return res.status(400).json({ 
        error: 'Invalid role. Must be one of: ' + VALID_ROLES.join(', ') 
      });
    }
    if (role === 'admin' && !isOwnerReq(req)) {
      return refuse(res, 'Only the owner can make someone an Administrator.');
    }

    // Check if user already exists
    const existingUser = await User.findOne({ 
      where: { 
        [Op.or]: [{ email }, { username }] 
      } 
    });

    if (existingUser) {
      return res.status(400).json({ 
        error: 'A user with this email or username already exists' 
      });
    }

    const user = await User.create({
      name,
      username,
      email,
      password,
      role: role || 'listing',
      isActive: true
    });

    await writeUserLog(req, 'create', user, { role: user.role });

    res.status(201).json({
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      isActive: user.isActive
    });
  } catch (error) {
    console.error('Create user error:', error);
    
    if (error instanceof ValidationError) {
      return res.status(400).json({ 
        error: 'Invalid input data' 
      });
    }

    res.status(500).json({ 
      error: 'Failed to create user. Please try again.' 
    });
  }
});

// Update user (users permission required)
router.put('/:id', auth, checkPermission('users', 'edit'), requireRecentMfa, async (req, res) => {
  try {
    const { name, username, email, password, role, isActive } = req.body;
    const userId = req.params.id;

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ 
        error: 'User not found' 
      });
    }

    // Validate role if provided
    if (role && !VALID_ROLES.includes(role)) {
      return res.status(400).json({ 
        error: 'Invalid role. Must be one of: ' + VALID_ROLES.join(', ') 
      });
    }

    const roleChanges = !!role && role !== user.role;
    const statusChanges = typeof isActive === 'boolean' && isActive !== !!user.isActive;
    if (isAdmin(user) && !isAdmin(req.user)) {
      return refuse(res, "Only an admin can change an admin's account.");
    }
    if (!sameUser(user, req.user) && !(await ownerGuard(req, res, user))) return undefined;
    if (roleChanges && sameUser(user, req.user)) {
      return refuse(res, "You can't change your own role. Ask an admin.");
    }
    if (roleChanges && role === 'admin' && !isOwnerReq(req)) {
      return refuse(res, 'Only the owner can make someone an Administrator.');
    }
    if (statusChanges && sameUser(user, req.user)) {
      return refuse(res, "You can't deactivate your own account.", 400);
    }
    if (((roleChanges && role !== 'admin') || (statusChanges && !isActive)) && (await isLastActiveAdmin(user))) {
      return refuse(res, 'This is the last active admin. Make someone else an admin first.', 400);
    }

    // Check if email or username already exists (excluding current user)
    if (email || username) {
      const existingUser = await User.findOne({ 
        where: { 
          [Op.or]: [
            email ? { email } : null,
            username ? { username } : null
          ].filter(Boolean),
          id: { [Op.ne]: userId }
        } 
      });

      if (existingUser) {
        return res.status(400).json({ 
          error: 'A user with this email or username already exists' 
        });
      }
    }

    // Update user
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (username) updateData.username = username;
    if (email) updateData.email = email;
    if (password) updateData.password = password;
    if (role) updateData.role = role;
    if (typeof isActive === 'boolean') updateData.isActive = isActive;

    const beforeRow = { name: user.name, username: user.username, email: user.email, role: user.role, isActive: !!user.isActive };
    // A new password or a deactivation ends every session of this person now.
    const done = await withinAuthority(req, res, user.id, async (t) => {
      await user.update(updateData, { transaction: t });
      if (statusChanges) await currentAccess().store.bumpAccessVersions([user.id], t);
      return password || (statusChanges && !isActive) ? endAllSessions(user.id, t) : 0;
    });
    if (done.refused) return undefined;
    const sessionsEnded = done.value;
    if (roleChanges) PermissionService.clearUserCache(user.id);

    const changed = {};
    ['name', 'username', 'email', 'role', 'isActive'].forEach((field) => {
      if (updateData[field] !== undefined && updateData[field] !== beforeRow[field]) {
        changed[field] = { from: beforeRow[field], to: updateData[field] };
      }
    });
    await writeUserLog(req, 'update', user, { changed, passwordChanged: !!password, sessionsEnded });

    res.json({
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      isActive: user.isActive
    });
  } catch (error) {
    console.error('Update user error:', error);
    
    if (error instanceof ValidationError) {
      return res.status(400).json({ 
        error: 'Invalid input data' 
      });
    }

    res.status(500).json({ 
      error: 'Failed to update user. Please try again.' 
    });
  }
});

// Delete user (users permission required)
router.delete('/:id', auth, checkPermission('users', 'delete'), requireRecentMfa, async (req, res) => {
  try {
    const userId = req.params.id;

    // Prevent admin from deleting themselves
    if (parseInt(userId) === req.user.id) {
      return res.status(400).json({ 
        error: 'Cannot delete your own account' 
      });
    }

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ 
        error: 'User not found' 
      });
    }
    if (isAdmin(user) && !isAdmin(req.user)) {
      return refuse(res, 'Only an admin can delete an admin account.');
    }
    if (!(await ownerGuard(req, res, user))) return undefined;
    if (await isLastActiveAdmin(user)) {
      return refuse(res, 'This is the last active admin. Make someone else an admin first.', 400);
    }

    const done = await withinAuthority(req, res, user.id, async (t) => {
      await UserSessionService.closeAllSessionsForUser(user.id);
      await user.destroy({ transaction: t });
    });
    if (done.refused) return undefined;
    PermissionService.clearUserCache(user.id);
    await writeUserLog(req, 'delete', user, { email: user.email });

    res.json({ 
      message: 'User deleted successfully' 
    });
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({ 
      error: 'Failed to delete user. Please try again.' 
    });
  }
});

// Toggle user active status (users permission required)
router.patch('/:id/toggle-status', auth, checkPermission('users', 'edit'), requireRecentMfa, async (req, res) => {
  try {
    const userId = req.params.id;

    // Prevent admin from deactivating themselves
    if (parseInt(userId) === req.user.id) {
      return res.status(400).json({ 
        error: 'Cannot deactivate your own account' 
      });
    }

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ 
        error: 'User not found' 
      });
    }
    if (isAdmin(user) && !isAdmin(req.user)) {
      return refuse(res, "Only an admin can change an admin's account.");
    }
    if (!(await ownerGuard(req, res, user))) return undefined;
    if (user.isActive && (await isLastActiveAdmin(user))) {
      return refuse(res, 'This is the last active admin. Make someone else an admin first.', 400);
    }

    const done = await withinAuthority(req, res, user.id, async (t) => {
      user.isActive = !user.isActive;
      await user.save({ transaction: t });
      // Checkpoint 3: every server process recomputes this person's access on their next request.
      await currentAccess().store.bumpAccessVersions([user.id], t);
      return user.isActive ? 0 : endAllSessions(user.id, t);
    });
    if (done.refused) return undefined;
    const sessionsEnded = done.value;
    await writeUserLog(req, 'status', user, { changed: { isActive: { from: !user.isActive, to: user.isActive } }, sessionsEnded });

    res.json({
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      isActive: user.isActive
    });
  } catch (error) {
    console.error('Toggle user status error:', error);
    res.status(500).json({ 
      error: 'Failed to toggle user status. Please try again.' 
    });
  }
});

// The owner resets someone's two-step sign-in (lost phone and key): their keys, apps and backup codes are removed and
// all their sessions end; they set it up again at their next sign-in. Only the owner, so nobody can take over an
// account by resetting both its password and its second step.
router.post('/:id/mfa/reset', auth, requireRecentMfa, async (req, res) => {
  try {
    if (!(req.security && req.security.isOwner)) {
      return refuse(res, "Only the owner can reset someone's two-step sign-in.");
    }
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
    if (userId === Number(req.user.id)) {
      return refuse(res, 'Change your own keys and apps on your Security page.', 400);
    }
    const target = await User.findByPk(userId, { attributes: ['id', 'username', 'email', 'role'] });
    if (!target) return res.status(404).json({ error: 'User not found' });
    await mfaService().resetForUser({ actor: req.user, actorSessionId: req.sessionId, ip: getClientIp(req), target });
    return res.json({ reset: true });
  } catch (error) {
    console.error('Reset two-step sign-in error:', error && error.message);
    return res.status(500).json({ error: "Failed to reset two-step sign-in. Please try again." });
  }
});

// Admin-only: get CS notification settings for a user
router.get('/:id/cs-notification-settings', auth, checkPermission('users', 'view'), async (req, res) => {
  try {
    if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
    const user = await User.findByPk(userId, {
      attributes: ['id', 'customerServiceNotificationEmail', 'customerServiceEmailNotificationsEnabled', 'customerServiceInAppNotificationsEnabled'],
    });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    console.error('CS notification settings get error:', err);
    res.status(500).json({ error: 'Failed to retrieve settings' });
  }
});

// Admin-only: update CS notification settings for a user
router.patch('/:id/cs-notification-settings', auth, async (req, res) => {
  try {
    if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id' });
    const user = await User.findByPk(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const updates = {};
    if (req.body?.customerServiceNotificationEmail !== undefined) {
      const email = typeof req.body.customerServiceNotificationEmail === 'string' ? req.body.customerServiceNotificationEmail.trim() || null : null;
      updates.customerServiceNotificationEmail = email;
    }
    if (req.body?.customerServiceEmailNotificationsEnabled !== undefined) {
      updates.customerServiceEmailNotificationsEnabled = !!req.body.customerServiceEmailNotificationsEnabled;
    }
    if (req.body?.customerServiceInAppNotificationsEnabled !== undefined) {
      updates.customerServiceInAppNotificationsEnabled = !!req.body.customerServiceInAppNotificationsEnabled;
    }

    await user.update(updates);
    res.json({
      id: user.id,
      customerServiceNotificationEmail: user.customerServiceNotificationEmail,
      customerServiceEmailNotificationsEnabled: user.customerServiceEmailNotificationsEnabled,
      customerServiceInAppNotificationsEnabled: user.customerServiceInAppNotificationsEnabled,
    });
  } catch (err) {
    console.error('CS notification settings update error:', err);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

module.exports = router; 
