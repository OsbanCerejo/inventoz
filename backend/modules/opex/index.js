"use strict";
// Operating Expenses (what it costs to keep the business running: wages, rent, utilities, subscriptions, snacks,
// repairs, damages...). Mounted at /api/opex in index.js. Rules: docs/opex/RULES.md. Go-live: docs/opex/GO-LIVE.md.

const db = require("../../models");
const { createRouter } = require("./routes");
const { createAccessGuard } = require("./access");

// levelOf(userId): the person's Operating Expenses level (view, edit, owner) or null. Read-only; the access review
// (core/access) uses it to show what each person can do today.
const { levelOf } = createAccessGuard({ sequelize: db.sequelize });

module.exports = { router: createRouter({ sequelize: db.sequelize }), createRouter, levelOf };
