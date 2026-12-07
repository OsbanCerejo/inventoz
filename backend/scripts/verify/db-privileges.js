#!/usr/bin/env node
"use strict";

// Read-only check before running the Purchasing migrations on a server: can this database user create the
// tables, foreign keys and triggers they need? Changes nothing. Run it in the backend folder:
//   node scripts/verify/db-privileges.js
// It prints the server settings and this user's grants that matter, then "ok" or what is missing.
// Exit code 0 = ready, 1 = something is missing, 2 = could not connect.
//
// Why: with binary logging on (RDS turns it on with automated backups), MySQL refuses CREATE TRIGGER from a
// user without SUPER unless log_bin_trust_function_creators = 1 (error 1419). RDS users never have SUPER.

const NEEDED = ["CREATE", "ALTER", "INDEX", "REFERENCES", "TRIGGER", "SELECT", "INSERT", "UPDATE", "DELETE", "DROP"];

/** Privileges granted on this database (or on everything) according to SHOW GRANTS lines. */
const privilegesFor = (grantLines, database) => {
  const found = new Set();
  const db = database.toLowerCase();
  grantLines.forEach((line) => {
    const m = /^GRANT (.+?) ON (\S+) TO /i.exec(line);
    if (!m) return;
    const scope = m[2].replace(/`/g, "").toLowerCase();
    const applies = scope === "*.*" || scope === `${db}.*`;
    if (!applies) return;
    m[1].split(",").map((p) => p.trim().toUpperCase()).forEach((p) => {
      if (p === "ALL PRIVILEGES" || p === "ALL") NEEDED.forEach((n) => found.add(n));
      else found.add(p);
    });
  });
  return found;
};

/** The verdict from the settings and grants; pure, so it is tested without a server. */
const assess = ({ logBin, trustCreators, privileges }) => {
  const problems = [];
  const missing = NEEDED.filter((p) => !privileges.has(p));
  if (missing.length) problems.push(`this user lacks: ${missing.join(", ")} on the database`);
  if (logBin && !trustCreators && !privileges.has("SUPER")) {
    problems.push(
      "binary logging is on and log_bin_trust_function_creators is 0: CREATE TRIGGER will fail (error 1419). " +
        "Set log_bin_trust_function_creators = 1 in the RDS parameter group first"
    );
  }
  return problems;
};

const main = async () => {
  const { sequelize } = require("../../models");
  let code = 0;
  try {
    const [[s]] = await sequelize.query(
      `SELECT VERSION() AS version, DATABASE() AS db, CURRENT_USER() AS user, @@log_bin AS logBin,
              @@log_bin_trust_function_creators AS trustCreators, @@lower_case_table_names AS lowerCase`
    );
    // Privileges that come through active roles (RDS grants the master user rds_superuser_role) only show
    // when SHOW GRANTS expands them with USING.
    const [[r]] = await sequelize.query("SELECT CURRENT_ROLE() AS roles");
    const roles = r.roles && r.roles !== "NONE" ? r.roles : null;
    const grants = (await sequelize.query(roles ? `SHOW GRANTS FOR CURRENT_USER() USING ${roles}` : "SHOW GRANTS"))[0].map(
      (row) => Object.values(row)[0]
    );
    if (roles) console.log(`active roles: ${roles}`);
    const privileges = privilegesFor(grants, s.db);
    console.log(`server: MySQL ${s.version}, database ${s.db}, user ${s.user}`);
    console.log(`binary logging: ${Number(s.logBin) ? "on" : "off"}; log_bin_trust_function_creators: ${Number(s.trustCreators)}; lower_case_table_names: ${s.lowerCase}`);
    console.log(`privileges on ${s.db}: ${[...privileges].filter((p) => NEEDED.includes(p) || p === "SUPER").sort().join(", ") || "none found"}`);
    const problems = assess({ logBin: Number(s.logBin) === 1, trustCreators: Number(s.trustCreators) === 1, privileges });
    if (problems.length) {
      problems.forEach((p) => console.log(`NOT READY: ${p}`));
      code = 1;
    } else {
      console.log("ok: this user can run the Purchasing migrations (tables, foreign keys and triggers)");
    }
  } catch (error) {
    console.log(`could not check: ${error.message}`);
    code = 2;
  } finally {
    await sequelize.close().catch(() => {});
  }
  process.exit(code);
};

if (require.main === module) main();

module.exports = { privilegesFor, assess, NEEDED };
