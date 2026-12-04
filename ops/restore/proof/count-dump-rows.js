#!/usr/bin/env node
"use strict";

// Counts the rows a mysqldump file would insert, per table, straight from the file. Read-only.
// This is the "source at the recovery point" the restored database is compared with.
//   node proof/count-dump-rows.js <dump.sql> <out.json>
// It parses extended INSERT statements (one per line), skipping quoted strings, so commas or brackets
// inside data never count as rows. Prints table names and counts only.

const fs = require("fs");
const readline = require("readline");
const zlib = require("zlib");
const crypto = require("crypto");

const countTuples = (line, start) => {
  let depth = 0;
  let inString = false;
  let rows = 0;
  for (let i = start; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (inString) {
      if (ch === 92) i += 1; // backslash escape
      else if (ch === 39) inString = false; // closing quote ('' never appears: mysqldump escapes with \')
    } else if (ch === 39) inString = true;
    else if (ch === 40) {
      if (depth === 0) rows += 1;
      depth += 1;
    } else if (ch === 41) depth -= 1;
  }
  return rows;
};

const main = async (file, out) => {
  const started = Date.now();
  const counts = {};
  const header = {};
  const hash = crypto.createHash("sha256");
  // The sha256 is of the file as stored; a .sql.gz (the nightly backup, decrypted) is read through gunzip.
  const raw = fs.createReadStream(file);
  raw.on("data", (chunk) => hash.update(chunk));
  const stream = /.gz$/i.test(file) ? raw.pipe(zlib.createGunzip()) : raw;
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let lineNo = 0;
  for await (const line of rl) {
    lineNo += 1;
    if (lineNo < 40) {
      const host = line.match(/^-- Host: (\S+)\s+Database: (\S+)/);
      if (host) {
        header.database = host[2];
        header.sourceHost = host[1]; // stays in the ignored out/ folder; used only by the outbound test
      }
      const ver = line.match(/^-- Server version\s+(\S+)/);
      if (ver) header.serverVersion = ver[1];
      const tool = line.match(/^-- MySQL dump \S+\s+Distrib (\S+)/);
      if (tool) header.dumpTool = tool[1];
    }
    if (line.startsWith("CREATE TABLE `")) {
      const name = line.slice(14, line.indexOf("`", 14));
      if (!(name in counts)) counts[name] = 0;
    } else if (line.startsWith("INSERT INTO `")) {
      const end = line.indexOf("`", 13);
      const name = line.slice(13, end);
      const values = line.indexOf(" VALUES ", end);
      counts[name] = (counts[name] || 0) + countTuples(line, values + 8);
    } else if (/^-- Dump completed on /.test(line)) {
      header.dumpCompleted = line.replace("-- Dump completed on ", "").trim();
    }
  }
  const result = {
    file: file.split(/[\\/]/).pop(),
    bytes: fs.statSync(file).size,
    sha256: hash.digest("hex"),
    header,
    tables: Object.keys(counts).length,
    totalRows: Object.values(counts).reduce((s, n) => s + n, 0),
    counts,
    seconds: Math.round((Date.now() - started) / 100) / 10,
  };
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  return result;
};

if (require.main === module) {
  const [file, out] = process.argv.slice(2);
  if (!file || !out) {
    console.error("Usage: node proof/count-dump-rows.js <dump.sql> <out.json>");
    process.exit(1);
  }
  main(file, out)
    .then((r) =>
      console.log(
        `${r.file}: ${r.tables} tables, ${r.totalRows} rows, MySQL ${r.header.serverVersion}, completed ${r.header.dumpCompleted || "?"} (${r.seconds}s)`
      )
    )
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

module.exports = { countTuples, main };
