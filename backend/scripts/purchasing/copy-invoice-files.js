#!/usr/bin/env node
"use strict";

// Copying the Invoice Tracker's old files into private storage (Release 4, decision R4-5). Run in the backend folder,
// before opening invoice entry (scripts/purchasing/open-invoice-entry.js waits until every old file has its copy):
//
//   node scripts/purchasing/copy-invoice-files.js --dry-run [--json] [--uploads-dir <folder>]
//       Only reads. How many old invoice files and payment proofs there are, how many already have their copy, which
//       would be copied, which can't be found on disk, which private storage would refuse, and copies whose original
//       was removed or replaced in the Invoice Tracker since.
//
//   node scripts/purchasing/copy-invoice-files.js --apply [--uploads-dir <folder>]
//       Copies every old file that has no copy yet (same name, upload time and uploader, filed under its invoice), and
//       retires (soft-deletes, with a reason) copies whose original is gone. The originals are not touched. Safe to run
//       again: a file already copied is skipped.
//
//   node scripts/purchasing/copy-invoice-files.js --verify [--uploads-dir <folder>]
//       Only reads. Every old file has exactly one live copy, and each copy's bytes match its recorded SHA-256 and the
//       original's.
//
//   node scripts/purchasing/copy-invoice-files.js --accept-not-copied --approval <reference> --reason "<why>"
//       For files the dry run lists as missing on disk or refused: the owner accepts that they can't be copied (one
//       audit event each). They then no longer hold up the opening. Nothing else changes.
//
// --uploads-dir: where to look for an original whose stored path doesn't exist on this server (for example after the
// app moved folders). Default: the backend's uploads folder.
//
// Exit codes: 0 done (or nothing to do), 1 something is missing, refused or failed, 2 wrong arguments.

const path = require("path");

// Loaded on first use, so the configuration (.env when run from the command line) is in place first.
// eslint-disable-next-line global-require
const purchasing = () => require("../../modules/purchasing");

const DEFAULT_UPLOADS = path.join(__dirname, "..", "..", "uploads");

const formatPlan = (p) => {
  const out = [];
  out.push("Copying the Invoice Tracker's old files into private storage: dry run. Nothing was written.");
  out.push(`Old files: ${p.total} (${p.invoiceFiles} invoice file(s), ${p.proofs} payment proof(s))`);
  out.push(`Already copied: ${p.copied}`);
  if (p.notCopied) out.push(`Accepted by the owner as not copyable: ${p.notCopied}`);
  out.push(`Would be copied now: ${p.toCopy.length}`);
  out.push(`Not found on disk: ${p.missing.length}`);
  p.missing.slice(0, 20).forEach((m) => out.push(`  MISSING: ${m.legacyRef} (invoice ${m.invoiceId})`));
  out.push(`Refused by private storage: ${p.refused.length}`);
  p.refused.slice(0, 20).forEach((r) => out.push(`  REFUSED: ${r.legacyRef} (invoice ${r.invoiceId}): ${r.reason}`));
  if (p.stale.length) out.push(`Copies whose original was removed or replaced since (retired by --apply): ${p.stale.length}`);
  if (p.missing.length || p.refused.length) {
    out.push("Files not found or refused can't be copied. Find them, or accept them with --accept-not-copied (see the top of this file).");
  }
  return out.join("\n");
};

const argValue = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};

/** Runs the command. `sequelize` defaults to the application's configured database; `root` to the configured private folder. */
const run = async ({ argv = process.argv.slice(2), sequelize = null, root = null, print = (line) => console.log(line) } = {}) => {
  const modes = ["--dry-run", "--apply", "--verify", "--accept-not-copied"].filter((m) => argv.includes(m));
  if (modes.length !== 1) {
    print("Use exactly one of --dry-run, --apply, --verify or --accept-not-copied (see the top of this file).");
    return { exitCode: 2 };
  }
  if (argv.includes("--uploads-dir") && !argValue(argv, "--uploads-dir")) {
    print("--uploads-dir needs a folder.");
    return { exitCode: 2 };
  }
  // eslint-disable-next-line global-require
  const db = sequelize || require("../../models").sequelize;
  const uploadsDir = path.resolve(argValue(argv, "--uploads-dir") || DEFAULT_UPLOADS);
  const copy = purchasing().invoices.createInvoiceFileCopy({ sequelize: db, uploadsDir, root });

  if (modes[0] === "--dry-run") {
    const p = await copy.plan();
    print(argv.includes("--json") ? JSON.stringify(p, null, 2) : formatPlan(p));
    return { exitCode: p.missing.length || p.refused.length ? 1 : 0, plan: p };
  }

  if (modes[0] === "--verify") {
    const { checked, problems } = await copy.verify();
    if (problems.length) problems.forEach((x) => print(`PROBLEM: ${x}`));
    else print(`ok: all ${checked} old file(s) checked; each has its copy and the bytes match`);
    return { exitCode: problems.length ? 1 : 0, checked, problems };
  }

  if (modes[0] === "--accept-not-copied") {
    const approvalRef = argValue(argv, "--approval");
    const reason = argValue(argv, "--reason");
    if (!approvalRef || !reason) {
      print('--accept-not-copied needs --approval <reference> and --reason "<why>".');
      return { exitCode: 2 };
    }
    try {
      const { accepted } = await copy.acceptNotCopied({ approvalRef, reason });
      if (!accepted.length) print("No file is missing or refused. Nothing was changed.");
      else {
        print(`Accepted as not copyable: ${accepted.length} file(s). They no longer hold up the opening.`);
        accepted.forEach((a) => print(`  ${a.legacyRef} (invoice ${a.invoiceId}, ${a.why})`));
      }
      return { exitCode: 0, accepted };
    } catch (error) {
      print(`Refused: ${error.message}`);
      return { exitCode: 1, error };
    }
  }

  const r = await copy.apply();
  print(`Copied: ${r.done.length}; already copied before: ${r.copied}; retired copies: ${r.retired.length}`);
  r.failed.forEach((f) => print(`  FAILED: ${f.legacyRef}: ${f.reason}`));
  r.missing.forEach((m) => print(`  MISSING: ${m.legacyRef} (invoice ${m.invoiceId})`));
  r.refused.forEach((x) => print(`  REFUSED: ${x.legacyRef} (invoice ${x.invoiceId}): ${x.reason}`));
  const left = r.failed.length + r.missing.length + r.refused.length;
  print(left ? `${left} file(s) still have no copy. The opening waits for them.` : "Every old file now has its copy. Next: --verify.");
  return { exitCode: left ? 1 : 0, result: r };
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
      console.error(`Copying invoice files failed: ${error.message}`);
      process.exit(1);
    });
}

module.exports = { run, formatPlan };
