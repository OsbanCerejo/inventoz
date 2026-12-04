"use strict";

// node --test ops/restore/proof/count-dump-rows.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { countTuples, main } = require("./count-dump-rows");

const values = (line) => countTuples(line, line.indexOf(" VALUES ") + 8);

test("brackets, commas and escaped quotes inside strings don't count as rows", () => {
  const line = String.raw`INSERT INTO ` + "`t`" + String.raw` VALUES (1,'a,b','x(y)'),(2,'it\'s (fine), really',NULL),(3,'back\\slash)',0x28),(4,'(',')');`;
  assert.equal(values(line), 4);
});

test("a whole dump: rows per table, including tables with no rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dumpcount-"));
  const file = path.join(dir, "d.sql");
  fs.writeFileSync(
    file,
    [
      "-- MySQL dump 10.13  Distrib 8.0.46, for Win64 (x86_64)",
      "-- Host: example.invalid    Database: inventory",
      "-- Server version\t8.4.8",
      "CREATE TABLE `a` (`id` int);",
      "INSERT INTO `a` VALUES (1),(2);",
      "INSERT INTO `a` VALUES (3);",
      "CREATE TABLE `empty` (`id` int);",
      "CREATE TABLE `b` (`s` text);",
      String.raw`INSERT INTO ` + "`b`" + String.raw` VALUES ('x),(y'),('\\');`,
      "-- Dump completed on 2026-11-30 16:19:56",
      "",
    ].join("\n")
  );
  const r = await main(file, path.join(dir, "out.json"));
  assert.deepEqual(r.counts, { a: 3, empty: 0, b: 2 });
  assert.equal(r.header.serverVersion, "8.4.8");
  assert.equal(r.header.database, "inventory");
  assert.equal(r.header.dumpCompleted, "2026-11-30 16:19:56");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a gzipped dump (the nightly backup after decryption) gives the same counts as the plain file", async () => {
  const zlib = require("zlib");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dumpcount-gz-"));
  const sql = [
    "-- MySQL dump 10.13  Distrib 8.4.8, for Linux (x86_64)",
    "-- Host: example.invalid    Database: inventory",
    "-- Server version\t8.4.8",
    "CREATE TABLE `a` (`id` int);",
    "INSERT INTO `a` VALUES (1),(2),(3);",
    "CREATE TABLE `b` (`s` text);",
    String.raw`INSERT INTO ` + "`b`" + String.raw` VALUES ('x),(y');`,
    "-- Dump completed on 2026-12-04  7:15:02",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(dir, "d.sql"), sql);
  fs.writeFileSync(path.join(dir, "d.sql.gz"), zlib.gzipSync(sql));
  const plain = await main(path.join(dir, "d.sql"), path.join(dir, "plain.json"));
  const gz = await main(path.join(dir, "d.sql.gz"), path.join(dir, "gz.json"));
  assert.deepEqual(gz.counts, plain.counts);
  assert.deepEqual(gz.counts, { a: 3, b: 1 });
  assert.equal(gz.header.dumpCompleted, "2026-12-04  7:15:02");
  assert.notEqual(gz.sha256, plain.sha256); // the hash is of the stored file
  fs.rmSync(dir, { recursive: true, force: true });
});
