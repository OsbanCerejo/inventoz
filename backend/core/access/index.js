"use strict";

// The new access system, checkpoint 2 (docs/permissions/PERMISSIONS-DESIGN.md; docs/security/CHECKPOINT2-DEPLOY.md).
// Mounted by index.js: shadow mode's watcher before every router, and the owner's review API at /api/access.
// Today's access system keeps deciding every request; nothing here can let anyone in or keep anyone out.

const db = require("../../models");
const { createAccessStore } = require("./store");
const { createTodayLoader } = require("./today");
const { createAccessService } = require("./service");
const { createShadow } = require("./shadow");
const { createShadowReport } = require("./shadowReport");
const { createAccessRouter } = require("./router");
const { securityAudit } = require("../security/audit");

const createAccess = ({ sequelize = db.sequelize, purchasing, opexLevelOf, env = process.env, now = () => Date.now() } = {}) => {
  const store = createAccessStore({ sequelize });
  const shadow = createShadow({ store, purchasing, env, now });
  const today = createTodayLoader({ sequelize, purchasing, opexLevelOf });
  const audit = securityAudit();
  const service = createAccessService({ sequelize, store, today, audit, now, onChange: () => shadow.applySetting().catch(() => {}) });
  const report = createShadowReport({ store, shadow, now });
  const router = createAccessRouter({ store, service, shadow, report, audit });
  return { store, shadow, today, service, report, router };
};

module.exports = { createAccess };
