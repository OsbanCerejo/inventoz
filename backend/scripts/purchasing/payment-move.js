#!/usr/bin/env node
"use strict";

// The payment move (Release 2, bundle B1). Run in the backend folder:
//
//   node scripts/purchasing/payment-move.js --dry-run [--changes-only] [--json]
//       Only reads. Prints, for every invoice, its schedule, the legacy settlements it would get, its payment
//       fields now and after the move, and anything that blocks the move.
//
//   node scripts/purchasing/payment-move.js --apply --approval <owner's approval reference> --reason "<why>"
//       Runs the move in one transaction: schedules, legacy settlements, write authority to Purchasing, the
//       Invoice Tracker's payment fields from the ledger. Before committing it checks the result against the
//       dry run and the ledger's control checks; any difference rolls everything back. Forward only: there is
//       no undo command (ADR 016). Running it again after it succeeded changes nothing.
//
//   node scripts/purchasing/payment-move.js --verify
//       Only reads. After the move: the control checks, including "Invoice Tracker payment fields equal the
//       ledger".
//
// Exit codes: 0 done (or nothing to do), 1 blocked, refused or a check failed, 2 wrong arguments.

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const money = (c) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
const pad = (s, n) => String(s ?? "").slice(0, n).padEnd(n);
const fields = (f) =>
  `${f.paymentStatus}${f.paymentDate ? ` paid ${f.paymentDate}` : ""}${f.paymentDueBy ? ` due ${f.paymentDueBy}` : ""}${
    f.partialPaymentAmountCents !== null && f.partialPaymentAmountCents !== undefined ? ` partial ${money(f.partialPaymentAmountCents)}` : ""
  }`;

const formatPlan = (p, { changesOnly = false } = {}) => {
  const out = [];
  out.push("Payment move dry run. Nothing was written.");
  out.push(p.moved ? "The payment move has already run: payments are recorded in Purchasing." : "Payments are recorded in the Invoice Tracker today.");
  out.push(`Write authority: ${p.authority.map((a) => `${a.writeType} = ${a.owner} (${a.stage})`).join("; ")}`);
  out.push(`Invoices: ${p.invoices}; schedules to create: ${p.toSchedule}`);
  out.push(`Legacy settlements to record: ${p.settlements}, total ${money(p.settlementCents)}`);
  if (p.existingLegacySettlements.count) {
    out.push(`Legacy settlements already in the ledger: ${p.existingLegacySettlements.count}, total ${money(p.existingLegacySettlements.cents)}`);
  }
  out.push(`Payment status now:   ${JSON.stringify(p.statusBefore)}`);
  out.push(`Payment status after: ${JSON.stringify(p.statusAfter)}`);
  out.push(`Invoices whose Invoice Tracker payment fields would change: ${p.changed}`);
  out.push(`Invoices blocking the move: ${p.blocked}`);
  out.push("");
  out.push(`${pad("Invoice", 20)} ${pad("Vendor", 22)} ${pad("Total", 12)} ${pad("Schedule", 16)} Now -> after | settlements | notes`);
  p.items
    .filter((i) => !changesOnly || i.changes.length || i.blockers.length || i.notes.length)
    .forEach((i) => {
      const settlements = i.settlements.map((s) => `${money(s.amountCents)} on ${s.date} (${s.source})`).join("; ");
      const notes = [...i.blockers.map((b) => `BLOCKS: ${b}`), ...i.notes].join("; ");
      const change = i.changes.length ? `${fields(i.before)} -> ${fields(i.expected)}` : `${fields(i.before)} (unchanged)`;
      out.push(
        `${pad(`${i.invoiceNumber} #${i.invoiceId}`, 20)} ${pad(i.vendorName, 22)} ${pad(money(i.totalCents), 12)} ${pad(i.schedule.source, 16)} ${[change, settlements, notes]
          .filter(Boolean)
          .join(" | ")}`
      );
    });
  return out.join("\n");
};

const argValue = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

/** Runs the command. `sequelize` defaults to the application's configured database. */
const run = async ({ argv = process.argv.slice(2), sequelize = null, print = (line) => console.log(line), today, clock } = {}) => {
  const modes = ["--dry-run", "--apply", "--verify"].filter((m) => argv.includes(m));
  if (modes.length !== 1) {
    print("Use exactly one of --dry-run, --apply or --verify (see the top of this file).");
    return { exitCode: 2 };
  }
  // eslint-disable-next-line global-require
  const db = sequelize || require("../../models").sequelize;
  const move = purchasing().ledger.createPaymentMove({ sequelize: db, ...(today ? { today } : {}), ...(clock ? { clock } : {}) });

  if (modes[0] === "--dry-run") {
    const p = await move.plan();
    print(argv.includes("--json") ? JSON.stringify(p, null, 2) : formatPlan(p, { changesOnly: argv.includes("--changes-only") }));
    return { exitCode: p.blocked ? 1 : 0, plan: p };
  }

  if (modes[0] === "--verify") {
    const problems = await move.verify();
    if (problems.length) problems.forEach((x) => print(`PROBLEM: ${x}`));
    else print("ok: the payment move's checks pass");
    return { exitCode: problems.length ? 1 : 0, problems };
  }

  const approvalRef = argValue(argv, "--approval");
  const reason = argValue(argv, "--reason");
  if (!approvalRef || !reason) {
    print('--apply needs --approval <reference> and --reason "<why>".');
    return { exitCode: 2 };
  }
  try {
    const result = await move.apply({ approvalRef, reason });
    if (result.alreadyMoved) {
      print("The payment move had already run. Nothing was changed.");
      result.problems.forEach((x) => print(`PROBLEM: ${x}`));
      return { exitCode: result.problems.length ? 1 : 0, result };
    }
    const s = result.summary;
    print("Payment move done. Payments are now recorded in Purchasing.");
    print(`Invoices: ${s.invoices}; schedules created: ${s.scheduled}; legacy settlements: ${s.settlements} (${money(s.settlementCents)})`);
    print(`Invoice Tracker payment fields changed on ${s.fieldsChanged} invoice(s); every check passed.`);
    result.changes.forEach((c) => print(`  #${c.invoiceId}: ${fields(c.before)} -> ${fields(c.after)}`));
    return { exitCode: 0, result };
  } catch (error) {
    print(`Refused: ${error.message}`);
    (Array.isArray(error.details) ? error.details : []).forEach((d) =>
      print(typeof d === "string" ? `  ${d}` : `  ${d.invoiceNumber} #${d.invoiceId}: ${d.blockers.join(" ")}`)
    );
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
      console.error(`Payment move failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatPlan };
