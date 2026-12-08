#!/usr/bin/env node
"use strict";

// Opening invoice entry in Purchasing (Release 4). Run in the backend folder:
//
//   node scripts/purchasing/open-invoice-entry.js --dry-run [--json]
//       Only reads. Shows who owns the five invoice-entry write types now, whether the payment move has run, whether
//       every old invoice file and payment proof has its copy in private storage, the control checks, and anything
//       that blocks the opening.
//
//   node scripts/purchasing/open-invoice-entry.js --apply --approval <owner's approval reference> --reason "<why>"
//       Moves invoice.header_lines, invoice.shipment_tracking, invoice.archive, vendor.master and
//       documents.proofs_attachments to the services in one transaction, with audit rows and an event. Before
//       committing it checks the result and the ledger's control checks; any problem rolls it back. Forward only:
//       there is no command to close it again. Running it again after it succeeded changes nothing.
//       Both screens keep working; from then on they apply Release 4's rules.
//
//   node scripts/purchasing/open-invoice-entry.js --verify
//       Only reads. After the opening: the services own the five write types, no old file lacks its copy, the control
//       checks pass.
//
// Exit codes: 0 done (or nothing to do), 1 blocked, refused or a check failed, 2 wrong arguments.

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const formatPlan = (p) => {
  const out = [];
  out.push("Opening invoice entry in Purchasing: dry run. Nothing was written.");
  out.push(p.opened ? "Already open: invoices are added and edited through Purchasing's services." : `After: every write type below owned by "service" (${p.stage}).`);
  p.authority.forEach((a) => out.push(`  ${a.writeType}: ${a.owner || "no row"} (${a.stage || "-"})`));
  out.push(`Payment move done: ${p.paymentsMoved ? "yes" : "NO"}`);
  out.push(
    p.files.pending
      ? `Old files without a copy in private storage: ${p.files.pending} (${p.files.pendingInvoiceFiles} invoice file(s), ${p.files.pendingProofs} payment proof(s))`
      : "Old files without a copy in private storage: none"
  );
  if (p.files.notCopied) out.push(`Old files the owner accepted as not copyable: ${p.files.notCopied}`);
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
  const opening = purchasing().invoices.createInvoiceEntryOpening({ sequelize: db, ...(today ? { today } : {}) });

  if (modes[0] === "--dry-run") {
    const p = await opening.plan();
    print(argv.includes("--json") ? JSON.stringify(p, null, 2) : formatPlan(p));
    return { exitCode: p.blockers.length ? 1 : 0, plan: p };
  }

  if (modes[0] === "--verify") {
    const problems = await opening.verify();
    if (problems.length) problems.forEach((x) => print(`PROBLEM: ${x}`));
    else print("ok: invoice entry is open in Purchasing, every old file has its copy, and the checks pass");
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
      print("Invoice entry was already open. Nothing was changed.");
      result.problems.forEach((x) => print(`PROBLEM: ${x}`));
      return { exitCode: result.problems.length ? 1 : 0, result };
    }
    print("Invoice entry is now open in Purchasing (admins only until a permission is granted).");
    print(`Approval ${result.approvalRef}; stage ${result.stage}; every check passed. The Invoice Tracker keeps working with the same rules.`);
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
      console.error(`Opening invoice entry failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatPlan };
