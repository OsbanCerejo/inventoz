"use strict";

// One guard for every Purchasing route: feature flag (area + level) AND the user's permission, both on the
// server. Admins pass permission checks as everywhere in Inventoz, but never bypass flags.

const PermissionService = require("../../../Services/PermissionService");
const { decidedByNewRules } = require("../../../core/access/enforce");

const can = (user, resource, action) => (user ? PermissionService.hasResourceAction(user, resource, action) : Promise.resolve(false));

/**
 * guard(featureFlags, { area, need: "read"|"write", resource, action, ruleDecides })
 * Express middleware. 404 when the area isn't enabled for this user, 403 without the permission.
 * ruleDecides: for a person switched over to the new rules, the route's rule (core/access/routePolicies.js) has already
 * decided the permission part, so the tick is not asked again. Only on routes whose rule accepts more than the tick
 * (lists other areas load to work, docs/permissions/SCREENS-AND-PERMISSIONS.md step 1); the area switch still decides.
 */
const guard = (featureFlags, { area, need = "read", resource, action, ruleDecides = false }) => {
  const flagCheck = featureFlags.requireArea(area, need);
  return (req, res, next) =>
    flagCheck(req, res, async (flagError) => {
      if (flagError) return next(flagError);
      if (!resource) return next();
      if (ruleDecides && decidedByNewRules(req)) return next();
      try {
        if (await can(req.user, resource, action)) return next();
        return res.status(403).json({ error: "You don't have permission for this.", code: "forbidden", permission: `${resource}.${action}` });
      } catch (error) {
        return next(error);
      }
    });
};

module.exports = { can, guard };
