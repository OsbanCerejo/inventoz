"use strict";

// Change a SKU everywhere (docs/sku-change/SKU-CHANGE-PLAN.md): finding one exact SKU inside a value and putting the new
// one in its place. Capital letters don't matter when looking; the new SKU is written as given.
//
// How strict the match is depends on the old SKU (checked on production's data, Dec 18 2026):
//   loose   the usual form, DIO-FR-US-00012, when no other product's SKU contains it. It is also found inside stock-in
//           numbers (DIO-FR-US-00012-9-3-2026-a), lots (_lot_of_3) and scans where the scanner read two codes in one go
//           (DIO-FR-US-00012DIO-FR-US-00012). Only a letter right before it makes it another SKU (XDIO-…).
//   strict  any other SKU with a dash, or one that another product's SKU contains: the text right before and after must
//           not belong to a longer code. DIO-FR-US-0012 is never changed inside DIO-FR-US-00123.
//   plain   a SKU without a dash (a plain number or word: 8 in production). It could be anything inside a sentence, so
//           only fields that hold a SKU are changed, and the sentences Inventoz writes itself.
// Web addresses are never changed: the picture behind one would stop loading.

const STANDARD = /^[A-Z0-9*&]{2,6}-[A-Z*]{2}-[A-Z]{2}-\d{5}$/i;
const URL_PART = /(?:https?:\/\/|\/uploads\/)[^\s"'<>]*/gi;
// What may follow a SKU and still count as it: a stock-in or sales number (-M-D-YYYY…), a lot (_lot_of_3), _QTY_2.
const SUFFIX = "-\\d{1,2}-\\d{1,2}-\\d{4}(?!\\d)|_(?:lot_of|qty)_";

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

const modeOf = (sku, { insideOthers = false } = {}) => {
  if (!sku.includes("-") || sku.length < 6) return "plain";
  return STANDARD.test(sku) && !insideOthers ? "loose" : "strict";
};

/**
 * Every string in a JSON text, values and property names, through `change(text, { name, isName })`; `name` is the
 * property the value belongs to (for a list, the list's). Everything else in the text, numbers included, stays exactly
 * as written: JSON.parse would round large numbers. Returns the same text when nothing changed.
 */
const mapJsonStrings = (raw, change) => {
  const stack = [];
  let out = "";
  let from = 0;
  let i = 0;
  let changed = false;
  while (i < raw.length) {
    const c = raw[i];
    const top = stack[stack.length - 1];
    if (c === '"') {
      let end = i + 1;
      while (end < raw.length && raw[end] !== '"') end += raw[end] === "\\" ? 2 : 1;
      if (end >= raw.length) throw new SyntaxError("Unfinished text in JSON");
      const literal = raw.slice(i, end + 1);
      const value = JSON.parse(literal);
      const isName = Boolean(top && top.object && top.wantsName);
      const next = change(value, { isName, name: top ? top.name : null });
      if (next !== value) {
        out += raw.slice(from, i) + JSON.stringify(next);
        from = end + 1;
        changed = true;
      }
      if (isName) {
        top.name = value;
        top.wantsName = false;
      }
      i = end + 1;
    } else {
      if (c === "{") stack.push({ object: true, wantsName: true, name: null });
      else if (c === "[") stack.push({ object: false, wantsName: false, name: top ? top.name : null });
      else if (c === "}" || c === "]") stack.pop();
      else if (c === "," && top && top.object) top.wantsName = true;
      i += 1;
    }
  }
  return changed ? out + raw.slice(from) : raw;
};

/** Applies `fn` to the parts of a text that are not web addresses. */
const outsideUrls = (text, fn) => {
  if (!/https?:\/\/|\/uploads\//i.test(text)) return fn(text);
  let out = "";
  let from = 0;
  for (const m of text.matchAll(URL_PART)) {
    out += fn(text.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + fn(text.slice(from));
};

/**
 * The replacer for one change. `apply(kind, value)` returns the new value, or the same one when nothing is to change:
 *   sku      a field that holds a SKU, alone or with one of the suffixes above
 *   scan     a scanned code
 *   text     a sentence Inventoz wrote
 *   typed    text a person typed
 *   json     JSON text; textJson: the same in a plain text column (anything that isn't JSON counts as text)
 * `scanIsUpc`: the old SKU is also some product's UPC, so a scan of it may have been the UPC; those stay.
 */
const createReplacer = ({ oldSku, newSku, insideOthers = false, scanIsUpc = false }) => {
  const mode = modeOf(oldSku, { insideOthers });
  const old = escapeRegExp(oldSku);
  const put = () => newSku;
  const inWords = {
    loose: new RegExp(`(?<![A-Za-z*])${old}`, "gi"),
    strict: new RegExp(`(?<![A-Za-z0-9*_-])${old}(?=$|[^A-Za-z0-9*_-]|${SUFFIX})`, "gi"),
    plain: null,
  }[mode];
  const whole = new RegExp(`^(\\s*)${old}(?=\\s*$|${SUFFIX})`, "i");
  const sentence = new RegExp(`(?<=\\bproduct |#)${old}(?=$|[ .,:;])`, "gi");

  const sku = (v) => (inWords ? v.replace(inWords, put) : v.replace(whole, (m, space) => space + newSku));
  const text = (v) => outsideUrls(v, (part) => part.replace(inWords || sentence, put));
  const typed = (v) => (inWords ? outsideUrls(v, (part) => part.replace(inWords, put)) : v);
  const inJson = (value, { isName, name }) => {
    if (inWords) return text(value);
    if (isName) return value.toLowerCase() === oldSku.toLowerCase() ? newSku : value;
    if (/sku|^entityId$/i.test(String(name || ""))) return sku(value);
    return /message/i.test(String(name || "")) ? text(value) : value;
  };
  const json = (v) => mapJsonStrings(v, inJson);
  const kinds = {
    sku,
    scan: (v) => (mode === "plain" && scanIsUpc ? v : sku(v)),
    text,
    typed,
    json,
    textJson: (v) => {
      try {
        return /^\s*[[{"]/.test(v) ? json(v) : text(v);
      } catch (error) {
        return text(v);
      }
    },
  };

  return {
    mode,
    oldSku,
    newSku,
    apply: (kind, value) => {
      if (typeof value !== "string" || value === "") return value;
      if (!value.toLowerCase().includes(oldSku.toLowerCase())) return value;
      const fn = kinds[kind];
      if (!fn) throw new Error(`Unknown kind of SKU field: ${kind}`);
      return fn(value);
    },
  };
};

/** True when the new SKU would itself still count as the old one, so the change could never come out clean. */
const newContainsOld = (oldSku, newSku) => {
  if (oldSku.toLowerCase() === newSku.toLowerCase()) return false;
  return ["loose", "strict"].includes(modeOf(oldSku)) && newSku.toLowerCase().includes(oldSku.toLowerCase());
};

module.exports = { createReplacer, mapJsonStrings, modeOf, newContainsOld, STANDARD };
