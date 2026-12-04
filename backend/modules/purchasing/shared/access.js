"use strict";

// One guard for every Purchasing route: feature flag (area + level) AND the user's permission, both on the
// server. Admins pass permission checks as everywhere in Inventoz, but never bypass flags.

const PermissionService = require("../../../Services/PermissionService");

const can = (user, resource, action) => (user ? PermissionService.hasResourceAction(user, resource, action) : Promise.resolve(false));

/**
 * guard(featureFlags, { area, need: "read"|"write", resource, action })
 * Express middleware. 404 when the area isn't enabled for this user, 403 without the permission.
 */
const guard = (featureFlags, { area, need = "read", resource, action }) => {
  const flagCheck = featureFlags.requireArea(area, need);
  return (req, res, next) =>
    flagCheck(req, res, async (flagError) => {
      if (flagError) return next(flagError);
      if (!resource) return next();
      try {
        if (await can(req.user, resource, action)) return next();
        return res.status(403).json({ error: "You don't have permission for this.", code: "forbidden", permission: `${resource}.${action}` });
      } catch (error) {
        return next(error);
      }
    });
};

module.exports = { can, guard };
