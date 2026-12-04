#!/usr/bin/env node
"use strict";

// R0.1: lists every file under an uploads folder with its size and sha256. Read-only.
// Run it where the files are (the server's /workspace/uploads, or a downloaded copy):
//   node scripts/verify/document-manifest.js --root /workspace/uploads --out uploads-manifest.csv
// The CSV contains file names and checksums only, never file contents. File names can still be
// confidential (vendor and invoice names), so keep the CSV with the backups, not in chat or git.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const sha256 = (file) =>
  new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });

const walk = (dir, out = []) => {
  fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  });
  return out;
};

const csvCell = (value) => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const buildManifest = async (root) => {
  const files = walk(root).sort();
  const rows = [];
  for (const file of files) {
    const stat = fs.statSync(file);
    // eslint-disable-next-line no-await-in-loop
    rows.push({
      path: path.relative(root, file).split(path.sep).join("/"),
      size: stat.size,
      sha256: await sha256(file),
      modifiedAt: stat.mtime.toISOString(),
    });
  }
  return rows;
};

const toCsv = (rows) =>
  ["path,size,sha256,modifiedAt", ...rows.map((r) => [r.path, r.size, r.sha256, r.modifiedAt].map(csvCell).join(","))].join("\n") + "\n";

const parseCsv = (text) => {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const out = [];
  lines.slice(1).forEach((line) => {
    const cells = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ",") {
        cells.push(cur);
        cur = "";
      } else cur += ch;
    }
    cells.push(cur);
    out.push({ path: cells[0], size: Number(cells[1]), sha256: cells[2], modifiedAt: cells[3] });
  });
  return out;
};

if (require.main === module) {
  const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : null;
  };
  const root = arg("--root");
  const out = arg("--out");
  if (!root || !out) {
    console.error("Usage: --root <uploads folder> --out <manifest.csv>");
    process.exit(1);
  }
  buildManifest(root)
    .then((rows) => {
      fs.writeFileSync(out, toCsv(rows));
      const bytes = rows.reduce((s, r) => s + r.size, 0);
      console.log(`${rows.length} files, ${(bytes / 1048576).toFixed(1)} MB → ${out}`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

module.exports = { buildManifest, toCsv, parseCsv };
