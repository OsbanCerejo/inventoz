"use strict";

// Release 5.1 ("Show old data", decisions OD-1 to OD-11, docs/purchasing/build/RELEASE-5.1.md).
// 1. purchasingSettings: system-wide Purchasing settings, one row per key. The first is old_data: whether Purchasing
//    shows what was entered before the cut-off date (Dec 8, 2026, New York time). It starts as shown (OD-7), so
//    deploying changes nothing anyone sees; an admin switches it in Purchasing Settings, with a reason.
// 2. purchasingSettingsAudit.entityType gains 'setting', so each change is in the settings history like a flag's.

const OLD_DATA = { show: true, before: "2026-12-08" };

module.exports = {
  async up(queryInterface) {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });
    await q(
      `CREATE TABLE purchasingSettings (
         settingKey VARCHAR(60) NOT NULL PRIMARY KEY,
         valueJson JSON NOT NULL,
         updatedBy INT NULL,
         createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
         updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    await q("INSERT INTO purchasingSettings (settingKey, valueJson) VALUES ('old_data', ?)", [JSON.stringify(OLD_DATA)]);
    await q("ALTER TABLE purchasingSettingsAudit MODIFY COLUMN entityType ENUM('flag', 'authority', 'setting') NOT NULL");
  },

  async down(queryInterface) {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });
    const [[changed]] = await q("SELECT COUNT(*) AS n FROM purchasingSettingsAudit WHERE entityType = 'setting'");
    if (Number(changed.n) > 0) throw new Error("A Purchasing setting was changed (it is in the settings history). Not removing the settings.");
    await q("ALTER TABLE purchasingSettingsAudit MODIFY COLUMN entityType ENUM('flag', 'authority') NOT NULL");
    await q("DROP TABLE purchasingSettings");
  },

  OLD_DATA,
};
