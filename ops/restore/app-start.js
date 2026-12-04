"use strict";

// Starts the Inventoz backend inside the isolated restore network, after refusing anything unsafe.
// restore.js starts this container only after clear-secrets.sql has run and the outbound test has failed.

const fs = require("fs");

const refuse = (message) => {
  console.error(`[restore] refusing to start: ${message}`);
  process.exit(1);
};

if (String(process.env.INVENTOZ_SIDE_EFFECTS).toLowerCase() !== "off") refuse("INVENTOZ_SIDE_EFFECTS must be off");
if (fs.existsSync("/app/backend/.env")) refuse("backend/.env exists in the mounted tree; it could carry production settings");
const host = new URL(process.env.DATABASE_URL).hostname;
if (host !== "db") refuse(`DATABASE_URL must point at the restore database container, not ${host}`);

console.log("[restore] isolated start: side effects off, database container only");
require("/app/backend/index.js");
