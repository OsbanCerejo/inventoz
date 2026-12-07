#!/usr/bin/env node
"use strict";

// Opening credits, refunds and holds in Purchasing (Release 3). Run in the backend folder:
//
//   node scripts/purchasing/open-credits.js --dry-run [--json]
//       Only reads. Shows who owns credits, refunds and holds now, whether the payment move has run, whether any
//       already exist, the control checks, and anything that blocks the opening.
//
//   node scripts/purchasing/open-credits.js --apply --approval <owner's approval reference> --reason "<why>"
//       Moves `credits.refunds_holds` to Purchasing in one transaction, with an audit row and an event. Before
//       committing it checks the result and the ledger's control checks; any problem rolls it back. Forward only:
//       there is no command to close it again (ADR 016). Running it again after it succeeded changes nothing.
//       Nothing in the Invoice Tracker changes.
//
//   node scripts/purchasing/open-credits.js --verify
//       Only reads. After the opening: Purchasing owns credits, refunds and holds, and the control checks pass.
//
// Exit codes: 0 done (or nothing to do), 1 blocked, refused or a check failed, 2 wrong arguments.

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const formatPlan = (p) => {
  const out = [];
  out.push("Opening credits, refunds and holds: dry run. Nothing was written.");
  out.push(
    p.opened
      ? "Already open: credits, refunds and holds are recorded in Purchasing."
      : `Today ${p.writeType} is owned by "${p.authority ? p.authority.owner : "nobody (no row)"}" (${p.authority ? p.authority.stage : "-"}). After: "service" (${p.stage}).`
  );
  out.push(`Payment move done: ${p.paymentsMoved ? "yes" : "NO"}`);
  out.push(`Already recorded: ${p.existing.credits} credit(s), ${p.existing.refunds} refund(s), ${p.existing.holds} hold(s)`);
  if (p.controls) {
    out.push(p.controls.ok ? `Control checks: all ${p.controls.count} pass` : `Control checks: ${p.controls.failed.length} of ${p.controls.count} FAIL`);
    p.controls.failed.forEach((c) => out.push(`  ${c.key}. ${c.name}: ${c.detail}`));
  }
  out.push("Invoice Tracker fields that would change: none");
  if (p.blockers.length) {
    out.push(`Blocking the opening: ${p.blockers.length}`);
    p.blockers.forEach((b) => out.push(`  BLOCKS: ${b}`));
  } else if (!p.opened) {
    out.push("Nothing blocks the opening.");
  }
  return out.join("\n");
};

const argValue = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

/** Runs the command. `sequelize` defaults to the application's configured database. */
const run = async ({ argv = process.argv.slice(2), sequelize = null, print = (line) => console.log(line), today } = {}) => {
  const modes = ["--dry-run", "--apply", "--verify"].filter((m) => argv.includes(m));
  if (modes.length !== 1) {
    print("Use exactly one of --dry-run, --apply or --verify (see the top of this file).");
    return { exitCode: 2 };
  }
  // eslint-disable-next-line global-require
  const db = sequelize || require("../../models").sequelize;
  const opening = purchasing().ledger.createCreditsOpening({ sequelize: db, ...(today ? { today } : {}) });

  if (modes[0] === "--dry-run") {
    const p = await opening.plan();
    print(argv.includes("--json") ? JSON.stringify(p, null, 2) : formatPlan(p));
    return { exitCode: p.blockers.length ? 1 : 0, plan: p };
  }

  if (modes[0] === "--verify") {
    const problems = await opening.verify();
    if (problems.length) problems.forEach((x) => print(`PROBLEM: ${x}`));
    else print("ok: credits, refunds and holds are open in Purchasing and the checks pass");
    return { exitCode: problems.length ? 1 : 0, problems };
  }

  const approvalRef = argValue(argv, "--approval");
  const reason = argValue(argv, "--reason");
  if (!approvalRef || !reason) {
    print('--apply needs --approval <reference> and --reason "<why>".');
    return { exitCode: 2 };
  }
  try {
    const result = await opening.apply({ approvalRef, reason });
    if (result.alreadyOpen) {
      print("Credits, refunds and holds were already open. Nothing was changed.");
      result.problems.forEach((x) => print(`PROBLEM: ${x}`));
      return { exitCode: result.problems.length ? 1 : 0, result };
    }
    print("Credits, refunds and holds are now open in Purchasing (admins only until a permission is granted).");
    print(`Approval ${result.approvalRef}; stage ${result.stage}; every check passed. Nothing in the Invoice Tracker changed.`);
    return { exitCode: 0, result };
  } catch (error) {
    print(`Refused: ${error.message}`);
    (Array.isArray(error.details) ? error.details : []).forEach((d) => print(`  ${d}`));
    return { exitCode: 1, error };
  }
};

if (require.main === module) {
  // eslint-disable-next-line global-require
  require("dotenv").config();
  run()
    .then(async ({ exitCode }) => {
      // eslint-disable-next-line global-require
      await require("../../models").sequelize.close();
      process.exit(exitCode);
    })
    .catch((error) => {
      console.error(`Opening credits, refunds and holds failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatPlan };
