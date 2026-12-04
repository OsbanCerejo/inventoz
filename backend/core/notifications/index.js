"use strict";

// Notifications core: channel-independent messages and deliveries (owner requirement §10–§13).
// Usage: const notifications = createNotificationService({ sequelize });
//        await notifications.enqueue(transaction, { topic, dedupeKey, ..., recipients: [...] });
//        notifications.startWorker();   // the lead wires this behind INVENTOZ_JOBS and NOTIFICATIONS_WORKER=on

module.exports = {
  ...require("./NotificationService"),
  ...require("./channels"),
  ...require("./payloadGuard"),
};
