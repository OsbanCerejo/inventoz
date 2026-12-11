"use strict";

// Dec 11, Part B of docs/purchasing/build/CREDIT-BUCKET-PLAN.md: the credit limit decides what is due now.
// 1. invoiceObligations.dueDateSource gains 'credit_limit': the part of an invoice over its vendor's credit limit, due
//    on the invoice's order date. Every other line keeps its source.
// 2. vendorApplications.pinReason: why a payment or credit was put on this invoice only (CB-7), instead of oldest
//    first: the reason staff gave, "Marked paid", or "Entered in the Invoice Tracker". Empty for every existing row.
// 3. purchasingSettings 'credit_limit_rule': the switch, off. Deploying changes nothing anyone sees; an admin switches
//    it on in Purchasing Settings, with a reason, after looking at the preview.

const SOURCES = ["terms", "manual", "extension", "legacy"];
const enumOf = (values) => `ENUM(${values.map((v) => `'${v}'`).join(",")})`;
const RULE = { on: false };

module.exports = {
  async up(queryInterface) {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });
    await q(`ALTER TABLE invoiceObligations MODIFY COLUMN dueDateSource ${enumOf([...SOURCES, "credit_limit"])} NOT NULL DEFAULT 'terms'`);
    await q("ALTER TABLE vendorApplications ADD COLUMN pinReason VARCHAR(500) NULL AFTER replacesId");
    await q("INSERT INTO purchasingSettings (settingKey, valueJson) VALUES ('credit_limit_rule', ?)", [JSON.stringify(RULE)]);
  },

  async down(queryInterface) {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });
    const [[lines]] = await q("SELECT COUNT(*) AS n FROM invoiceObligations WHERE dueDateSource = 'credit_limit'");
    if (Number(lines.n) > 0) {
      throw new Error(`${lines.n} due line(s) were set by the credit limit. Undoing this step would lose why they are due; not undoing it.`);
    }
    const [[changed]] = await q("SELECT COUNT(*) AS n FROM purchasingSettingsAudit WHERE entityType = 'setting' AND entityKey = 'credit_limit_rule'");
    if (Number(changed.n) > 0) throw new Error("The credit-limit switch was changed (it is in the settings history). Not undoing this step.");
    await q("DELETE FROM purchasingSettings WHERE settingKey = 'credit_limit_rule'");
    await q("ALTER TABLE vendorApplications DROP COLUMN pinReason");
    await q(`ALTER TABLE invoiceObligations MODIFY COLUMN dueDateSource ${enumOf(SOURCES)} NOT NULL DEFAULT 'terms'`);
  },

  RULE,
};
