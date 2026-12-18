"use strict";

// Change a SKU everywhere: reading and writing the rows of one place (places.js).
//
// Rows are found with plain reads (no locks) and changed by their key: an UPDATE that filtered on the SKU itself would
// read whole tables that have no index for it, and lock rows people are scanning at that moment.
//
// A change never waits for a row: it locks with NOWAIT and starts over when someone else has one (SkuChangeService,
// withTransaction). Closing a package locks its scans first and then the product, a change the other way round. If both
// waited, the database would break off one of them, and that would be the packer's.

const { QueryTypes } = require("sequelize");

const WRITE_BATCH = 400;
const likeText = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
const q = (name) => `\`${name}\``;
// JSON read as text, letters compared without regard to capitals (JSON text itself is case-sensitive).
const asText = (col) => `CAST(${q(col)} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci`;

/**
 * The rows of `place` whose fields hold `oldSku` according to `replacer`, each with its new values:
 *   [{ key: {col: value}, row: {col: value}, changes: {col: { from, to }} }]
 * `since` (a Date): only rows made after it, for the places that say when a row was made.
 */
const findRows = async (sequelize, place, replacer, { transaction = null, since = null, fields = null } = {}) => {
  const columns = Object.entries(place.fields).filter(([c]) => !fields || fields.includes(c));
  const searched = columns.filter(([, f]) => !f.with);
  if (!searched.length) return [];
  const any = `%${likeText(replacer.oldSku)}%`;
  const starts = `${likeText(replacer.oldSku)}%`;
  // A field that holds a SKU starts with it, so its index can be used. Glued scans and sentences need the full search.
  const condition = searched
    .map(([c, f]) => (f.kind === "json" ? `${asText(c)} LIKE :any` : f.kind === "sku" ? `${q(c)} LIKE :starts` : `${q(c)} LIKE :any`))
    .join(" OR ");
  const wanted = [...new Set([...place.key, ...place.packages, ...columns.map(([c]) => c)])];
  const rows = await sequelize.query(
    `SELECT ${wanted.map((c) => (place.fields[c]?.kind === "json" ? `CAST(${q(c)} AS CHAR CHARACTER SET utf8mb4) AS ${q(c)}` : q(c))).join(", ")}
       FROM ${q(place.table)} WHERE (${condition})${since && place.recent ? ` AND ${q(place.recent)} >= :since` : ""}`,
    { replacements: { any, starts, ...(since && place.recent ? { since } : {}) }, type: QueryTypes.SELECT, transaction }
  );
  const found = [];
  for (const row of rows) {
    const changes = {};
    for (const [c, f] of columns) {
      const from = row[c];
      const to = replacer.apply(f.kind, from);
      if (to !== from) changes[c] = { from, to };
    }
    if (Object.keys(changes).length) found.push({ key: Object.fromEntries(place.key.map((c) => [c, row[c]])), row, changes });
  }
  return found;
};

/** The old SKU exactly as this value writes it, when putting the new one in its place is all that changes; else null. */
const plainSwap = (from, to, oldSku, newSku) => {
  const at = from.toLowerCase().indexOf(oldSku.toLowerCase());
  const written = from.slice(at, at + oldSku.length);
  return from.split(written).join(newSku) === to ? written : null;
};

/** Locks these rows by their keys, or fails at once (error 3572) when someone else has one of them. */
const lockRows = async (sequelize, place, keys, transaction) => {
  const run = (where, replacements) =>
    sequelize.query(`SELECT 1 FROM ${q(place.table)}${place.key.length === 1 ? " FORCE INDEX (PRIMARY)" : ""} WHERE ${where} FOR UPDATE NOWAIT`, { replacements, type: QueryTypes.SELECT, transaction });
  if (place.key.length === 1) {
    const [c] = place.key;
    for (let i = 0; i < keys.length; i += WRITE_BATCH) await run(`${q(c)} IN (:keys)`, { keys: keys.slice(i, i + WRITE_BATCH).map((k) => k[c]) }); // eslint-disable-line no-await-in-loop
    return;
  }
  // eslint-disable-next-line no-await-in-loop
  for (const key of keys) await run(place.key.map((c, i) => `${q(c)} = :key${i}`).join(" AND "), Object.fromEntries(place.key.map((c, i) => [`key${i}`, key[c]])));
};

/**
 * Writes the changes of findRows. Rows whose change is the same are written together, with REPLACE on the value the row
 * has at that moment; a row that needs more is written alone, and only while its value is still the one that was read.
 * Dates stay as they are. Returns how many rows changed.
 */
const writeRows = async (sequelize, place, replacer, found, transaction) => {
  await lockRows(sequelize, place, found.map((item) => item.key), transaction);
  const stillThere = place.still.map((c) => `, ${q(c)} = ${q(c)}`).join("");
  const single = place.key.length === 1 ? place.key[0] : null;
  const batches = new Map();
  const alone = [];
  for (const item of found) {
    const parts = Object.entries(item.changes).map(([c, { from, to }]) => [c, plainSwap(from, to, replacer.oldSku, replacer.newSku)]);
    if (single && parts.every(([, written]) => written !== null)) {
      const id = JSON.stringify(parts);
      if (!batches.has(id)) batches.set(id, { parts, keys: [] });
      batches.get(id).keys.push(item.key[single]);
    } else alone.push(item);
  }
  let changed = 0;
  const run = async (sql, replacements) => {
    const [result] = await sequelize.query(sql, { replacements, transaction });
    changed += Number(result?.affectedRows || 0);
  };
  for (const { parts, keys } of batches.values()) {
    const sets = parts.map(([c], i) =>
      place.fields[c].kind === "json"
        ? `${q(c)} = CAST(REPLACE(CAST(${q(c)} AS CHAR CHARACTER SET utf8mb4), :was${i}, :newSku) AS JSON)`
        : `${q(c)} = REPLACE(${q(c)}, :was${i}, :newSku)`
    );
    const was = Object.fromEntries(parts.map(([, written], i) => [`was${i}`, written]));
    for (let i = 0; i < keys.length; i += WRITE_BATCH) {
      // eslint-disable-next-line no-await-in-loop
      await run(`UPDATE ${q(place.table)} SET ${sets.join(", ")}${stillThere} WHERE ${q(single)} IN (:keys)`, { ...was, newSku: replacer.newSku, keys: keys.slice(i, i + WRITE_BATCH) });
    }
  }
  for (const item of alone) {
    const replacements = {};
    const value = (prefix, i, v) => {
      replacements[`${prefix}${i}`] = v;
      return `:${prefix}${i}`;
    };
    const columns = Object.entries(item.changes);
    const isJson = (c) => place.fields[c]?.kind === "json";
    const sets = columns.map(([c, { to }], i) => `${q(c)} = ${isJson(c) ? `CAST(${value("to", i, to)} AS JSON)` : value("to", i, to)}`);
    const same = columns.map(([c, { from }], i) => `BINARY ${isJson(c) ? `CAST(${q(c)} AS CHAR CHARACTER SET utf8mb4)` : q(c)} = BINARY ${value("from", i, from)}`);
    const key = place.key.map((c, i) => `${q(c)} = ${value("key", i, item.key[c])}`);
    // eslint-disable-next-line no-await-in-loop
    await run(`UPDATE ${q(place.table)} SET ${sets.join(", ")}${stillThere} WHERE ${[...key, ...same].join(" AND ")}`, replacements);
  }
  return changed;
};

module.exports = { findRows, lockRows, writeRows, likeText, asText };
