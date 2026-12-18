"use strict";

// Change a SKU everywhere: what a new SKU may look like, whether it fits the product (decision SK-8: only a warning),
// and the order of several changes that touch each other. No database.

const { modeOf, newContainsOld } = require("./replace");

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

const NEW_SKU = /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/;
const NEW_SKU_MIN = 6;
const NEW_SKU_MAX = 50;
const REASON_MIN = 5;
const REASON_MAX = 500;
// Every further change of a group searches all records while the products before it are locked (about 2 seconds each).
const GROUP_MAX = 8;
// A short number or a few letters: Inventoz has sales orders, invoices, people and auction stickers with the same
// "name", so their records could be taken for the product's.
const TOO_SHORT = /^(?:[A-Z]{0,4}\d{1,9}|.{1,5})$/i;
// Takes a SKU's place for a moment when two products swap SKUs. Never seen outside the change's own transaction.
const PARKING = "ZZTMP-ZZ-ZZ-00000";

// The letters of BBB-CC-TT-NNNNN (frontend src/data/skuData.json).
const CATEGORY = { FR: "Fragrance", CO: "Cosmetic", SC: "Skin Care", HC: "Hair Care", BB: "Bath & Body", HO: "Home", ET: "Electronics", OT: "Other" };
const CONDITION = { SE: "Sealed", UB: "Unboxed", US: "Unsealed" };

const keyOf = (sku) => String(sku ?? "").trim().toUpperCase();

/** The new SKU as it will be written (capitals), or an error that says what is wrong with it. */
const newSkuOf = (value) => {
  const sku = keyOf(value);
  if (!sku) throw httpError(400, "Type the new SKU.", "new_sku_missing");
  if (/\s/.test(sku)) throw httpError(400, `"${sku}" has a space in it.`, "new_sku_form");
  if (!NEW_SKU.test(sku)) throw httpError(400, `"${sku}" can't be a SKU: use letters, numbers and dashes, like DIO-FR-SE-00012.`, "new_sku_form");
  if (sku.length < NEW_SKU_MIN || sku.length > NEW_SKU_MAX) throw httpError(400, `A SKU has ${NEW_SKU_MIN} to ${NEW_SKU_MAX} characters.`, "new_sku_form");
  if (/^A(?:UC)?\d+-/.test(sku) || /^(?:AUTO-)?NON-AUCTION/.test(sku)) {
    throw httpError(400, `"${sku}" looks like an auction sticker, so the TikTok scan station would not read it as a product.`, "new_sku_sticker");
  }
  if (/-\d{1,2}-\d{1,2}-\d{4}(?:-|$)/.test(sku)) throw httpError(400, `"${sku}" looks like a stock-in number, not a SKU.`, "new_sku_form");
  return sku;
};

/**
 * One change as typed, checked on its own. The old SKU is looked up as typed; its exact spelling comes from the product.
 * `before`: the SKU this product had before, when that is what it goes back to. It may look any way, as it did then.
 */
const pairOf = (change, before = null) => {
  const from = String(change?.from ?? "").trim();
  if (!from) throw httpError(400, "Type the SKU to change.", "old_sku_missing");
  if (from.length > 100) throw httpError(400, "That SKU is too long.", "old_sku_missing");
  const back = before !== null && (String(change.to).trim() === before || !NEW_SKU.test(keyOf(change.to)));
  const to = back ? before : newSkuOf(change?.to);
  if (modeOf(from) === "plain" && TOO_SHORT.test(from)) throw httpError(409, `"${from}" is too short to tell apart from the numbers of orders, invoices and stickers, so it can't be changed here.`, "old_sku_short");
  if (from === to) throw httpError(400, "The old and the new SKU are the same.", "same_sku");
  if (newContainsOld(from, to)) throw httpError(400, `"${to}" contains the old SKU, so the two could not be told apart. Choose another number.`, "new_contains_old");
  return { from, to, back };
};

