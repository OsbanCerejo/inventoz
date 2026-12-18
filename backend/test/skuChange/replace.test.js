"use strict";

// Change a SKU everywhere: finding one exact SKU in a value. No database. The forms come from production's data
// (Dec 18 2026); every SKU here is invented.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createReplacer, mapJsonStrings, modeOf, newContainsOld } = require("../../modules/skuChange/replace");

const OLD = "DIO-FR-US-00012";
const NEW = "DIO-FR-SE-00077";
const r = createReplacer({ oldSku: OLD, newSku: NEW });

test("every form a SKU appears in is found", () => {
  const forms = {
    sku: [
      [OLD, NEW],
      ["dio-fr-us-00012", NEW],
      [`${OLD}-9-3-2026-a`, `${NEW}-9-3-2026-a`],
      [`${OLD}-12-31-2025-`, `${NEW}-12-31-2025-`],
      [`${OLD}-9-3-2026`, `${NEW}-9-3-2026`],
      [`${OLD}_lot_of_9`, `${NEW}_lot_of_9`],
      [`${OLD}_LOT_OF_10`, `${NEW}_LOT_OF_10`],
    ],
    scan: [
      [OLD, NEW],
      [`${OLD}${OLD}`, `${NEW}${NEW}`],
      [`${OLD}'`, `${NEW}'`],
      [`1${OLD}`, `1${NEW}`],
      [`${OLD}3`, `${NEW}3`],
      [`3614272225695${OLD}`, `3614272225695${NEW}`],
    ],
    text: [
      [`Linked product ${OLD} to item #17.`, `Linked product ${NEW} to item #17.`],
      [`Item number #${OLD} verified.`, `Item number #${NEW} verified.`],
      [`Item number #${OLD}.`, `Item number #${NEW}.`],
      [`${OLD}: 3, ${OLD}_lot_of_three: 1`, `${NEW}: 3, ${NEW}_lot_of_three: 1`],
    ],
    typed: [[`short 2\n${OLD}\nsee (${OLD})`, `short 2\n${NEW}\nsee (${NEW})`]],
  };
  for (const [kind, cases] of Object.entries(forms)) for (const [from, to] of cases) assert.equal(r.apply(kind, from), to, `${kind}: ${from}`);
});

test("other SKUs, other text and web addresses stay", () => {
  for (const v of ["XDIO-FR-US-00012", "DIO-FR-US-00013", "DIO-FR-US-0001", "DIO FR US 00012", "", "Dior Sauvage"]) assert.equal(r.apply("text", v), v, v);
  assert.equal(r.apply("sku", null), null);
  assert.equal(r.apply("sku", 12), 12);
  const url = `https://img.example.test/p/${OLD}.jpg`;
  assert.equal(r.apply("text", url), url, "a picture's address would stop working");
  assert.equal(r.apply("text", `${url} is ${OLD}`), `${url} is ${NEW}`);
  assert.equal(r.apply("json", `{"image":"${url}","sku":"${OLD}"}`), `{"image":"${url}","sku":"${NEW}"}`);
});

test("a SKU that another product's SKU contains, or a shorter one, is only changed when it stands alone", () => {
  assert.equal(modeOf("DIO-FR-US-0012"), "strict", "four digits: five-digit SKUs could start with it");
  const four = createReplacer({ oldSku: "DIO-FR-US-0012", newSku: NEW });
  assert.equal(four.apply("text", "DIO-FR-US-00123 and DIO-FR-US-0012."), `DIO-FR-US-00123 and ${NEW}.`);
  assert.equal(four.apply("sku", "DIO-FR-US-0012-1-2-2026-a"), `${NEW}-1-2-2026-a`);
  assert.equal(four.apply("sku", "DIO-FR-US-0012_lot_of_2"), `${NEW}_lot_of_2`);
  assert.equal(four.apply("text", "DIO-FR-US-0012-B"), "DIO-FR-US-0012-B");
  const inside = createReplacer({ oldSku: OLD, newSku: NEW, insideOthers: true });
  assert.equal(inside.mode, "strict");
  assert.equal(inside.apply("scan", `${OLD}3`), `${OLD}3`);
  assert.equal(inside.apply("scan", OLD), NEW);
});

test("a plain number or word as a SKU: only SKU fields and Inventoz's own sentences", () => {
  const p = createReplacer({ oldSku: "3614272", newSku: NEW });
  assert.equal(p.mode, "plain");
  assert.equal(p.apply("sku", "3614272"), NEW);
  assert.equal(p.apply("sku", "3614272-9-3-2026-a"), `${NEW}-9-3-2026-a`);
  assert.equal(p.apply("sku", "36142720"), "36142720");
  assert.equal(p.apply("text", "Linked product 3614272 to item #3."), `Linked product ${NEW} to item #3.`);
  assert.equal(p.apply("typed", "call 3614272 about it"), "call 3614272 about it");
  assert.equal(
    p.apply("json", '{"sku":"3614272","upc":"3614272","stock":{"3614272":4},"skus":["3614272","x"],"n":3614272}'),
    `{"sku":"${NEW}","upc":"3614272","stock":{"${NEW}":4},"skus":["${NEW}","x"],"n":3614272}`
  );
  const upc = createReplacer({ oldSku: "3614272", newSku: NEW, scanIsUpc: true });
  assert.equal(upc.apply("scan", "3614272"), "3614272", "the scan may have been a product's UPC");
  assert.equal(upc.apply("sku", "3614272"), NEW);
});

test("JSON: names and values change; numbers, spacing and everything else stay to the letter", () => {
  const raw = `{"n": 12345678901234567890, "f": 1.10, "sku": "${OLD}", "stock": {"${OLD}": 3, "other": -1e3}, "list": ["${OLD}", "a\\"b", null, true], "note": "line\\n${OLD}\\tx", "e": "\\u00e9 \\\\"}`;
  assert.equal(r.apply("json", raw), raw.split(OLD).join(NEW));
  assert.equal(mapJsonStrings(raw, (v) => v), raw);
  assert.equal(r.apply("json", '"plain string"'), '"plain string"');
  assert.equal(r.apply("textJson", `{"sku":"${OLD}"}`), `{"sku":"${NEW}"}`);
  assert.equal(r.apply("textJson", `Error: ${OLD} not found`), `Error: ${NEW} not found`);
  assert.equal(r.apply("textJson", `{"sku":"${OLD}`), `{"sku":"${NEW}`, "cut-off JSON counts as text");
  assert.throws(() => r.apply("other", OLD), /Unknown kind/);
});

test("only the capitals change, and a new SKU that contains the old one is recognised", () => {
  const c = createReplacer({ oldSku: "dio-fr-us-00012", newSku: OLD });
  assert.equal(c.apply("sku", "dio-fr-us-00012"), OLD);
  assert.equal(c.apply("sku", OLD), OLD);
  assert.equal(newContainsOld("dio-fr-us-00012", OLD), false);
  assert.equal(newContainsOld(OLD, `${OLD}-B`), true);
  assert.equal(newContainsOld(OLD, NEW), false);
  assert.equal(newContainsOld("12345", "AAA-FR-SE-12345"), false, "a plain number is only matched as a whole");
});
