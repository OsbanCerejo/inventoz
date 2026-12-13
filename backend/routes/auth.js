const express = require('express');
const router = express.Router();
const { User } = require('../models');
const bcrypt = require('bcryptjs');
const { auth, adminAuth } = require('../middleware/auth');
const { getUserPermissions } = require('../middleware/permissions');
const UserSessionService = require('../Services/UserSessionService');
const { ValidationError, Op } = require('sequelize');
const {
  createAccessToken,
  createRefreshToken,
  verifyRefreshToken,
  verifyAccessTokenAllowExpired,
  parseCookies,
  refreshCookieName,
  refreshCookieOptions,
} = require('../utils/authTokens');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 8;
// Per email, whatever address the request claims (X-Forwarded-For can be made up), so guessing one account's password
// from many claimed addresses is limited too. Higher than the per-address limit so a coworker's typos can't lock it.
const MAX_LOGIN_ATTEMPTS_PER_EMAIL = 20;
const MAX_TRACKED_KEYS = 10000;
const loginAttempts = new Map();
const LOGIN_FAILED = 'Invalid email or password';
// Compared against when the email has no account, so a wrong email takes as long as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const normalizeEmail = (email = '') => String(email || '').trim().toLowerCase();
const getLoginKey = (req, email = '') => `${(req.ip || '').toLowerCase()}::${normalizeEmail(email)}`;
const getEmailKey = (email = '') => `email::${normalizeEmail(email)}`;

const isRateLimited = (key, max = MAX_LOGIN_ATTEMPTS) => {
  const record = loginAttempts.get(key);
  if (!record) return false;
  if (Date.now() > record.expiresAt) {
    loginAttempts.delete(key);
    return false;
  }
  return record.count >= max;
};

const sweepAttempts = () => {
  const now = Date.now();
  for (const [key, record] of loginAttempts) if (now > record.expiresAt) loginAttempts.delete(key);
  // Still too many (a flood of made-up addresses): drop the oldest. The per-email counts are kept first.
  if (loginAttempts.size > MAX_TRACKED_KEYS) {
    for (const key of loginAttempts.keys()) {
      if (loginAttempts.size <= MAX_TRACKED_KEYS) break;
      if (!key.startsWith('email::')) loginAttempts.delete(key);
    }
  }
};

const registerFailedAttempt = (key) => {
  const now = Date.now();
  if (loginAttempts.size >= MAX_TRACKED_KEYS) sweepAttempts();
  const record = loginAttempts.get(key);
  if (!record || now > record.expiresAt) {
    loginAttempts.set(key, { count: 1, expiresAt: now + LOGIN_WINDOW_MS });
    return;
  }
  record.count += 1;
  loginAttempts.set(key, record);
};

const clearFailedAttempts = (key) => {
  loginAttempts.delete(key);
};

const clearRefreshCookie = (res) => {
  const opts = refreshCookieOptions();
  res.clearCookie(refreshCookieName, {
    httpOnly: opts.httpOnly,
    secure: opts.secure,
    sameSite: opts.sameSite,
    path: opts.path,
  });
};

// Login route
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const rateKey = getLoginKey(req, email);
    const emailKey = getEmailKey(email);
    if (isRateLimited(rateKey) || isRateLimited(emailKey, MAX_LOGIN_ATTEMPTS_PER_EMAIL)) {
      return res.status(429).json({
        error: 'Too many failed login attempts. Please wait and try again.',
      });
    }

    // Validate input
    if (!email || !password) {
      return res.status(400).json({ 
        error: 'Email and password are required' 
      });
    }

    // Same answer for an unknown email and a wrong password, so the login page can't be used to find out which
    // emails have accounts. "Inactive" is said only to someone who typed the right password.
    const user = await User.findOne({ where: { email: String(email) } });
    const isValidPassword = user
      ? await user.validatePassword(String(password))
      : (await bcrypt.compare(String(password), DUMMY_HASH)) && false;
    if (!user || !isValidPassword) {
      registerFailedAttempt(rateKey);
      registerFailedAttempt(emailKey);
      return res.status(401).json({ error: LOGIN_FAILED });
    }
    if (!user.isActive) {
      return res.status(403).json({
        error: 'This account is inactive. Contact an administrator.',
      });
    }
    clearFailedAttempts(rateKey);
    clearFailedAttempts(emailKey);

    const sessionId = await UserSessionService.createSession(req, user.id);
    const token = createAccessToken(user, sessionId);
    const refreshToken = createRefreshToken(user, sessionId);

    res.cookie(refreshCookieName, refreshToken, refreshCookieOptions());

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    
    if (error instanceof ValidationError) {
      return res.status(400).json({ 
        error: 'Invalid input data' 
      });
    }

    res.status(500).json({ 
      error: 'An unexpected error occurred during login. Please try again.' 
    });
  }
});

