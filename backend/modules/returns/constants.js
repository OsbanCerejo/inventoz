"use strict";

// Returns: the fixed lists (docs/returns/RETURNS-PLAN.md, decisions RT-1 to RT-10). Codes are stored; labels are shown.

const CHANNELS = Object.freeze([
  { code: "tiktok", label: "TikTok" },
  { code: "whatnot", label: "Whatnot" },
  { code: "ebay_buy4lesstoday", label: "eBay Buy4LessToday" },
  { code: "ebay_onelifeluxuries4", label: "eBay OneLifeLuxuries4" },
  { code: "walmart", label: "Walmart" },
  { code: "wholesale", label: "Wholesale / direct" },
  { code: "unknown", label: "Unknown" },
]);

// RT-2: the six conditions. `goesTo` is what happens when staff choose it (RT-1: only sealed goes straight back).
const CONDITIONS = Object.freeze([
  { code: "sealed", label: "Sealed / new", goesTo: "restocked", needsSku: true },
  { code: "opened", label: "Opened, unused", goesTo: "held", needsSku: true },
  { code: "used", label: "Used", goesTo: "held", needsSku: true },
  { code: "damaged", label: "Damaged", goesTo: "held", needsSku: true },
  { code: "wrong_item", label: "Wrong item", goesTo: "held", needsSku: false },
  { code: "missing", label: "Missing / empty box", goesTo: "missing", needsSku: false },
]);

// Where an item is now. RT-3: a lead decides a held item (back into stock under the same or another SKU, throw away,
// send to market). "missing" never reaches the hold shelf: nothing came back.
const OUTCOMES = Object.freeze([
  { code: "held", label: "On the hold shelf" },
  { code: "restocked", label: "Back in stock" },
  { code: "thrown_away", label: "Thrown away" },
  { code: "sent_to_market", label: "Sent to market" },
  { code: "missing", label: "Missing" },
]);

// What a lead may choose on the hold shelf.
const DECISIONS = Object.freeze(["restocked", "thrown_away", "sent_to_market"]);

// RT-7: a return without a tracking number needs one of these.
const NO_TRACKING_REASONS = Object.freeze([
  { code: "dropped_off", label: "Dropped off in person" },
  { code: "label_missing", label: "Label missing or damaged" },
  { code: "other", label: "Other (note)" },
]);

const STATUSES = Object.freeze([
  { code: "waiting", label: "Waiting to open" },
  { code: "open", label: "Being checked" },
  { code: "done", label: "Done" },
]);

const codes = (list) => new Set(list.map((x) => x.code));
const labelOf = (list, code) => (list.find((x) => x.code === code) || {}).label || code;

module.exports = {
  CHANNELS,
  CONDITIONS,
  OUTCOMES,
  DECISIONS,
  NO_TRACKING_REASONS,
  STATUSES,
  CHANNEL_CODES: codes(CHANNELS),
  CONDITION_CODES: codes(CONDITIONS),
  NO_TRACKING_CODES: codes(NO_TRACKING_REASONS),
  STATUS_CODES: codes(STATUSES),
  OUTCOME_CODES: codes(OUTCOMES),
  conditionOf: (code) => CONDITIONS.find((c) => c.code === code) || null,
  labelOf,
};
