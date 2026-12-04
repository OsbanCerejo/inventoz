"use strict";

// Channel-independent notifications (owner requirement of Dec 4, §10–§13). Only the foundation:
// a message (what happened, for which topic) and its deliveries (to whom, by which channel, with what
// result). Email is the only channel wired today; WhatsApp and SMS later add a channel adapter, not tables.
// It also serves as the outbox / domain-event log of the addendum (§9): rows are written inside the
// business transaction and sent after commit by a worker. Payloads must never carry sensitive data.

const statements = [
  `CREATE TABLE notificationMessages (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     topic VARCHAR(64) NOT NULL,
     dedupeKey VARCHAR(191) NOT NULL,
     entityType VARCHAR(40) NULL,
     entityId VARCHAR(64) NULL,
     vendorId INT NULL,
     templateKey VARCHAR(64) NULL,
     payload JSON NOT NULL,
     scheduledFor DATETIME(3) NULL,
     createdBy INT NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY nm_dedupe (dedupeKey),
     KEY nm_topic (topic, createdAt),
     KEY nm_entity (entityType, entityId)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE notificationDeliveries (
     id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
     messageId BIGINT NOT NULL,
     channel VARCHAR(16) NOT NULL,
     recipientType VARCHAR(24) NOT NULL,
     recipientId VARCHAR(64) NULL,
     address VARCHAR(255) NOT NULL,
     status ENUM('pending','sending','sent','delivered','read','failed','cancelled','suppressed') NOT NULL DEFAULT 'pending',
     attempts INT NOT NULL DEFAULT 0,
     availableAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     lockedUntil DATETIME(3) NULL,
     provider VARCHAR(32) NULL,
     providerMessageId VARCHAR(128) NULL,
     lastError VARCHAR(500) NULL,
     sentAt DATETIME(3) NULL,
     deliveredAt DATETIME(3) NULL,
     readAt DATETIME(3) NULL,
     createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
     UNIQUE KEY nd_message_channel_address (messageId, channel, address),
     KEY nd_due (status, availableAt),
     KEY nd_provider (provider, providerMessageId),
     CONSTRAINT nd_message_fk FOREIGN KEY (messageId) REFERENCES notificationMessages (id),
     CONSTRAINT nd_channel CHECK (channel IN ('email','in_app','whatsapp','sms')),
     CONSTRAINT nd_recipient CHECK (recipientType IN ('user','vendor_contact','address'))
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
    const q = (sql) => queryInterface.sequelize.query(sql);
    const [[m]] = await q("SELECT COUNT(*) AS n FROM notificationMessages");
    if (Number(m.n) > 0) throw new Error("notificationMessages has rows. Not dropping notification history.");
    await q("DROP TABLE notificationDeliveries");
    await q("DROP TABLE notificationMessages");
  },
};
