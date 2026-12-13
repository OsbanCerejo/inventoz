"use strict";

// Checks the security history's hash chain (design section 9). Read-only. Run in the backend console:
//   node scripts/verify-security-history.js
// Exit code 0 when every entry is intact, 1 when an entry was changed or removed (the message says which).

const main = async () => {
  const { securityTablesReady } = require("../core/security/ready");
  const { securityAudit } = require("../core/security/audit");
  if (!(await securityTablesReady())) {
    console.log("The database update for checkpoint 1 is not applied yet (npm run migrate).");
    process.exit(1);
  }
  const result = await securityAudit().verify();
  if (result.ok) {
    console.log(`Security history intact: ${result.rows} entries.`);
    process.exit(0);
  }
  const what = {
    missing: `entry number ${result.seq} is missing`,
    changed: `entry number ${result.seq} was changed`,
    head: `the newest entry doesn't match the record of the newest entry (number ${result.seq})`,
  }[result.problem];
  console.log(`Security history BROKEN: ${what || result.problem}.`);
  process.exit(1);
};

main().catch((error) => {
  console.error("verify-security-history failed:", error.message);
  process.exit(1);
});
