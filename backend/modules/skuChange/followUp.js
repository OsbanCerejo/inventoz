"use strict";

// Change a SKU everywhere: rows of the old SKU that arrive after the change. Someone was scanning at that very second,
// an old label was scanned ("No product found"), a TikTok file came in with the old SKU, or a package that was being
// packed is closed now and its sticker may change. Each such row gets the new SKU, one minute and fifteen minutes after
// a change and every night at 1:45 (cron/skuChangeFollowUp.js), before the sales are added up at 2:00.
//
// It only tidies the records: it doesn't make old labels work and never touches stock (decision SK-2). It leaves a SKU
// alone as soon as a product has it again. Only new rows are read, so it stays quick however many SKUs were changed;
// while a change still has stickers on open packages, its package tables are read further back, because an item and its
// scans must get the new sticker together.

const { QueryTypes } = require("sequelize");
const { findRows, writeRows, asText } = require("./rows");
const { keyOf } = require("./rules");

const DAY_MS = 24 * 60 * 60 * 1000;
const MARGIN_MS = DAY_MS;
const PACKAGE_MS = 60 * DAY_MS; // longer than a package counts as open (SkuChangeService, 45 days)
const CHUNK = 200;
const q = (name) => `\`${name}\``;
// Any SKU in the usual form inside a text.
const TOKEN = /[A-Z0-9*&]{2,6}-[A-Z*]{2}-[A-Z]{2}-\d{4,5}/gi;
const isDuplicate = (e) => (e?.parent?.errno ?? e?.original?.errno ?? e?.errno) === 1062;

const createFollowUp = ({ service, sequelize, now = () => new Date(), log = console }) => {
  const { withTransaction, alone, replacerFor, openStickers, keepStickers, productOf, places, select, exec } = service._parts;

  /** The changes whose old SKU may be tidied: the latest one per old SKU, with the SKU the product has now. */
  const standing = async (ids) => {
    const rows = await select("SELECT id, oldSku, newSku, createdAt, followedUpAt, keptStickers FROM skuChanges WHERE status = 'done' ORDER BY id");
    const latest = new Map(rows.map((r) => [keyOf(r.oldSku), r]));
    const products = new Set((await select("SELECT sku FROM Products")).map((p) => keyOf(p.sku)));
    const out = [];
    for (const change of latest.values()) {
      if (ids && !ids.includes(change.id)) continue;
      if (products.has(keyOf(change.oldSku))) continue;
      // A → B and later B → C: late rows of A go to C.
      let to = change.newSku;
      const seen = new Set();
      while (!products.has(keyOf(to)) && latest.has(keyOf(to)) && !seen.has(keyOf(to))) {
        seen.add(keyOf(to));
        to = latest.get(keyOf(to)).newSku;
      }
      if (products.has(keyOf(to))) out.push({ ...change, to });
    }
    return out;
  };

  const packagesSince = () => new Date(now().getTime() - PACKAGE_MS);

  /** Which of the old SKUs appear in the late rows of a place. The rows themselves are read again when they change. */
  const seenIn = async (place, byOld, since) => {
    const fields = Object.entries(place.fields).filter(([, f]) => f.kind !== "typed");
    if (!fields.length || place.cascade) return new Set();
    const hit = new Set();
    const note = (value) => {
      if (typeof value !== "string" || !value) return;
      const upper = value.toUpperCase();
      for (const m of upper.match(TOKEN) || []) {
        // The scanner sometimes glues digits of another code in front.
        for (const sku of [m, m.replace(/^\d+/, "")]) if (byOld.has(sku)) hit.add(sku);
      }
      for (const odd of byOld.odd) if (upper.includes(odd)) hit.add(odd);
    };
    if (place.recent) {
      const rows = await select(
        `SELECT ${fields.map(([c, f]) => (f.kind === "json" ? `${asText(c)} AS ${q(c)}` : q(c))).join(", ")} FROM ${q(place.table)} WHERE ${q(place.recent)} >= :since`,
        { since }
      );
      for (const row of rows) for (const [c] of fields) note(row[c]);
      return hit;
    }
    const direct = fields.filter(([, f]) => f.kind === "sku");
    const olds = [...byOld.keys()];
    for (const [c] of direct) {
      for (let i = 0; i < olds.length; i += CHUNK) {
        // eslint-disable-next-line no-await-in-loop
        const rows = await select(`SELECT DISTINCT ${q(c)} AS v FROM ${q(place.table)} WHERE ${q(c)} IN (:olds)`, { olds: olds.slice(i, i + CHUNK) });
        for (const r of rows) note(r.v);
      }
    }
    return hit;
  };

  /** Moves the late rows of one old SKU, found with the same exact rules as the change itself. */
  const tidy = async (change, tables, since) =>
    alone(() =>
      withTransaction(async (transaction) => {
        // Both are looked at again: another change may have been saved while this waited for its turn.
        if ((await productOf(change.oldSku, transaction)) || !(await productOf(change.to, transaction))) return 0;
        // Opens Purchasing's history for this connection; nobody else sees the row as running.
        await exec("UPDATE skuChanges SET status = 'running', connectionId = CONNECTION_ID() WHERE id = :id", { id: change.id }, transaction);
        const replacer = await replacerFor({ from: change.oldSku, to: change.to }, transaction);
        const open = await openStickers(change.oldSku, transaction);
        let moved = 0;
        let kept = 0;
        for (const place of places.filter((p) => tables.has(p.table))) {
          if (place.table === "skuSalesSummary") {
            // Old totals: their sales were moved, so the new SKU gets them when the sales are added up at 2:00.
            await exec("DELETE FROM skuSalesSummary WHERE sku = :sku", { sku: change.oldSku }, transaction); // eslint-disable-line no-await-in-loop
            continue;
          }
          const fields = Object.entries(place.fields).filter(([, f]) => f.kind !== "typed").map(([c]) => c);
          const from = change.keptStickers && place.packages.length ? packagesSince() : since;
          const rows = await findRows(sequelize, place, replacer, { transaction, since: from, fields }); // eslint-disable-line no-await-in-loop
          const { found, kept: stay } = keepStickers(place, rows, open);
          kept += stay;
          for (const item of found) {
            try {
              moved += await writeRows(sequelize, place, replacer, [item], transaction); // eslint-disable-line no-await-in-loop
            } catch (error) {
              // The new SKU has the same row already (the same stock-in number, for example): a person has to look.
              if (!isDuplicate(error)) throw error;
              log.error(`SKU change follow-up: a late row in ${place.table} can't take the new SKU, because that row exists already.`);
            }
          }
        }
        await exec(
          "UPDATE skuChanges SET status = 'done', connectionId = NULL, followedUpAt = :at, lateRows = lateRows + :moved, keptStickers = :kept WHERE id = :id",
          { id: change.id, at: now(), moved, kept },
          transaction
        );
        return moved;
      })
    );

  /** `ids`: only these changes (soon after they were made); otherwise all. Never throws. */
  const run = async ({ ids = null } = {}) => {
    const result = { changes: 0, moved: 0, failed: 0 };
    try {
      const changes = await standing(ids);
      result.changes = changes.length;
      if (!changes.length) return result;
      const byOld = new Map(changes.map((c) => [keyOf(c.oldSku), c]));
      byOld.odd = [...byOld.keys()].filter((k) => !new RegExp(`^(?:${TOKEN.source})$`, "i").test(k));
      const since = new Date(Math.min(...changes.map((c) => new Date(c.followedUpAt || c.createdAt).getTime())) - MARGIN_MS);
      const tablesOf = new Map();
      // Its packages may have been packed since: all their tables, whatever the date of their rows.
      for (const c of changes) if (c.keptStickers) tablesOf.set(keyOf(c.oldSku), new Set(places.filter((p) => p.packages.length).map((p) => p.table)));
      for (const place of places) {
        const hit = await seenIn(place, byOld, since); // eslint-disable-line no-await-in-loop
        for (const old of hit) {
          if (!tablesOf.has(old)) tablesOf.set(old, new Set());
          tablesOf.get(old).add(place.table);
        }
      }
      for (const [old, tables] of tablesOf) {
        try {
          result.moved += await tidy(byOld.get(old), tables, since); // eslint-disable-line no-await-in-loop
        } catch (error) {
          result.failed += 1;
          log.error("SKU change follow-up failed for one SKU:", error.message);
        }
      }
      const quiet = changes.filter((c) => !tablesOf.has(keyOf(c.oldSku))).map((c) => c.id);
      if (quiet.length) await exec("UPDATE skuChanges SET followedUpAt = :at WHERE id IN (:ids) AND status = 'done'", { at: now(), ids: quiet });
      if (result.moved) log.log(`SKU change follow-up: ${result.moved} late rows moved to their new SKU.`);
    } catch (error) {
      result.failed += 1;
      log.error("SKU change follow-up error:", error.message);
    }
    return result;
  };

  return { run };
};

module.exports = { createFollowUp };
