"use strict";

// Release 2, part 8: the ledger's integrity checks run every night (cron/purchasingControls.js) and each night's
// result is kept here, so a failure is seen even when nobody opens Reports, and the history shows since when.
// Additive: one new table, written only by the nightly job (one row per New York date, never updated).
//
// result: passed (every check passed), failed (at least one check failed; checksJson has every check with its
// detail), error (the checks could not run; errorMessage says why). waitingCount / waitingJson: invoices whose total
// changed and wait for a decision (decision R2-5). They are not failures, but the owner sees how many there are.

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`CREATE TABLE purchasingControlRuns (
       id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
       runDate DATE NOT NULL,
       ranAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
       durationMs INT NOT NULL DEFAULT 0,
       result ENUM('passed','failed','error') NOT NULL,
       checksJson JSON NULL,
       failedKeys VARCHAR(100) NULL,
       waitingCount INT NOT NULL DEFAULT 0,
       waitingJson JSON NULL,
       errorMessage VARCHAR(500) NULL,
       UNIQUE KEY pcr_run_date (runDate),
       CONSTRAINT pcr_error CHECK ((result = 'error') = (errorMessage IS NOT NULL))
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  },

  async down(queryInterface) {
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[runs]] = await q("SELECT COUNT(*) AS n FROM purchasingControlRuns");
    if (Number(runs.n) > 0) throw new Error("purchasingControlRuns has rows. Not dropping the nightly check history.");
    await q("DROP TABLE purchasingControlRuns");
  },
};
