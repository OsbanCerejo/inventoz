const express = require('express');
const { authAllowingPendingMfa, auth } = require('../middleware/auth');
const { mfaService } = require('../core/security/mfaService');
const { securityStore } = require('../core/security/store');
const { securityAudit } = require('../core/security/audit');

// Two-step sign-in, mounted at /auth/mfa (routes/auth.js). Every route needs a signed-in session. The ones used while
// signing in (status, set up the first key or app, confirm) also work before the second step is done; the rest need it.
const router = express.Router();

const handle = (fn) => async (req, res) => {
  try {
    if (!(await securityStore().ready())) {
      return res.status(503).json({ error: 'Two-step sign-in is not available until the database update is applied.', code: 'mfa_unavailable' });
    }
    return res.json(await fn(req));
  } catch (error) {
    if (error && error.status) return res.status(error.status).json({ error: error.message, code: error.code });
    console.error('Two-step sign-in error:', error && error.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

const c = (req) => mfaService().ctx(req);

router.get('/status', authAllowingPendingMfa, handle((req) => mfaService().status(c(req))));

router.post('/webauthn/register/options', authAllowingPendingMfa, handle((req) => mfaService().registrationOptions(c(req))));
router.post('/webauthn/register/verify', authAllowingPendingMfa, handle((req) => mfaService().registrationVerify(c(req), req.body || {})));
router.post('/webauthn/authenticate/options', authAllowingPendingMfa, handle((req) => mfaService().authenticationOptions(c(req))));
router.post('/webauthn/authenticate/verify', authAllowingPendingMfa, handle((req) => mfaService().authenticationVerify(c(req), req.body || {})));

router.post('/totp/setup', authAllowingPendingMfa, handle((req) => mfaService().totpSetup(c(req))));
router.post('/totp/confirm', authAllowingPendingMfa, handle((req) => mfaService().totpConfirm(c(req), req.body || {})));
router.post('/totp/verify', authAllowingPendingMfa, handle((req) => mfaService().totpVerify(c(req), req.body || {})));

router.post('/backup/verify', authAllowingPendingMfa, handle((req) => mfaService().backupVerify(c(req), req.body || {})));

// These need the second step done (auth), and a recent one (checked inside).
router.post('/backup/regenerate', auth, handle((req) => mfaService().regenerateBackupCodes(c(req))));
router.delete('/factors/:id', auth, handle((req) => mfaService().removeFactor(c(req), req.params.id)));

/** This person's own recent security events (sign-ins, keys added or removed), for their Security page. */
router.get('/history', auth, handle(async (req) => ({ events: await securityAudit().listForUser(req.user.id, { limit: 30 }) })));

module.exports = router;
