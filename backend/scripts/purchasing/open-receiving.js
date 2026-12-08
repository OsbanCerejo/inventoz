#!/usr/bin/env node
"use strict";

// Opening receiving in Purchasing (Release 5). Run in the backend folder:
//
//   node scripts/purchasing/open-receiving.js --dry-run [--json]
//       Only reads. Shows who owns the two receiving write types now, whether invoice entry is open (Release 4) and
//       migration 100 is applied, what is being received right now, the invoices the old "items added later" rule may
//       have kept out of stock (to check; nothing here changes them), the control checks, and anything that blocks the
//       opening.
//
//   node scripts/purchasing/open-receiving.js --apply --approval <owner's approval reference> --reason "<why>"
//       Moves receiving.stock_inbound and cost.acquisition to ReceivingService in one transaction, with audit rows and
//       an event. Before committing it checks the result and the ledger's control checks; any problem rolls it back.
//       Forward only: there is no command to close it again. Running it again after it succeeded changes nothing.
//       Both screens keep receiving; from then on they apply Release 5's rules (R5-4, R5-5).
//
//   node scripts/purchasing/open-receiving.js --verify
//       Only reads. After the opening: the service owns the two write types, migration 100 is applied, the control
//       checks pass.
//
// Exit codes: 0 done (or nothing to do), 1 blocked, refused or a check failed, 2 wrong arguments.

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const formatPlan = (p) => {
  const out = [];
  out.push("Opening receiving in Purchasing: dry run. Nothing was written.");
  out.push(p.opened ? "Already open: invoices are received through Purchasing's ReceivingService rules." : `After: every write type below owned by "service" (${p.stage}).`);
  p.authority.forEach((a) => out.push(`  ${a.writeType}: ${a.owner || "no row"} (${a.stage || "-"})`));
  out.push(`Invoice entry open in Purchasing (Release 4): ${p.entryOpen ? "yes" : "NO"}`);
  out.push(`Migration 20261208_purchasing_100_receiving applied: ${p.migrated ? "yes" : "NO"}`);
  out.push(
    `Being received now: ${p.receiving.partlyReceived} partly received, ${p.receiving.countedNotReceived} counted but nothing received yet, ` +
      `${p.receiving.recordOnlyOpen} record-only not finished; ${p.receiving.countedWithDifference} line(s) counted with a difference, not received ` +
      "(from the opening, Verify All keeps their counts)"
  );
  if (p.r55.count) {
    out.push(`Invoices to check (items added later made the whole invoice record-only; its own lines received since, or waiting): ${p.r55.count}`);
    p.r55.examples.forEach((c) =>
      out.push(
        `  invoice ${c.invoiceId} ${c.vendorName} ${c.invoiceNumber} (${c.inboundStatus}): own lines received since ${c.ownReceivedSince}, waiting ${c.ownWaiting}, received before ${c.ownReceivedBefore}`
      )
    );
    if (p.r55.count > p.r55.examples.length) out.push(`  ... and ${p.r55.count - p.r55.examples.length} more (--json lists all)`);
    out.push("  These stay as they are: the opening doesn't change them. Fixing their stock would be a separate repair.");
  } else {
    out.push("Invoices to check (items added later made the whole invoice record-only): none");
  }
  if (p.controls) {
    out.push(p.controls.ok ? `Control checks: all ${p.controls.count} pass` : `Control checks: ${p.controls.failed.length} of ${p.controls.count} FAIL`);
    p.controls.failed.forEach((c) => out.push(`  ${c.key}. ${c.name}: ${c.detail}`));
  }
  out.push("Invoice Tracker rows that would change: none (only the two write-authority rows, their audit rows and one event)");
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
  const opening = purchasing().receiving.createReceivingOpening({ sequelize: db, ...(today ? { today } : {}) });

  if (modes[0] === "--dry-run") {
    const p = await opening.plan();
    if (argv.includes("--json")) print(JSON.stringify(p, null, 2));
    else print(formatPlan(p));
    return { exitCode: p.blockers.length ? 1 : 0, plan: p };
  }

  if (modes[0] === "--verify") {
    const problems = await opening.verify();
    if (problems.length) problems.forEach((x) => print(`PROBLEM: ${x}`));
    else print("ok: receiving is open in Purchasing and the checks pass");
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
      print("Receiving was already open. Nothing was changed.");
      result.problems.forEach((x) => print(`PROBLEM: ${x}`));
      return { exitCode: result.problems.length ? 1 : 0, result };
    }
    print("Receiving is now open in Purchasing (admins only until the permission is granted).");
    print(`Approval ${result.approvalRef}; stage ${result.stage}; every check passed. The Invoice Tracker keeps receiving, with Release 5's rules.`);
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
      console.error(`Opening receiving failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatPlan };
