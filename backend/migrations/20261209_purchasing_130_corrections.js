"use strict";

// Release 5.3 (Corrections: fix a line entered under the wrong SKU, decisions SC-1 to SC-6,
// docs/purchasing/build/RELEASE-5.3.md). Only the flag row of the new "corrections" area, off and for admins, as every
// area starts. Corrections write no table of their own: they change existing rows and record an activity log row and
// a Purchasing event, so deploying this changes nothing anyone can see until an admin turns the area on.

const AREA = "corrections";

module.exports = {
  AREA,

  async up(queryInterface) {
    await queryInterface.sequelize.query("INSERT IGNORE INTO purchasingFeatureFlags (area, mode, audience) VALUES (?, 'off', 'admins')", {
      replacements: [AREA],
    });
  },

  async down(queryInterface) {
    const [[flag]] = await queryInterface.sequelize.query("SELECT mode FROM purchasingFeatureFlags WHERE area = ?", { replacements: [AREA] });
    if (flag && flag.mode !== "off") throw new Error("Corrections is turned on. Turn it off in Purchasing Settings first.");
    await queryInterface.sequelize.query("DELETE FROM purchasingFeatureFlags WHERE area = ?", { replacements: [AREA] });
  },
};
