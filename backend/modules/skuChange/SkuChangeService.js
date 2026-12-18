"use strict";

// Change a SKU everywhere, release 1: renaming (docs/sku-change/SKU-CHANGE-PLAN.md, decisions SK-1 to SK-8).
//
// After a change, nothing in Inventoz shows the old SKU: not the product, its sales, scans, invoices, history or notes.
// Only the private record (skuChanges) knows, and only the owner's page reads it. Names, prices, stock and dates stay.
//
// One change, or a few that depend on each other (A → B and B → C, or A ↔ B), is one transaction: all of it or nothing.
//   1. wait for the nightly summaries, and for another SKU change
//   2. find every row with the old SKU (places.js), without locks
//   3. lock the product, check everything again, add the private record as "running" (it opens Purchasing's history)
//      From here on it never waits for anyone: when someone else has a row, it lets go of everything and starts over
//   4. change the product's key, then the rows by their own keys, then the brand's number counter
//   5. look again: nothing may be left, or the whole change is undone
// The preview does exactly this and then takes it back, so it shows what really happens.
//
// Not changed, on purpose: the sticker of a package that is still being packed (its paper still shows the old SKU; the
// follow-up changes it once the package is packed), and web addresses of pictures.

const { QueryTypes, Transaction } = require("sequelize");
const { createReplacer } = require("./replace");
const { findRows, lockRows, writeRows, likeText } = require("./rows");
const { allPlaces, NOT_SEARCHED } = require("./places");
const { httpError, keyOf, pairOf, mismatches, numberOf, groupsOf, stepsOf, reasonOf, PARKING } = require("./rules");

const LOCK = "inventoz_sku_change";
const LOCK_WAIT_SECONDS = 15;
const SUMMARY_WAIT_MS = 45 * 1000;
const PASSES = 3;
const OPEN_PACKAGE_DAYS = 45;
const LISTING_DAYS = 90;
const LIST_MAX = 200;
const TYPED_SHOWN = 20;
const RECENT_LIMIT = 200;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Packages still being packed: the columns that name one, and the items table that knows whether it is closed.
const PACKAGES = [
  { items: "tiktokShipmentItems", columns: ["tiktokShowId", "importId", "shipmentId"] },
  { items: "whatnotShipmentItems", columns: ["whatnotShowId", "importId", "shipmentId"] },
];
// Where Inventoz keeps the listings of a product, and what each store is called.
const LISTING_STORES = { ebayBuy4LessToday: "eBay Buy4LessToday", ebayOneLifeLuxuries4: "eBay OneLifeLuxuries4", walmartOneLifeLuxuries: "Walmart OneLifeLuxuries" };

const errnoOf = (e) => e?.parent?.errno ?? e?.original?.errno ?? e?.errno;
// A deadlock, a wait that took too long, and a row someone else has (asked for with NOWAIT).
const RETRYABLE = new Set([1213, 1205, 3572]);
const ATTEMPTS = 8;
const TOO_LONG = new Set([1406, 1265]);

/** Thrown at the end of a preview so that everything it did is undone; carries what it found. */
class PreviewDone extends Error {
  constructor(result) {
    super("preview");
    this.result = result;
  }
}

const nameOf = (p) => [p.brand, p.itemName, p.shade, p.sizeOz ? `${p.sizeOz} oz` : null].filter((x) => x && String(x).trim()).join(" ");
const stockOf = (p) => Number.parseInt(p.quantity, 10) || 0;

const createSkuChangeService = ({ sequelize, linked, summaries, searchDb = sequelize, places = allPlaces(), now = () => new Date(), onChanged = () => {}, log = console }) => {
  const select = (sql, replacements = {}, transaction = null) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });
  const exec = (sql, replacements = {}, transaction = null) => sequelize.query(sql, { replacements, transaction });

  /** One transaction; a row that someone else has starts it over, after a moment. */
  const withTransaction = async (fn, retries = ATTEMPTS - 1) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);
      } catch (error) {
        if (attempt >= retries || !RETRYABLE.has(errnoOf(error))) throw error;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 100) * (attempt + 1)));
      }
    }
  };

  /**
   * One SKU change at a time. The lock is kept on a connection of its own until the change is saved, also while it
   * starts over: whoever waited for it then sees the finished change.
   */
  const alone = async (fn) => {
    const holder = await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED });
    let got = false;
    try {
      const [row] = await select("SELECT GET_LOCK(:name, :seconds) AS ok", { name: LOCK, seconds: LOCK_WAIT_SECONDS }, holder);
      got = Number(row.ok) === 1;
      if (!got) throw httpError(409, "Another SKU change is running. Try again in a moment.", "busy");
      return await fn();
    } finally {
      // Never fails a change that is saved already: if this connection broke, the database let go of the lock itself.
      if (got) await exec("DO RELEASE_LOCK(:name)", { name: LOCK }, holder).catch((error) => log.error("SKU change: the lock was lost:", error.message));
      await holder.rollback().catch(() => {});
    }
  };

  const productOf = async (sku, transaction = null) => {
    const [row] = await select("SELECT * FROM Products WHERE sku = :sku", { sku }, transaction);
    return row || null;
  };

  // ------------------------------------------------------------------------------------------------ checks

  /** Why this SKU can't become that one, as an error; looks only at the two products. */
  const refusalOf = async ({ from, to, back }, { movingAway = new Set(), transaction = null } = {}) => {
    const product = await productOf(from, transaction);
    if (!product) return httpError(404, `No product has the SKU ${from}.`, "old_sku_unknown");
    if (product.sku === to) return httpError(400, "The old and the new SKU are the same.", "same_sku");
    if (keyOf(product.sku) !== keyOf(to) && !movingAway.has(keyOf(to))) {
      const taken = await productOf(to, transaction);
      if (taken) return httpError(409, `${to} is already a product: ${nameOf(taken)}. Joining two products is a merge, which comes in the next release.`, "is_merge");
    }
    if (back) return null; // it had this SKU before, next to the same products
    const [other] = await select("SELECT sku, upc, alternativeSku FROM Products WHERE sku <> :from AND (upc = :to OR alternativeSku = :to) LIMIT 1", { from, to }, transaction);
    if (other) return httpError(409, `${to} is the ${keyOf(other.upc) === keyOf(to) ? "UPC" : "alternative SKU"} of ${other.sku}.`, "used_elsewhere");
    return null;
  };

  const refuseLinked = async (pairs, transaction = null) => {
    const known = await linked.knownOf(pairs.flatMap((p) => [p.from, p.to]), transaction);
    for (const p of pairs) {
      if (known.has(keyOf(p.from))) return { pair: p, error: httpError(409, `${p.from} is linked in Listing Management. Changing linked products comes in a later release.`, "linked") };
      if (known.has(keyOf(p.to))) return { pair: p, error: httpError(409, `Listing Management already knows ${p.to}.`, "linked") };
    }
    return null;
  };

  /** Puts the SKU as the product writes it into each pair, so that only exact text is ever looked for. */
  const exactPairs = async (pairs) => {
    const rows = await select("SELECT sku FROM Products WHERE sku IN (:skus)", { skus: pairs.map((p) => p.from) });
    const exact = new Map(rows.map((r) => [keyOf(r.sku), r.sku]));
    return pairs.map((p) => ({ from: exact.get(keyOf(p.from)) || p.from, to: p.to, back: p.back }));
  };

  /** One change as typed, checked on its own. Going back to the SKU the product had before is always possible. */
  const typedPair = async (change) => {
    const [from, to] = [change?.from, change?.to].map((v) => String(v ?? "").trim());
    const [before] = from && to ? await select("SELECT oldSku FROM skuChanges WHERE status = 'done' AND newSku = :from AND oldSku = :to ORDER BY id DESC LIMIT 1", { from, to }) : [];
    return pairOf(change, before ? before.oldSku : null);
  };

  /**
   * A typed or pasted list, line by line: what each line is about and whether it can be done, and which lines belong
   * together. Quick: it doesn't search the records (the preview does).
   */
  const check = async ({ changes } = {}) => {
    if (!Array.isArray(changes) || !changes.length) throw httpError(400, "Type at least one SKU to change.", "nothing_to_check");
    if (changes.length > LIST_MAX) throw httpError(400, `At most ${LIST_MAX} lines at a time.`, "list_too_long");
    const lines = changes.map((c, index) => ({ index, from: String(c?.from ?? "").trim(), to: String(c?.to ?? "").trim(), product: null, error: null }));
    const fail = (line, e) => {
      if (!e.status) throw e;
      if (!line.error) Object.assign(line, { error: { code: e.code, message: e.message } });
    };
    for (const line of lines) {
      try {
        Object.assign(line, await typedPair(line)); // eslint-disable-line no-await-in-loop
      } catch (e) {
        fail(line, e);
      }
    }
    const usable = () => lines.filter((l) => !l.error);
    const seen = { from: new Map(), to: new Map() };
    for (const line of usable()) {
      for (const side of ["from", "to"]) {
        const twin = seen[side].get(keyOf(line[side]));
        if (!twin) seen[side].set(keyOf(line[side]), line);
        else {
          const e = side === "from" ? httpError(400, "This SKU is in the list twice.", "listed_twice") : httpError(400, `Two SKUs would both become ${line.to}. Joining two products is a merge, which comes in the next release.`, "is_merge");
          fail(twin, e);
          fail(line, e);
        }
      }
    }
    if (usable().length) {
      const exact = await exactPairs(usable());
      usable().forEach((line, i) => Object.assign(line, exact[i]));
      // A line that can't be done counts too: what waits for it is told so below, instead of "already a product".
      const movingAway = new Set(lines.map((l) => keyOf(l.from)));
      for (const line of usable()) {
        const product = await productOf(line.from); // eslint-disable-line no-await-in-loop
        if (product) line.product = { name: nameOf(product), stock: stockOf(product), isActive: Number(product.isActive) !== 0 };
        const refusal = await refusalOf(line, { movingAway }); // eslint-disable-line no-await-in-loop
        if (refusal) fail(line, refusal);
      }
      const known = usable().length ? await linked.knownOf(usable().flatMap((p) => [p.from, p.to])) : new Set();
      for (const line of usable()) {
        if (known.has(keyOf(line.from))) fail(line, httpError(409, "Linked in Listing Management. Changing linked products comes in a later release.", "linked"));
        else if (known.has(keyOf(line.to))) fail(line, httpError(409, `Listing Management already knows ${line.to}.`, "linked"));
      }
    }
    // A line that waits for another one can't be done when that one can't.
    for (let again = true; again; ) {
      again = false;
      const going = new Set(usable().map((l) => keyOf(l.from)));
      for (const line of usable()) {
        const blocker = lines.find((l) => l.error && l.error.code !== "old_sku_unknown" && keyOf(l.from) === keyOf(line.to) && l !== line);
        if (blocker && !going.has(keyOf(line.to))) {
          fail(line, httpError(409, `${line.to} has to change first (line ${blocker.index + 1}), and that can't be done.`, "depends"));
          again = true;
        }
      }
    }
    const groups = groupsOf(usable().map((l) => ({ from: l.from, to: l.to, index: l.index }))).map((g) => g.map((p) => p.index));
    return { lines: lines.map(({ index, from, to, product, error }) => ({ index, from, to, product, error })), groups };
  };

  // ------------------------------------------------------------------------------------------------ the change

  const replacerFor = async ({ from, to }, transaction) => {
    const [inside] = await select("SELECT COUNT(*) AS n FROM Products WHERE sku <> :from AND sku LIKE :any", { from, any: `%${likeText(from)}%` }, transaction);
    const [upc] = from.includes("-") ? [{ n: 0 }] : await select("SELECT COUNT(*) AS n FROM Products WHERE upc = :from", { from }, transaction);
    return createReplacer({ oldSku: from, newSku: to, insideOthers: Number(inside.n) > 0, scanIsUpc: Number(upc.n) > 0 });
  };

  /** The stickers with the old SKU on packages that are still being packed: "show|import|shipment|sticker". */
  const openStickers = async (oldSku, transaction) => {
    const open = new Set();
    for (const p of PACKAGES) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await select(
        `SELECT ${p.columns.join(", ")}, stickerNumber FROM ${p.items}
          WHERE stickerNumber LIKE :starts AND closedAt IS NULL AND status <> 'completed' AND createdAt >= :since`,
        { starts: `${likeText(oldSku)}%`, since: new Date(now().getTime() - OPEN_PACKAGE_DAYS * DAY_MS) },
        transaction
      );
      for (const r of rows) open.add(stickerKey(p.columns, r, r.stickerNumber));
    }
    return open;
  };
  const stickerKey = (columns, row, value) => [columns[0], ...columns.map((c) => row[c]), keyOf(value)].join("|");

  /** Takes the stickers that stay out of the found rows. Returns the rows that still change and how many stickers stayed. */
  const keepStickers = (place, found, open) => {
    const columns = Object.keys(place.fields).filter((c) => place.fields[c].sticker);
    if (!columns.length || !open.size) return { found, kept: 0 };
    let kept = 0;
    const left = [];
    for (const item of found) {
      const changes = { ...item.changes };
      for (const c of columns) {
        if (changes[c] && open.has(stickerKey(place.packages, item.row, changes[c].from))) {
          delete changes[c];
          if (PACKAGES.some((p) => p.items === place.table)) kept += 1;
        }
      }
      if (Object.keys(changes).length) left.push({ ...item, changes });
    }
    return { found: left, kept };
  };

  const findEverywhere = async (replacer, transaction) => {
    const open = await openStickers(replacer.oldSku, transaction);
    const out = [];
    let kept = 0;
    for (const place of places) {
      const rows = await findRows(sequelize, place, replacer, { transaction }); // eslint-disable-line no-await-in-loop
      const sorted = keepStickers(place, rows, open);
      kept += sorted.kept;
      if (sorted.found.length) out.push({ place, found: sorted.found });
    }
    return { out, kept };
  };

  /**
   * Records the new SKU already has although no product has it: a product deleted or merged long ago. Renaming would mix
   * them with this product's, so that is a merge too. Mentions (a scan of the new label that failed, an order that came
   * in with the new SKU) are fine. Old totals of such a SKU are worked out from nothing, so they go.
   */
  const clearNewSku = async (to, transaction) => {
    const detector = createReplacer({ oldSku: to, newSku: "\u0001" });
    const had = [];
    for (const place of places) {
      const fields = Object.keys(place.fields).filter((c) => place.fields[c].own);
      if (!fields.length) continue;
      const rows = await findRows(sequelize, place, detector, { transaction, fields }); // eslint-disable-line no-await-in-loop
      if (rows.length) had.push({ label: place.label, rows: rows.length });
    }
    if (had.length) {
      const list = countsOf(had).map((h) => `${h.rows} ${h.label.toLowerCase()}`).join(", ");
      throw httpError(409, `${to} was used before: there are still records of it (${list}), although no product has it now. Changing would mix them with this product's. That is a merge, which comes in the next release.`, "new_sku_has_records", { details: { records: had } });
    }
    const totals = await select("SELECT id FROM skuSalesSummary WHERE sku = :to", { to }, transaction);
    if (!totals.length) return;
    await lockRows(sequelize, { table: "skuSalesSummary", key: ["id"] }, totals, transaction);
    await exec("DELETE FROM skuSalesSummary WHERE id IN (:ids)", { ids: totals.map((t) => t.id) }, transaction);
  };

  const countsOf = (list) => {
    const byLabel = new Map();
    for (const { label, rows } of list) byLabel.set(label, (byLabel.get(label) || 0) + rows);
    return [...byLabel].map(([label, rows]) => ({ label, rows }));
  };

  /** Keeps the brand's number counter above the new SKU's number, so that number is never given out again. */
  const raiseCounter = async (to, transaction) => {
    const n = numberOf(to);
    if (!n) return null;
    const ids = (await select("SELECT id FROM Brands WHERE abbreviation = :abbreviation", { abbreviation: n.abbreviation }, transaction)).map((b) => b.id);
    if (!ids.length) return null;
    const brands = await select("SELECT id, brand, nextNumber FROM Brands FORCE INDEX (PRIMARY) WHERE id IN (:ids) FOR UPDATE NOWAIT", { ids }, transaction);
    const raised = [];
    for (const b of brands) {
      const next = Number.parseInt(b.nextNumber, 10) || 0;
      if (n.number >= next) {
        await exec("UPDATE Brands SET nextNumber = :next WHERE id = :id", { next: String(n.number + 1), id: b.id }, transaction); // eslint-disable-line no-await-in-loop
        raised.push({ brand: b.brand, from: next, to: n.number + 1 });
      }
    }
    return raised.length ? raised : null;
  };

  /** One step of a change, inside the transaction and after the product is locked. `first` was found before the lock. */
  const renameStep = async (step, transaction, first, cells) => {
    const product = await productOf(step.from, transaction);
    if (!product) throw httpError(404, `No product has the SKU ${step.from}.`, "old_sku_unknown");
    const onlyCapitals = keyOf(step.from) === keyOf(step.to);
    if (!onlyCapitals && step.to !== PARKING) {
      const refusal = await refusalOf({ from: step.from, to: step.to, back: step.pair.back }, { transaction });
      if (refusal) throw refusal;
      await clearNewSku(step.to, transaction);
    }
    const replacer = first?.replacer || (await replacerFor(step, transaction));
    let { out, kept } = first?.everywhere || (await findEverywhere(replacer, transaction));
    // Rows that the database changes together with the product.
    for (const { place, found } of out) if (place.cascade) await lockRows(sequelize, place, found.map((item) => item.key), transaction); // eslint-disable-line no-await-in-loop
    await exec("UPDATE Products SET sku = :to WHERE sku = :from", { from: step.from, to: step.to }, transaction);

    const rows = new Map();
    const typed = new Set();
    for (let pass = 1; out.length; pass += 1) {
      if (pass > PASSES) {
        const where = out.map(({ place, found }) => `${place.label} (${found.length})`).join(", ");
        throw httpError(409, `The old SKU could not be changed in: ${where}. Nothing was changed.`, "old_sku_left", { details: { left: out.map(({ place, found }) => ({ table: place.table, rows: found.length })) } });
      }
      for (const { place, found } of out) {
        if (!place.derived && place.table !== "Products") rows.set(place, (rows.get(place) || 0) + found.length);
        // The product's own row has its new key already.
        if (place.table === "Products") for (const item of found) if (keyOf(item.key.sku) === keyOf(step.from)) item.key = { sku: step.to };
        for (const item of found) for (const cell of noteTyped(cells, place, item)) typed.add(cell);
        if (!place.cascade) await writeRows(sequelize, place, replacer, found, transaction); // eslint-disable-line no-await-in-loop
      }
      ({ out, kept } = await findEverywhere(replacer, transaction)); // eslint-disable-line no-await-in-loop
    }
    const counts = countsOf([...rows].map(([place, n]) => ({ label: place.label, rows: n })));
    return { product, mode: replacer.mode, counts, typed: [...typed], kept };
  };

  /**
   * Remembers what people typed, before and after. One note can change in more than one step (a note that names both SKUs
   * of a swap), so it is followed from its first text to its last, also when the row's key itself changes.
   */
  const noteTyped = (cells, place, item) => {
    const id = (key, column) => JSON.stringify([place.table, place.key.map((c) => String(key[c])), column]);
    const newKey = Object.fromEntries(place.key.map((c) => [c, item.changes[c]?.to ?? item.key[c]]));
    const out = [];
    for (const [c, f] of Object.entries(place.fields)) {
      if (f.kind !== "typed") continue;
      const change = item.changes[c];
      const cell = cells.get(id(item.key, c)) || (change ? { label: place.label, from: change.from } : null);
      if (!cell) continue;
      cells.delete(id(item.key, c));
      cells.set(id(newKey, c), cell);
      if (!change) continue;
      cell.to = change.to;
      out.push(cell);
    }
    return out;
  };

  /** The words around a SKU in a long note. */
  const around = (value, sku) => {
    const at = Math.max(0, value.toLowerCase().indexOf(sku.toLowerCase()) - 40);
    const cut = value.slice(at, at + 80 + sku.length).replace(/\s+/g, " ").trim();
    return `${at > 0 ? "…" : ""}${cut}${at + 80 + sku.length < value.length ? "…" : ""}`;
  };

  const humanError = (error) => {
    if (error.status || error instanceof PreviewDone) return error;
    if (TOO_LONG.has(errnoOf(error))) return httpError(409, "The new SKU is too long for one of the places it goes to. Nothing was changed.", "too_long");
    if (RETRYABLE.has(errnoOf(error))) return httpError(409, "Someone is working on this product right now. Nothing was changed. Try again in a moment.", "busy");
    return error;
  };

  /** Makes the changes of one group and, for a preview, takes them back. */
  const run = async ({ pairs, reason, requestId, userId, preview }) => {
    const exact = await exactPairs(pairs);
    const steps = stepsOf(exact);
    const several = steps.length > 1;
    if (!preview && !(await summaries.settled(SUMMARY_WAIT_MS))) {
      throw httpError(409, "Inventoz is adding up the sales right now. Try again in a minute.", "summaries_running");
    }
    const work = async (transaction) => {
      if (!preview) {
        const before = await select("SELECT id, oldSku, newSku, counts, keptStickers FROM skuChanges WHERE requestId = :requestId ORDER BY id", { requestId }, transaction);
        if (before.length) {
          const same = before.length === exact.length && exact.every((p) => before.some((b) => keyOf(b.oldSku) === keyOf(p.from) && keyOf(b.newSku) === keyOf(p.to)));
          if (!same) throw httpError(409, "This request was already used for another change.", "request_id_reused");
          return { replayed: true, changes: before.map((b) => ({ id: b.id, from: b.oldSku, to: b.newSku, counts: parse(b.counts) || [], keptStickers: b.keptStickers })) };
        }
      }
      const refusedLink = await refuseLinked(exact, transaction);
      if (refusedLink) throw refusedLink.error;
      // Everything that can be found before anyone has to wait for the product's lock.
      const movingAway = new Set(exact.map((p) => keyOf(p.from)));
      for (const p of exact) {
        const refusal = await refusalOf(p, { movingAway, transaction }); // eslint-disable-line no-await-in-loop
        if (refusal) throw refusal;
      }
      const replacer = await replacerFor(steps[0], transaction);
      const first = { replacer, everywhere: await findEverywhere(replacer, transaction) };

      await select("SELECT sku FROM Products WHERE sku IN (:skus) ORDER BY sku FOR UPDATE NOWAIT", { skus: [...new Set(exact.flatMap((p) => [p.from, p.to]))] }, transaction);
      const ids = new Map();
      for (const p of exact) {
        const product = await productOf(p.from, transaction); // eslint-disable-line no-await-in-loop
        if (!product) throw httpError(404, `No product has the SKU ${p.from}.`, "old_sku_unknown");
        // eslint-disable-next-line no-await-in-loop
        const [id] = await sequelize.query(
          `INSERT INTO skuChanges (oldSku, newSku, kind, status, connectionId, reason, requestId, userId, product, createdAt)
           VALUES (:from, :to, 'rename', 'running', CONNECTION_ID(), :reason, :requestId, :userId, :product, :at)`,
          { replacements: { ...p, reason, requestId, userId, product: JSON.stringify(product), at: now() }, transaction, type: QueryTypes.INSERT }
        );
        ids.set(keyOf(p.from), id);
      }

      const results = new Map();
      const cells = new Map();
      for (const [i, step] of steps.entries()) {
        const done = await renameStep(step, transaction, i === 0 ? first : null, cells); // eslint-disable-line no-await-in-loop
        if (several && done.kept) {
          throw httpError(409, `${step.pair.from} is on a sticker of a package that is still being packed. Finish the package first: this SKU goes to another product.`, "open_packages");
        }
        if (!step.unparking) results.set(step.pair, done);
      }

      const brands = await select("SELECT brand, abbreviation FROM Brands", {}, transaction);
      const changes = [];
      for (const p of exact) {
        const done = results.get(steps.find((s) => !s.unparking && keyOf(s.pair.from) === keyOf(p.from)).pair);
        const raised = await raiseCounter(p.to, transaction); // eslint-disable-line no-await-in-loop
        const id = ids.get(keyOf(p.from));
        // eslint-disable-next-line no-await-in-loop
        await exec(
          "UPDATE skuChanges SET status = 'done', connectionId = NULL, counts = :counts, keptStickers = :kept WHERE id = :id",
          { id, counts: JSON.stringify(done.counts), kept: done.kept },
          transaction
        );
        changes.push({
          id,
          from: p.from,
          to: p.to,
          counts: done.counts,
          total: done.counts.reduce((sum, c) => sum + c.rows, 0),
          keptStickers: done.kept,
          product: { name: nameOf(done.product), brand: done.product.brand, stock: stockOf(done.product), isActive: Number(done.product.isActive) !== 0 },
          typed: done.typed.slice(0, TYPED_SHOWN).map((t) => ({ label: t.label, from: around(t.from, p.from), to: around(t.to, p.to) })),
          typedMore: Math.max(0, done.typed.length - TYPED_SHOWN),
          warnings: warningsOf(p, done, brands),
          counter: raised,
        });
      }
      const result = { replayed: false, changes };
      if (preview) throw new PreviewDone(result);
      return result;
    };
    try {
      return await alone(() => withTransaction(work));
    } catch (error) {
      if (error instanceof PreviewDone) return error.result;
      throw humanError(error);
    }
  };

  const warningsOf = (pair, done, brands) => {
    const out = mismatches(pair.to, done.product, brands);
    if (String(done.product.image || "").toLowerCase().includes(pair.from.toLowerCase())) out.push("The address of the product's picture contains the old SKU and stays. Upload the picture again to change it.");
    if (done.mode === "plain") out.push("The old SKU is a plain number or word, so notes that people typed are not changed.");
    return out;
  };

  const parse = (value) => (typeof value === "string" ? JSON.parse(value) : value ?? null);

  /** Where the product is sold, from its listings and its orders of the last 90 days: the listings to change by hand. */
  const listingsOf = async (sku) => {
    const since = new Date(now().getTime() - LISTING_DAYS * DAY_MS).toISOString().slice(0, 10);
    const sold = await select(
      `SELECT storeName AS name, marketplace, COUNT(DISTINCT orderId) AS orders FROM marketplaceSales
        WHERE sku = :sku AND saleDate >= :since GROUP BY storeName, marketplace ORDER BY orders DESC`,
      { sku, since }
    );
    const out = sold.map((s) => {
      const market = { ebay: "eBay", walmart: "Walmart", tiktok: "TikTok", amazon: "Amazon", temu: "Temu" }[String(s.marketplace || "").toLowerCase()];
      const name = String(s.name || "").trim();
      return { name: market && !name.toLowerCase().includes(market.toLowerCase()) ? `${market} ${name}`.trim() : name || "Unknown store", orders: Number(s.orders) };
    });
    const [listed] = await select("SELECT * FROM Listings WHERE sku = :sku", { sku });
    const plain = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    for (const [column, name] of Object.entries(LISTING_STORES)) {
      if (Number(listed?.[column]) > 0 && !out.some((o) => plain(o.name) === plain(name))) out.push({ name, orders: 0 });
    }
    return out;
  };

  const pairsOf = async (changes) => {
    if (!Array.isArray(changes) || !changes.length) throw httpError(400, "Type the old and the new SKU.", "nothing_to_change");
    if (changes.length > LIST_MAX) throw httpError(400, "Too many changes at once.", "list_too_long");
    const out = [];
    for (const c of changes) out.push(await typedPair(c)); // eslint-disable-line no-await-in-loop
    return out;
  };

  const preview = async ({ changes } = {}) => {
    const result = await run({ pairs: await pairsOf(changes), reason: "preview", requestId: "preview", userId: null, preview: true });
    for (const c of result.changes) {
      delete c.id;
      c.listings = await listingsOf(c.from); // eslint-disable-line no-await-in-loop
    }
    return { changes: result.changes };
  };

  const change = async ({ changes, reason, stepsDone } = {}, user, requestId) => {
    const pairs = await pairsOf(changes);
    const why = reasonOf(reason);
    if (stepsDone !== true) throw httpError(400, "Tick that the steps before are done.", "steps_not_done", { field: "stepsDone" });
    if (!REQUEST_ID.test(String(requestId || "")) || requestId === "preview") throw httpError(400, "A request id is required.", "request_id_required");
    const result = await run({ pairs, reason: why, requestId, userId: user?.id ?? null, preview: false });
    if (!result.replayed) {
      try {
        onChanged(result.changes.map((c) => ({ id: c.id, from: c.from, to: c.to })));
      } catch (error) {
        log.error("SKU change: what follows a change failed:", error.message);
      }
    }
    return result;
  };

  // ------------------------------------------------------------------------------------------------ afterwards

  const recent = async () => {
    const rows = await select(
      `SELECT c.id, c.oldSku, c.newSku, c.reason, c.counts, c.keptStickers, c.lateRows, c.followedUpAt, c.createdAt, c.product, u.name AS userName, u.username
         FROM skuChanges c LEFT JOIN Users u ON u.id = c.userId WHERE c.status = 'done' ORDER BY c.id DESC LIMIT ${RECENT_LIMIT}`
    );
    return {
      changes: rows.map((r) => {
        const product = parse(r.product) || {};
        const counts = parse(r.counts) || [];
        return {
          id: r.id,
          from: r.oldSku,
          to: r.newSku,
          name: nameOf(product),
          reason: r.reason,
          by: r.userName || r.username || null,
          at: new Date(r.createdAt).toISOString(),
          total: counts.reduce((sum, c) => sum + Number(c.rows || 0), 0),
          counts,
          keptStickers: Number(r.keptStickers),
          lateRows: Number(r.lateRows),
        };
      }),
    };
  };

  /** Every text and JSON field of the database that can be searched, by table. */
  const searchable = async () => {
    const rows = await searchDb.query(
      `SELECT c.TABLE_NAME AS tableName, c.COLUMN_NAME AS columnName, c.DATA_TYPE AS type
         FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE c.TABLE_SCHEMA = DATABASE() AND t.TABLE_TYPE = 'BASE TABLE'
          AND (c.DATA_TYPE IN ('text', 'mediumtext', 'longtext', 'json') OR (c.DATA_TYPE IN ('varchar', 'char') AND c.CHARACTER_MAXIMUM_LENGTH >= 6))
        ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
      { type: QueryTypes.SELECT }
    );
    const tables = new Map();
    for (const r of rows) {
      if (NOT_SEARCHED.has(r.tableName.toLowerCase())) continue;
      if (!tables.has(r.tableName)) tables.set(r.tableName, []);
      tables.get(r.tableName).push({ name: r.columnName, json: r.type === "json" });
    }
    return tables;
  };

  /**
   * Searches every table of the database, not only the list, for the old SKU of a change. Returns where it still is.
   * Stickers of packages still being packed are counted apart.
   */
  const left = async (id) => {
    const [row] = await select("SELECT id, oldSku, newSku FROM skuChanges WHERE id = :id AND status = 'done'", { id: Number(id) || 0 });
    if (!row) throw httpError(404, "No such change.", "not_found");
    const answer = { id: row.id, from: row.oldSku, to: row.newSku, usedAgain: false, left: [], stickers: 0 };
    if (keyOf(row.oldSku) !== keyOf(row.newSku) && (await productOf(row.oldSku))) return { ...answer, usedAgain: true };
    const replacer = await replacerFor({ from: row.oldSku, to: row.newSku }, null);
    const known = new Map(places.map((p) => [p.table.toLowerCase(), p]));
    const open = await openStickers(row.oldSku, null);
    for (const [table, columns] of await searchable()) {
      const place = known.get(table.toLowerCase());
      const text = (c) => `CAST(\`${c.name}\` AS CHAR CHARACTER SET utf8mb4)`;
      // eslint-disable-next-line no-await-in-loop
      const rows = await searchDb.query(
        `SELECT ${columns.map((c) => (c.json ? `${text(c)} AS \`${c.name}\`` : `\`${c.name}\``)).join(", ")}${(place?.packages || []).filter((c) => !columns.some((x) => x.name === c)).map((c) => `, \`${c}\``).join("")}
           FROM \`${table}\` WHERE ${columns.map((c) => (c.json ? `${text(c)} COLLATE utf8mb4_general_ci LIKE :any` : `\`${c.name}\` LIKE :any`)).join(" OR ")} LIMIT 5000`,
        { replacements: { any: `%${likeText(row.oldSku)}%` }, type: QueryTypes.SELECT }
      );
      const counts = new Map();
      for (const r of rows) {
        for (const c of columns) {
          const kind = place?.fields[c.name]?.kind || (c.json ? "json" : "text");
          if (replacer.apply(kind, r[c.name]) === r[c.name]) continue;
          if (place?.fields[c.name]?.sticker && open.has(stickerKey(place.packages, r, r[c.name]))) {
            if (PACKAGES.some((p) => p.items.toLowerCase() === table.toLowerCase())) answer.stickers += 1;
          } else counts.set(c.name, (counts.get(c.name) || 0) + 1);
        }
      }
      for (const [column, n] of counts) answer.left.push({ table: place?.table || table, label: place?.label || null, column, rows: n });
    }
    return answer;
  };

  return { check, preview, change, recent, left, _parts: { withTransaction, alone, replacerFor, openStickers, keepStickers, productOf, places, select, exec } };
};

module.exports = { createSkuChangeService, PACKAGES };
