#!/usr/bin/env node
"use strict";

// Legacy settlements dry run (ADR 006, payment cutover B1). Reads the Invoice Tracker's payment fields and
// partial-payment rows from the configured database and prints a reconciliation report: original status,
// derived status, proposed legacy settlements and differences. It flags invoices created as "partial" whose
// first payment row is dated with the due date (a known legacy behaviour). It writes nothing: only SELECTs,
// and it refuses to run without --dry-run.
//
//   node scripts/purchasing/legacy-settlements.js --dry-run [--json] [--differences-only]

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const money = (c) => `$${(c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
const pad = (s, n) => String(s ?? "").slice(0, n).padEnd(n);

const formatReport = (report, { differencesOnly = false } = {}) => {
  const out = [];
  out.push("Legacy settlements dry run. Nothing was written.");
  out.push(`Invoices: ${report.invoices}`);
  out.push(`Original status: ${JSON.stringify(report.byOriginalStatus)}`);
  out.push(`Derived status:  ${JSON.stringify(report.byDerivedStatus)}`);
  out.push(`With differences: ${report.withDifferences}; flagged: ${report.flagged}`);
  out.push(`Proposed legacy settlements: ${report.proposedSettlements}, total ${money(report.proposedSettlementCents)}`);
  out.push("");
  out.push(`${pad("Invoice", 18)} ${pad("Vendor", 24)} ${pad("Original", 8)} ${pad("Derived", 8)} ${pad("Total", 13)} ${pad("Settled", 13)} Settlements / differences / flags`);
  report.items
    .filter((i) => !differencesOnly || i.differences.length || i.flags.length)
    .forEach((i) => {
      const settlements = i.proposedSettlements.map((s) => `${money(s.amountCents)} on ${s.date} (${s.source})`).join("; ");
      const notes = [...i.differences, ...i.flags.map((f) => `FLAG ${f}`)].join("; ");
      out.push(
        `${pad(`${i.invoiceNumber} #${i.invoiceId}`, 18)} ${pad(i.vendorName, 24)} ${pad(i.originalStatus, 8)} ${pad(i.derivedStatus, 8)} ${pad(money(i.totalCents), 13)} ${pad(
          money(i.appliedCents),
          13
        )} ${[settlements, notes].filter(Boolean).join(" | ")}`
      );
    });
  return out.join("\n");
};

/** Runs the report. `sequelize` defaults to the application's configured database. */
const run = async ({ argv = process.argv.slice(2), sequelize = null, print = (line) => console.log(line) } = {}) => {
  if (!argv.includes("--dry-run")) {
    print("Only --dry-run exists: this script reports and never writes. Run it with --dry-run.");
    return { exitCode: 2 };
  }
  // eslint-disable-next-line global-require
  const db = sequelize || require("../../models").sequelize;
  const report = await purchasing().ledger.buildLegacyReport(db);
  print(argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report, { differencesOnly: argv.includes("--differences-only") }));
  return { exitCode: 0, report };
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
      console.error(`Legacy settlements dry run failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatReport };
