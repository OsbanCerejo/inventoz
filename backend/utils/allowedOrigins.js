"use strict";

// The web addresses allowed to call this server from a browser (CORS, index.js), and the subset that is the staff app
// (allowed to renew a sign-in with the refresh cookie, routes/auth.js). CORS_ORIGIN adds addresses, comma-separated.

const STAFF_APP = [
  "http://localhost:3000",
  "http://localhost:5173",
  "https://inventoz-frontend.lprpnx.easypanel.host",
  "https://inventoz-backend.lprpnx.easypanel.host",
];
const OTHER_SITES = ["https://orders.hbadeals.com"];

const fromEnv = () =>
  String(process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

const allowedOrigins = () => [...STAFF_APP, ...OTHER_SITES, ...fromEnv()];

const staffAppOrigins = () => new Set([...STAFF_APP, ...fromEnv()]);

module.exports = { allowedOrigins, staffAppOrigins };
