"use strict";

// Whether the checkpoint 1 tables exist yet (migration 20261213_security_020_history_mfa_owner).
// Between deploying the code and running that migration, the new tables are missing: two-step sign-in and the security
// history then stay out of the way, so sign-in keeps working as before. Once the tables are found, they are assumed to
// stay; until then they are looked for again at most every 30 seconds.

const RECHECK_MS = 30 * 1000;
const TABLES = ["securityaudit", "securityaudithead", "usersecurity", "mfacredentials", "mfabackupcodes", "mfachallenges"];

let ready = false;
let checkedAt = 0;
let pending = null;

const look = async (sequelize) => {
  const [rows] = await sequelize.query(
    `SELECT LOWER(TABLE_NAME) AS name FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN (:tables)`,
    { replacements: { tables: TABLES } }
  );
  const [[column]] = await sequelize.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'usersessions' AND COLUMN_NAME = 'mfaAt'`
  );
  return rows.length === TABLES.length && Number(column.n) === 1;
};

/** True once the tables exist. Never throws: a failed check counts as "not yet". */
const securityTablesReady = async (sequelize) => {
  if (ready) return true;
  if (Date.now() - checkedAt < RECHECK_MS) return false;
  if (!pending) {
    pending = look(sequelize || require("../../models").sequelize)
      .then((found) => {
        ready = found;
        return found;
      })
      .catch(() => false)
      .finally(() => {
        checkedAt = Date.now();
        pending = null;
      });
  }
  return pending;
};

/** The last answer, without a database query (false until a check has found the tables). */
const securityTablesKnownReady = () => ready;

/** Test hook. */
const resetForTests = () => {
  ready = false;
  checkedAt = 0;
  pending = null;
};

module.exports = { securityTablesReady, securityTablesKnownReady, resetForTests };
