"use strict";

// Dates for raw SQL. Sequelize 6.37 formats a Date passed in `replacements` in the computer's local time
// zone, not in the connection's configured zone (models/index.js: DB_TIMEZONE, "-04:00") that models use.
// Every Date a raw query writes goes through here, so it is stored exactly as a model would store it.

const { DataTypes } = require("sequelize");

const DATETIME = new DataTypes.mysql.DATE(); // whole seconds, like the models' DATE columns
const DATETIME_MS = new DataTypes.mysql.DATE(3);

/** Date → "YYYY-MM-DD HH:mm:ss" in the connection's zone (null stays null). */
const toSqlDateTime = (sequelize, date) =>
  date === null || date === undefined ? null : DATETIME.stringify(date, { timezone: sequelize.options.timezone });

/** Same, with milliseconds, for DATETIME(3) columns. */
const toSqlDateTimeMs = (sequelize, date) =>
  date === null || date === undefined ? null : DATETIME_MS.stringify(date, { timezone: sequelize.options.timezone });

module.exports = { toSqlDateTime, toSqlDateTimeMs };
