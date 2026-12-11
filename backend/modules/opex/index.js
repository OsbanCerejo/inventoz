"use strict";
// Operating Expenses (what it costs to keep the business running: wages, rent, utilities, subscriptions, snacks,
// repairs, damages...). Mounted at /api/opex in index.js. Rules: docs/opex/RULES.md. Go-live: docs/opex/GO-LIVE.md.

const db = require("../../models");
const { createRouter } = require("./routes");

module.exports = { router: createRouter({ sequelize: db.sequelize }), createRouter };
