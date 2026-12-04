"use strict";

// Daily counts of requests to /uploads (addendum R1.1). Before /uploads stops being public we need to know
// what fetches those files: the app's own pages, marketplaces that copied an image link, bots, or nobody.
// Container logs vanish at every redeploy, so the counts are kept here: one row per day, folder, referring
// site, kind of client and status class. No file contents, no user ids, no IP addresses.

const statements = [
  `CREATE TABLE uploadsAccessDaily (
     day DATE NOT NULL,
     folder VARCHAR(64) NOT NULL,
     refererHost VARCHAR(190) NOT NULL,
     agent VARCHAR(60) NOT NULL,
     statusClass CHAR(3) NOT NULL,
     requests INT UNSIGNED NOT NULL,
     examplePath VARCHAR(255) NOT NULL,
     firstSeenAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     lastSeenAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     PRIMARY KEY (day, folder, refererHost, agent, statusClass),
     KEY uad_day (day)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

module.exports = {
  async up(queryInterface) {
    for (const sql of statements) {
      // eslint-disable-next-line no-await-in-loop
      await queryInterface.sequelize.query(sql);
    }
  },
  async down(queryInterface) {
    // Only counts: dropping loses the observation window but no business data.
    await queryInterface.sequelize.query("DROP TABLE IF EXISTS uploadsAccessDaily");
  },
};
