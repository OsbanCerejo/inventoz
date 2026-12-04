// node --test "test/purchasing/*.test.ts"   (Node 24 runs TypeScript files directly)
// Pure parts of the Purchasing UI kit: money helpers and the measured contrast of every token pair
// (addendum §13 listed contrast as unmeasured; this measures it).

import { test } from "node:test";
import assert from "node:assert/strict";
import { toCents, formatCents, sumCents, splitCents } from "../../src/purchasing/ui/money.ts";
import { contrastRatio } from "../../src/purchasing/ui/contrast.ts";
import { tokens } from "../../src/purchasing/ui/tokens.ts";

test("toCents parses typed amounts exactly, and refuses anything ambiguous", () => {
  assert.equal(toCents("1,234.5"), 123450);
  assert.equal(toCents("$12"), 1200);
  assert.equal(toCents("0.1"), 10);
  assert.equal(toCents("-3.25"), -325);
  assert.equal(toCents(" 7.05 "), 705);
  assert.equal(toCents("1.005"), null);
  assert.equal(toCents("abc"), null);
  assert.equal(toCents(""), null);
  assert.equal(toCents("1e3"), null);
});

test("formatCents shows dollars with a true minus sign", () => {
  assert.equal(formatCents(9286565), "$92,865.65");
  assert.equal(formatCents(-500), "−$5.00");
  assert.equal(formatCents(5, { showPlus: true }), "+$0.05");
  assert.equal(formatCents(0), "$0.00");
  assert.throws(() => formatCents(1.5));
});

test("sumCents refuses fractions of a cent", () => {
  assert.equal(sumCents([10, 20, 30]), 60);
  assert.throws(() => sumCents([10, 0.1]));
});

test("splitCents always adds back to the total (largest remainder)", () => {
  assert.deepEqual(splitCents(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(splitCents(-100, [1, 1, 1]), [-34, -33, -33]);
  assert.deepEqual(splitCents(1000, [3, 0, 7]), [300, 0, 700]);
  for (let total = 0; total < 500; total += 7) {
    const parts = splitCents(total, [0.2, 1.7, 3.1]);
    assert.equal(parts.reduce((s, p) => s + p, 0), total);
  }
  assert.throws(() => splitCents(100, [0, 0]));
});

test("every status chip and text colour meets WCAG AA (4.5:1) on its background", () => {
  const pairs: Array<[string, string, string]> = [
    ["ink on bg", tokens.color.ink, tokens.color.bg],
    ["ink on surface", tokens.color.ink, tokens.color.surface],
    ["muted on surface", tokens.color.muted, tokens.color.surface],
    ["muted on surface2", tokens.color.muted, tokens.color.surface2],
    ["muted on bg", tokens.color.muted, tokens.color.bg],
    ["accent on surface", tokens.color.accent, tokens.color.surface],
    ["accent on accentSoft", tokens.color.accent, tokens.color.accentSoft],
    ["barInk on bar", tokens.color.barInk, tokens.color.bar],
    ["white on accent (buttons)", "#ffffff", tokens.color.accent],
    ...Object.entries(tokens.tone).map(([name, t]) => [`${name} chip`, t.fg, t.bg] as [string, string, string]),
  ];
  const failing = pairs
    .map(([name, fg, bg]) => ({ name, ratio: Math.round(contrastRatio(fg, bg) * 100) / 100 }))
    .filter((p) => p.ratio < 4.5);
  assert.deepEqual(failing, []);
});
