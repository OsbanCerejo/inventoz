"use strict";

// The new access system (docs/permissions/PERMISSIONS-DESIGN.md; docs/security/CHECKPOINT2-DEPLOY.md and
// CHECKPOINT3-DEPLOY.md). Mounted by index.js: shadow mode's watcher before every router, and the owner's API at
// /api/access. Checkpoint 3 adds the switch (enforce.js), asked by the login check on every signed-in request: it
// decides only for people the owner has switched over; today's checks decide for everyone else.

const db = require("../../models");
const { createAccessStore } = require("./store");
const { createTodayLoader } = require("./today");
const { createAccessService } = require("./service");
const { createShadow } = require("./shadow");
const { createShadowReport } = require("./shadowReport");
const { createAccessRouter } = require("./router");
const { createEnforcer, setEnforcer } = require("./enforce");
const { securityAudit } = require("../security/audit");

let current = null;

const createAccess = ({ sequelize = db.sequelize, purchasing, opexLevelOf, env = process.env, now = () => Date.now(), shareEnforcer = true } = {}) => {
  const store = createAccessStore({ sequelize });
  const today = createTodayLoader({ sequelize, purchasing, opexLevelOf });
  const shadow = createShadow({ store, purchasing, today, env, now });
  const enforcer = createEnforcer({ sequelize, store, env, now });
  // One switch per process: the login check (middleware/auth.js) asks this one.
  if (shareEnforcer) setEnforcer(enforcer);
  const audit = securityAudit();
  const service = createAccessService({
    sequelize,
    store,
    today,
    audit,
    now,
    enforcer,
    purchasing,
    onChange: () => shadow.applySetting().catch(() => {}),
  });
  const report = createShadowReport({ store, shadow, now });
  const router = createAccessRouter({ store, service, shadow, report, audit });
  const access = { store, shadow, today, service, report, router, enforcer };
  current = access;
  return access;
};

/**
 * The access system of this process, for routers outside /api/access (the Users page). Made with the usual parts when
 * index.js (or a test) hasn't made one yet.
 */
const currentAccess = () => {
  if (!current) {
    // eslint-disable-next-line global-require
    const purchasing = require("../../modules/purchasing");
    // eslint-disable-next-line global-require
    const opex = require("../../modules/opex");
    createAccess({ purchasing: purchasing.featureFlags, opexLevelOf: opex.levelOf });
  }
  return current;
};

module.exports = { createAccess, currentAccess };