/** What the new SKU's letters say that the product doesn't: short sentences for the preview. */
const mismatches = (sku, product, brands) => {
  const m = /^([A-Z0-9]+)-([A-Z]{2})-([A-Z]{2})-\d+$/.exec(sku);
  if (!m) return ["The new SKU doesn't have the usual form (DIO-FR-SE-00012)."];
  const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
  const out = [];
  const owners = brands.filter((b) => same(b.abbreviation, m[1]));
  if (!owners.some((b) => same(b.brand, product.brand))) {
    out.push(owners.length ? `${m[1]} is the code of ${owners.map((b) => b.brand).join(" and ")}, but the product's brand is ${product.brand || "empty"}.` : `No brand has the code ${m[1]}.`);
  }
  if (!CATEGORY[m[2]]) out.push(`${m[2]} is not a category code.`);
  else if (!same(CATEGORY[m[2]], product.category)) out.push(`The SKU says ${CATEGORY[m[2]]}, but the product says ${product.category || "nothing"}.`);
  if (!CONDITION[m[3]]) out.push(`${m[3]} is not a condition code.`);
  else if (!same(CONDITION[m[3]], product.condition)) out.push(`The SKU says ${CONDITION[m[3]]}, but the product says ${product.condition || "nothing"}.`);
  return out;
};

/** { abbreviation, number } of a SKU in the usual form, for the brand's number counter; else null. */
const numberOf = (sku) => {
  const m = /^([A-Z0-9]+)-[A-Z]{2}-[A-Z]{2}-(\d{1,5})$/.exec(sku);
  return m ? { abbreviation: m[1], number: Number(m[2]) } : null;
};

/**
 * Puts changes that touch each other together: A → B and B → C (B moves away first), or A ↔ B. Each group is done in one
 * go. Within a group the changes are in the order they are made. Throws when one SKU appears twice on the same side.
 */
const groupsOf = (pairs) => {
  const byFrom = new Map();
  const toSeen = new Set();
  for (const pair of pairs) {
    const from = keyOf(pair.from);
    const to = keyOf(pair.to);
    if (byFrom.has(from)) throw httpError(400, `${pair.from} is in the list twice.`, "listed_twice", { sku: pair.from });
    if (toSeen.has(to)) throw httpError(400, `Two SKUs would both become ${pair.to}. Joining two products is a merge, which comes in the next release.`, "is_merge", { sku: pair.to });
    byFrom.set(from, pair);
    toSeen.add(to);
  }
  const groups = [];
  const done = new Set();
  // The start of each chain is a SKU nobody turns into; what is left after that are circles.
  const walk = (start) => {
    const chain = [];
    for (let key = start; byFrom.has(key) && !done.has(key); key = keyOf(byFrom.get(key).to)) {
      done.add(key);
      chain.push(byFrom.get(key));
    }
    if (chain.length) groups.push(chain.reverse());
  };
  for (const key of byFrom.keys()) if (!toSeen.has(key) || keyOf(byFrom.get(key).to) === key) walk(key);
  for (const key of byFrom.keys()) walk(key);
  return groups;
};

/** The steps of one group: each change in order; a circle starts by parking one SKU under a temporary name. */
const stepsOf = (pairs) => {
  const groups = groupsOf(pairs);
  if (groups.length !== 1) throw httpError(400, "These changes have nothing to do with each other: send them one by one.", "not_one_group");
  const group = groups[0];
  if (group.length > GROUP_MAX) throw httpError(400, `At most ${GROUP_MAX} changes can depend on each other.`, "group_too_long");
  const last = group[0];
  const first = group[group.length - 1];
  const circle = group.length > 1 && keyOf(last.to) === keyOf(first.from);
  if (!circle) return group.map((pair) => ({ from: pair.from, to: pair.to, pair }));
  return [
    { from: first.from, to: PARKING, pair: first },
    ...group.slice(0, -1).map((pair) => ({ from: pair.from, to: pair.to, pair })),
    { from: PARKING, to: first.to, pair: first, unparking: true },
  ];
};

const reasonOf = (value) => {
  const reason = String(value ?? "").trim();
  if (reason.length < REASON_MIN) throw httpError(400, "Say in a few words why the SKU changes.", "reason_missing", { field: "reason" });
  if (reason.length > REASON_MAX) throw httpError(400, `The reason is too long (${REASON_MAX} characters at most).`, "reason_long", { field: "reason" });
  return reason;
};

module.exports = { httpError, keyOf, newSkuOf, pairOf, mismatches, numberOf, groupsOf, stepsOf, reasonOf, PARKING, REASON_MIN, REASON_MAX };
