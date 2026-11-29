"use strict";

// Reports lane: a separate, small set of database connections for analytics pages.
//
// The main connection pool (models/index.js, 5 connections) is kept for packing, sorting,
// product pages and everything else people do on the floor. Analytics queries are heavy,
// and a single analytics page sends many of them at once; on the main pool they could take
// all 5 connections and make every scan wait. On this lane they can use at most
// REPORTS_DB_POOL_MAX connections, and MySQL cancels any analytics SELECT that runs longer
// than REPORTS_DB_QUERY_TIMEOUT_MS, so a runaway report cannot keep the database busy.
//
// Same database, same login and same settings as the main pool; only the pool size and the
// time limit differ. Use it only for read-only report queries.

const Sequelize = require("sequelize");
const { sequelize: mainDb } = require("../models");

const positiveNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// At most this many analytics queries run at the same time.
const POOL_MAX = positiveNumber(process.env.REPORTS_DB_POOL_MAX, 2);
// MySQL cancels an analytics SELECT that runs longer than this.
const QUERY_TIMEOUT_MS = positiveNumber(process.env.REPORTS_DB_QUERY_TIMEOUT_MS, 60000);
// How long an analytics query waits in line for one of the lane's connections before it
// fails. One analytics page sends 5 to 10 requests at once and they take turns on the lane,
// so this is longer than the main pool's 60 seconds.
const ACQUIRE_TIMEOUT_MS = positiveNumber(process.env.REPORTS_DB_ACQUIRE_TIMEOUT_MS, 120000);

const main = mainDb.config;
const mainOptions = mainDb.options;

const reportsDb = new Sequelize(main.database, main.username, main.password, {
  host: main.host,
  port: main.port,
  dialect: mainOptions.dialect,
  dialectOptions: mainOptions.dialectOptions,
  timezone: mainOptions.timezone,
  define: mainOptions.define,
  logging: false,
  pool: { max: POOL_MAX, min: 0, idle: 10000, acquire: ACQUIRE_TIMEOUT_MS },
});

reportsDb.addHook("afterConnect", (connection) =>
  new Promise((resolve) => {
    connection.query(`SET SESSION max_execution_time = ${Math.round(QUERY_TIMEOUT_MS)}`, (err) => {
      // Without the limit the lane still works (it is still capped at POOL_MAX connections).
      if (err) console.warn(`[reportsDb] could not set the analytics query time limit: ${err.message}`);
      resolve();
    });
  }));

reportsDb.lane = { poolMax: POOL_MAX, queryTimeoutMs: QUERY_TIMEOUT_MS, acquireTimeoutMs: ACQUIRE_TIMEOUT_MS };

module.exports = reportsDb;