router.post('/refresh', async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = cookies[refreshCookieName];
    if (!refreshToken) {
      return res.status(401).json({ error: 'Refresh token missing.' });
    }

    const decoded = verifyRefreshToken(refreshToken);
    if (decoded.type !== 'refresh') {
      return res.status(401).json({ error: 'Invalid refresh token.' });
    }

    if (!decoded.sessionId) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Invalid refresh token.' });
    }

    const [user, session] = await Promise.all([
      User.findOne({ where: { id: decoded.id } }),
      UserSessionService.findSession(decoded.sessionId),
    ]);
    if (!user || !user.isActive) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Invalid refresh token.' });
    }
    if (Number(user.tokenVersion || 0) !== Number(decoded.tokenVersion || 0)) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Refresh token expired.' });
    }
    // A logged-out, ended, idle or too-old session can't be renewed.
    const dead = UserSessionService.deadReason(session, user.id);
    if (dead) {
      if (dead === 'idle' || dead === 'expired') await UserSessionService.closeSession(decoded.sessionId);
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
    }

    const sessionId = decoded.sessionId;
    const newAccessToken = createAccessToken(user, sessionId);
    const rotatedRefreshToken = createRefreshToken(user, sessionId);
    res.cookie(refreshCookieName, rotatedRefreshToken, refreshCookieOptions());

    await UserSessionService.touchSession(sessionId);

    res.json({
      token: newAccessToken,
      user: {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    return res.status(401).json({ error: 'Invalid refresh token.' });
  }
});

router.post('/logout', async (req, res) => {
  const sessionIds = new Set();
  try {
    const cookies = parseCookies(req.headers.cookie);
    const refreshToken = cookies[refreshCookieName];
    if (refreshToken) {
      const decoded = verifyRefreshToken(refreshToken);
      if (decoded?.sessionId) sessionIds.add(decoded.sessionId);
    }
  } catch (error) {
    // Ignore an invalid or expired refresh cookie during logout.
  }
  try {
    const bearer = req.header('Authorization')?.replace('Bearer ', '');
    if (bearer) {
      const decoded = verifyAccessTokenAllowExpired(bearer);
      if (decoded?.type === 'access' && decoded.sessionId) sessionIds.add(decoded.sessionId);
    }
  } catch (error) {
    // Ignore a token we didn't sign.
  }
  for (const sid of sessionIds) {
    await UserSessionService.closeSession(sid).catch(() => {});
  }
  clearRefreshCookie(res);
  return res.json({ success: true });
});

router.post('/logout-all', auth, async (req, res) => {
  try {
    await User.update(
      { tokenVersion: Number(req.user.tokenVersion || 0) + 1 },
      { where: { id: req.user.id } }
    );
    await UserSessionService.closeAllSessionsForUser(req.user.id);
    clearRefreshCookie(res);
    return res.json({ success: true });
  } catch (error) {
    console.error('Logout-all error:', error);
    return res.status(500).json({ error: 'Failed to log out all sessions.' });
  }
});

// Get current user
router.get('/me', auth, async (req, res) => {
  try {
    res.json({
      id: req.user.id,
      name: req.user.name,
      username: req.user.username,
      email: req.user.email,
      role: req.user.role
    });
  } catch (error) {
    console.error('Get user error:', error);
    res.status(500).json({ 
      error: 'Failed to retrieve user information' 
    });
  }
});

// Get user permissions
router.get('/permissions', auth, getUserPermissions);

// Create user (admin only)
router.post('/users', adminAuth, async (req, res) => {
  try {
    const { name, username, email, password, role } = req.body;

    // Validate input
    if (!username || !email || !password) {
      return res.status(400).json({ 
        error: 'Username, email, and password are required' 
      });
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

    const validRoles = ['admin', 'listing', 'packing', 'warehouse_l1', 'warehouse_l2', 'accounts'];
    if (role && !validRoles.includes(role)) {
      return res.status(400).json({ error: 'Invalid role. Must be one of: ' + validRoles.join(', ') });
    }

    const user = await User.create({
      name,
      username,
      email,
      password,
      role: role || 'listing'
    });

    res.status(201).json({
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role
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

module.exports = router; 
