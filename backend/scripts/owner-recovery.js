"use strict";

// The owner's last-resort way back in (design section 6c; owner decision 2, Dec 13, 2026). For when the owner has lost
// both security keys and the backup codes. Run in the backend console (Easypanel > backend > Console), which only
// someone with the hosting account can reach:
//   node scripts/owner-recovery.js                  a one-time code for the second step
//   node scripts/owner-recovery.js --new-password   the same, and first set a new password (typed hidden)
// What it does:
// - asks for the owner's email as confirmation;
// - ends every session of the owner, on every device;
// - prints a one-time code, valid 15 minutes, that works once in the "Use a backup code" box after the password;
// - writes it to the security history (the code itself is never stored, only a bcrypt hash of it).
// Then: sign in, open Security, remove the lost keys, add new ones, and make new backup codes.

const { ask, askHidden } = require("./lib/consolePrompt");

const MIN_PASSWORD = 10;

const main = async () => {
  const wantsPassword = process.argv.includes("--new-password");
  const { User } = require("../models");
  const { securityStore } = require("../core/security/store");
  const { securityAudit } = require("../core/security/audit");
  const { mfaService } = require("../core/security/mfaService");
  const store = securityStore();
  if (!(await store.ready())) {
    console.log("The database update for checkpoint 1 is not applied yet (npm run migrate). Nothing changed.");
    process.exit(1);
  }
  const ownerId = await store.ownerId();
  if (!ownerId) {
    console.log("No owner is set. Set one with: node scripts/set-owner.js <email>. Nothing changed.");
    process.exit(1);
  }
  const owner = await User.findByPk(ownerId);
  if (!owner) {
    console.log("The owner's account no longer exists. Nothing changed.");
    process.exit(1);
  }
  console.log(`Owner account: ${owner.username}${owner.isActive ? "" : " (INACTIVE: it can't sign in)"}`);
  const typed = (await ask("Type the owner's email to continue: ")).toLowerCase();
  if (typed !== String(owner.email || "").toLowerCase()) {
    console.log("That doesn't match. Nothing changed.");
    process.exit(1);
  }

  if (wantsPassword) {
    const first = await askHidden(`New password (at least ${MIN_PASSWORD} characters, hidden): `);
    const second = await askHidden("Type it again: ");
    if (first !== second) {
      console.log("The two don't match. Nothing changed.");
      process.exit(1);
    }
    if (first.length < MIN_PASSWORD) {
      console.log(`Too short: at least ${MIN_PASSWORD} characters. Nothing changed.`);
      process.exit(1);
    }
    await owner.update({ password: first });
    await securityAudit().record({
      event: "owner_password_set",
      actor: { userId: null },
      target: { type: "user", id: owner.id },
      details: { via: "console" },
    });
    console.log("Password changed.");
  }

  const code = await mfaService().issueOwnerRecoveryCode({ ownerUserId: owner.id });
  console.log("");
  console.log("Every session of the owner has ended.");
  console.log(`One-time code (works once, for 15 minutes):  ${code}`);
  console.log("Sign in with the owner's email and password, choose \"Use a backup code\", and type this code.");
  console.log("Then open Security: remove the lost keys, add new ones, and make new backup codes.");
  process.exit(0);
};

main().catch((error) => {
  console.error("owner-recovery failed:", error.message);
  process.exit(1);
});
