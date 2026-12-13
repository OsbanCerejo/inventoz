"use strict";

// Sets the Inventoz owner (design section 4c). Run in the backend console:
//   node scripts/set-owner.js owner@example.com
// The owner has complete authority and nobody else can change their account. There is at most one owner. If there is
// already one, the script asks for that owner's email as confirmation before moving the role. Written to the security
// history.

const { ask } = require("./lib/consolePrompt");

const main = async () => {
  const email = String(process.argv[2] || "").trim().toLowerCase();
  if (!email) {
    console.log("Usage: node scripts/set-owner.js <the owner's email>");
    process.exit(2);
  }
  const { User, sequelize } = require("../models");
  const { securityStore } = require("../core/security/store");
  const { securityAudit } = require("../core/security/audit");
  const store = securityStore();
  if (!(await store.ready())) {
    console.log("The database update for checkpoint 1 is not applied yet (npm run migrate). Nothing changed.");
    process.exit(1);
  }
  const user = await User.findOne({ where: { email } });
  if (!user || !user.isActive) {
    console.log("No active account has that email. Nothing changed.");
    process.exit(1);
  }
  const currentId = await store.ownerId();
  if (currentId === Number(user.id)) {
    console.log(`${user.username} (${user.email}) is already the owner. Nothing changed.`);
    process.exit(0);
  }
  if (currentId) {
    const current = await User.findByPk(currentId, { attributes: ["id", "username", "email"] });
    console.log(`The owner now is ${current ? `${current.username} (${current.email})` : `user #${currentId}`}.`);
    const typed = (await ask("To move the owner role, type the CURRENT owner's email: ")).toLowerCase();
    if (!current || typed !== String(current.email).toLowerCase()) {
      console.log("That doesn't match. Nothing changed.");
      process.exit(1);
    }
  }
  await sequelize.transaction(async (transaction) => {
    await store.setOwner(user.id, transaction);
    await securityAudit().record(
      {
        event: "owner_set",
        actor: { userId: null },
        target: { type: "user", id: user.id },
        details: { via: "console", previousOwnerId: currentId || null, newOwner: user.username },
      },
      { transaction }
    );
  });
  console.log(`${user.username} (${user.email}) is now the owner.`);
  process.exit(0);
};

main().catch((error) => {
  console.error("set-owner failed:", error.message);
  process.exit(1);
});
