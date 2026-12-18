"use strict";
// Returns (customer returns coming back into the warehouse). The routes are in routes/Returns.js, mounted at /returns.
// Plan and decisions: docs/returns/RETURNS-PLAN.md.

const { createReturnsService } = require("./service");
const constants = require("./constants");
const tracking = require("./tracking");

module.exports = { createReturnsService, constants, tracking, skuPlaces: require("./skuPlaces") };
