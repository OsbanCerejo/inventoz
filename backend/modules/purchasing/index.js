"use strict";

// Public interface of the Purchasing module. Code outside backend/modules/purchasing may require only
// this file (enforced by test/architecture.test.js). Each work package exposes its stable surface through
// its own public.js; writes stay inside the module's services.

const db = require("../../models");
const constants = require("./constants");
const { createFeatureFlagService } = require("./flags/featureFlagService");
const { createAuthorityRegistry } = require("./flags/authorityRegistry");
const { createRouter } = require("./http/router");

const featureFlags = createFeatureFlagService({ sequelize: db.sequelize });
const authority = createAuthorityRegistry({ sequelize: db.sequelize });
const router = createRouter({ featureFlags, authority, sequelize: db.sequelize });

module.exports = {
  router,
  featureFlags: {
    evaluate: featureFlags.evaluate,
    requireArea: featureFlags.requireArea,
    describeForUser: featureFlags.describeForUser,
  },
  authority: {
    ownerOf: authority.ownerOf,
    legacyWriteGuard: authority.legacyWriteGuard,
  },
  constants,
  vendors: require("./vendors/public"),
  ledger: require("./ledger/public"),
  receiving: require("./receiving/public"),
  documents: require("./documents/public"),
};
