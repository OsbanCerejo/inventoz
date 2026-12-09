#!/usr/bin/env node
"use strict";

// R0.1: checks that every file the database refers to is in a manifest made by document-manifest.js.
// Read-only: it issues SELECT statements only, and writes nothing except the report file.
//   node scripts/verify/document-references.js --manifest uploads-manifest.csv --out references-report.csv
// Uses the database settings in the environment (DATABASE_URL, or DB_HOST/DB_NAME/...).
// Run against a restored copy or, with the owner's authorization, read-only against production.

const fs = require("fs");
const { parseCsv } = require("./document-manifest");

// Every column that stores an uploaded file's path, as of commit 92fc2b5. price_list_files (the first price list
// version, never used by the current screen) was removed on Dec 9, 2026.
const SOURCES = [
  { table: "invoiceTrackerInvoices", column: "paymentProofImagePath", label: "Invoice Tracker payment proof (single, older)" },
  { table: "invoiceTrackerInvoices", column: "invoiceAttachmentPath", label: "Invoice Tracker invoice attachment" },
  { table: "invoiceTrackerPaymentProofs", column: "filePath", label: "Invoice Tracker payment proof" },
  { table: "SalesOrders", column: "invoiceAttachmentPath", label: "Sales Tracker invoice" },
  { table: "PriceListUploads", column: "filePath", label: "Price list upload" },
];

const csvCell = (value) => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// Stored paths are absolute in the container (/workspace/uploads/...). The manifest is relative to the
// uploads folder, so compare the part after the last "/uploads/".
const relativeToUploads = (stored) => {
  const text = String(stored || "").replace(/\\/g, "/");
  const i = text.lastIndexOf("/uploads/");
  return i > -1 ? text.slice(i + "/uploads/".length) : text.replace(/^\/+/, "");
};

const checkReferences = async (sequelize, manifestRows) => {
  const present = new Map(manifestRows.map((r) => [r.path, r]));
  const results = [];
  for (const source of SOURCES) {
    const col = `\`${source.column}\``;
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await sequelize.query(
      `SELECT id, ${col} AS storedPath FROM \`${source.table}\` WHERE ${col} IS NOT NULL AND ${col} <> ''`
    );
    rows.forEach((row) => {
      const rel = relativeToUploads(row.storedPath);
      const file = present.get(rel);
      results.push({
        source: `${source.table}.${source.column}`,
        label: source.label,
        id: row.id,
        path: rel,
        status: file ? "found" : "missing",
        sha256: file ? file.sha256 : "",
      });
    });
  }
  const referenced = new Set(results.map((r) => r.path));
  const unreferenced = manifestRows.filter((r) => !referenced.has(r.path)).map((r) => r.path);
  const summary = SOURCES.map((s) => {
    const mine = results.filter((r) => r.source === `${s.table}.${s.column}`);
    return { source: `${s.table}.${s.column}`, references: mine.length, missing: mine.filter((r) => r.status === "missing").length };
  });
  return { results, summary, unreferenced };
};

if (require.main === module) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : null;
  };
  const manifest = arg("--manifest");
  const out = arg("--out");
  if (!manifest || !out) {
    console.error("Usage: --manifest <uploads-manifest.csv> --out <references-report.csv>");
    process.exit(1);
  }
  require("dotenv").config();
  // eslint-disable-next-line global-require
  const db = require("../../models");
  db.sequelize.options.logging = false;
  checkReferences(db.sequelize, parseCsv(fs.readFileSync(manifest, "utf8")))
    .then(({ results, summary, unreferenced }) => {
      const lines = [
        "source,id,path,status,sha256",
        ...results.map((r) => [r.source, r.id, r.path, r.status, r.sha256].map(csvCell).join(",")),
      ];
      fs.writeFileSync(out, `${lines.join("\n")}\n`);
      summary.forEach((s) => console.log(`${s.source}: ${s.references} references, ${s.missing} missing`));
      console.log(`Files in the folder that nothing refers to: ${unreferenced.length}`);
      console.log(`Report → ${out}`);
      return db.sequelize.close();
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

module.exports = { SOURCES, relativeToUploads, checkReferences };
