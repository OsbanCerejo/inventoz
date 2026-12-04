"use strict";

// Purchasing R0.6: exposure flags, write authority and their audit trail.
// Additive only. Every area starts "off", so deploying this migration changes nothing anyone can see.
// The lists below are a snapshot on purpose: migrations never import application code.

const AREAS = ["overview", "invoices", "receiving", "payments", "vendors", "reports", "settings"];

// [writeType, initial owner]. "legacy_route" = the Invoice Tracker's own route writes directly (today).
// "none" = a new kind of record nobody writes yet.
const WRITE_TYPES = [
  ["invoice.header_lines", "legacy_route"],
  ["invoice.shipment_tracking", "legacy_route"],
  ["invoice.due_dates", "legacy_route"],
  ["invoice.payment_status_fields", "legacy_route"],
  ["invoice.archive", "legacy_route"],
  ["receiving.stock_inbound", "legacy_route"],
  ["cost.acquisition", "legacy_route"],
  ["vendor.master", "legacy_route"],
  ["vendor.profile_terms", "none"],
  ["payments.record", "legacy_route"],
  ["credits.refunds_holds", "none"],
  ["documents.proofs_attachments", "legacy_route"],
  ["reminders.payment", "legacy_route"],
];

module.exports = {
  async up(queryInterface, Sequelize) {
    const now3 = Sequelize.literal("CURRENT_TIMESTAMP(3)");

    await queryInterface.createTable("purchasingFeatureFlags", {
      area: { type: Sequelize.STRING(40), primaryKey: true, allowNull: false },
      mode: { type: Sequelize.ENUM("off", "read", "write"), allowNull: false, defaultValue: "off" },
      audience: { type: Sequelize.ENUM("admins", "named", "permitted"), allowNull: false, defaultValue: "admins" },
      namedUserIds: { type: Sequelize.JSON, allowNull: true },
      updatedBy: { type: Sequelize.INTEGER, allowNull: true },
      createdAt: { type: Sequelize.DATE(3), allowNull: false, defaultValue: now3 },
      updatedAt: { type: Sequelize.DATE(3), allowNull: false, defaultValue: now3 },
    });

    await queryInterface.createTable("purchasingAuthority", {
      writeType: { type: Sequelize.STRING(60), primaryKey: true, allowNull: false },
      owner: { type: Sequelize.ENUM("legacy_route", "service", "none"), allowNull: false },
      stage: { type: Sequelize.STRING(4), allowNull: false, defaultValue: "S0" },
      approvalRef: { type: Sequelize.STRING(120), allowNull: true },
      firstNewRecordAt: { type: Sequelize.DATE(3), allowNull: true },
      changedBy: { type: Sequelize.INTEGER, allowNull: true },
      changedAt: { type: Sequelize.DATE(3), allowNull: false, defaultValue: now3 },
    });

    await queryInterface.createTable("purchasingSettingsAudit", {
      id: { type: Sequelize.BIGINT, primaryKey: true, autoIncrement: true, allowNull: false },
      entityType: { type: Sequelize.ENUM("flag", "authority"), allowNull: false },
      entityKey: { type: Sequelize.STRING(60), allowNull: false },
      beforeJson: { type: Sequelize.JSON, allowNull: true },
      afterJson: { type: Sequelize.JSON, allowNull: false },
      reason: { type: Sequelize.STRING(500), allowNull: false },
      userId: { type: Sequelize.INTEGER, allowNull: true },
      createdAt: { type: Sequelize.DATE(3), allowNull: false, defaultValue: now3 },
    });
    await queryInterface.addIndex("purchasingSettingsAudit", ["entityType", "entityKey", "createdAt"], {
      name: "psa_entity_created",
    });

    await queryInterface.bulkInsert(
      "purchasingFeatureFlags",
      AREAS.map((area) => ({ area, mode: "off", audience: "admins" }))
    );
    await queryInterface.bulkInsert(
      "purchasingAuthority",
      WRITE_TYPES.map(([writeType, owner]) => ({ writeType, owner, stage: "S0" }))
    );
  },

  async down(queryInterface) {
    // Refuse to discard settings that someone changed: down migrations never drop populated history.
    const [[audit]] = await queryInterface.sequelize.query("SELECT COUNT(*) AS n FROM purchasingSettingsAudit");
    if (Number(audit.n) > 0) {
      throw new Error(
        "purchasingSettingsAudit has rows: flags or authority were changed. Not dropping. Reset them through the documented procedure first."
      );
    }
    await queryInterface.dropTable("purchasingSettingsAudit");
    await queryInterface.dropTable("purchasingAuthority");
    await queryInterface.dropTable("purchasingFeatureFlags");
  },

  AREAS,
  WRITE_TYPES,
};
