// node --test "test/purchasing/*.test.ts"
// One shipping charge over several invoices (src/purchasing/ledger/shipping/split.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sharesOf, splitEvenly } from "../../src/purchasing/ledger/shipping/split.ts";

test("whole dollars, the first ones get the dollar left over and the first one the cents", () => {
  assert.deepEqual(splitEvenly(12500, 2), [6300, 6200]);
  assert.deepEqual(splitEvenly(12000, 3), [4000, 4000, 4000]);
  assert.deepEqual(splitEvenly(10000, 3), [3400, 3300, 3300]);
  assert.deepEqual(splitEvenly(12550, 2), [6350, 6200]);
  assert.deepEqual(splitEvenly(150, 2), [75, 75]); // less than a dollar each
  assert.deepEqual(splitEvenly(5000, 1), [5000]);
  assert.deepEqual(splitEvenly(5000, 0), []);
});

test("a split always adds up and leaves nobody with nothing", () => {
  for (let total = 4; total < 3000; total += 7) {
    for (let n = 1; n <= 4; n += 1) {
      const parts = splitEvenly(total, n);
      assert.equal(parts.reduce((a, b) => a + b, 0), total);
      assert.ok(parts.every((p) => p > 0), `${total} over ${n}: ${parts}`);
    }
  }
});

const cents = (r: ReturnType<typeof sharesOf>) => r.shares.map((s) => s.amountCents);

test("a typed part stays, the others share the rest", () => {
  assert.deepEqual(cents(sharesOf(12500, [1, 2], {})), [6300, 6200]);
  assert.deepEqual(cents(sharesOf(12500, [1, 2], { 1: "100" })), [10000, 2500]);
  assert.deepEqual(cents(sharesOf(12500, [1, 2, 3], { 2: "25" })), [5000, 2500, 5000]);
  assert.equal(sharesOf(12500, [1, 2, 3], { 2: "25" }).problem, null);
});

test("what has to be fixed first", () => {
  assert.equal(sharesOf(null, [1, 2], {}).problem, null); // no amount yet
  assert.match(sharesOf(12500, [1, 2], { 1: "100", 2: "20" }).problem ?? "", /add up to \$120\.00, not \$125\.00/);
  assert.match(sharesOf(12500, [1, 2], { 1: "130" }).problem ?? "", /add up to \$130\.00/);
  assert.match(sharesOf(12500, [1, 2], { 1: "125" }).problem ?? "", /needs a part/);
  assert.match(sharesOf(12500, [1, 2], { 1: "abc" }).problem ?? "", /as an amount/);
});

test("linked to no invoice: nothing to divide and nothing to fix", () => {
  assert.deepEqual(sharesOf(12500, [], {}), { shares: [], problem: null });
  assert.deepEqual(sharesOf(null, [], {}), { shares: [], problem: null });
});
