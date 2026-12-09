// node --test "test/purchasing/*.test.ts"
// Release 5.3: the words of the Corrections screen (src/purchasing/corrections/words.ts): what a correction moves, the
// average cost before and after, and the warning when the wrong product would go below zero (decision SC-4).

import { test } from "node:test";
import assert from "node:assert/strict";
import { averageText, movesText, negativeText, statusLabel, REASON_MAX, REASON_MIN } from "../../src/purchasing/corrections/words.ts";
import type { CorrectionResult } from "../../src/purchasing/corrections/correctionsApi.ts";

const result = (over: Partial<CorrectionResult>): CorrectionResult => ({
  invoiceId: 7,
  invoiceNumber: "LKC-1001",
  rowId: 11,
  fromSku: "TST-MUG-RED",
  toSku: "TST-MUG-BLUE",
  toProductName: "Larkspur Blue Mug",
  status: "received",
  receivedQty: 10,
  stockMoved: 10,
  products: [
    { role: "wrong", sku: "TST-MUG-RED", stockBefore: 30, stockAfter: 20, averageBefore: 4.5, averageAfter: 4 },
    { role: "right", sku: "TST-MUG-BLUE", stockBefore: 3, stockAfter: 13, averageBefore: 6, averageAfter: 5.5 },
  ],
  records: { invoiceLines: 1, receivingLines: 1, stockIn: 1, priceHistory: 1 },
  negative: null,
  ...over,
});

test("a received line: every record and the stock are named", () => {
  assert.equal(
    movesText(result({})),
    "Moves the invoice line, the receiving line, the stock-in record and the price history to TST-MUG-BLUE. 10 units of stock move from TST-MUG-RED to TST-MUG-BLUE."
  );
  assert.match(movesText(result({ stockMoved: 1 })), /1 unit of stock move/);
});

test("a line received without stock (record only, or added later without its stock) moves no stock", () => {
  assert.match(movesText(result({ stockMoved: 0 })), /No stock moves: this line was received without adding stock\.$/);
  assert.match(movesText(result({ stockMoved: 0, records: { invoiceLines: 1, receivingLines: 1, stockIn: 0, priceHistory: 0 } })), /^Moves the invoice line and the receiving line to/);
});

test("a line not received yet: only its SKU changes", () => {
  assert.match(movesText(result({ status: "counted", stockMoved: 0, receivedQty: null })), /^Not received yet: only the line's SKU changes/);
  assert.match(movesText(result({ status: "not_counted", stockMoved: 0, receivedQty: null })), /^Not received yet/);
});

test("average cost: one amount when it stays, before and after when it changes, 'none' with no purchase", () => {
  assert.equal(averageText(4.5, 4), "$4.50 → $4.00");
  assert.equal(averageText(6, 6), "$6.00");
  assert.equal(averageText(null, 5), "none → $5.00");
  assert.equal(averageText(5.5, null), "$5.50 → none");
  assert.equal(averageText(0.1 + 0.2, 0.3), "$0.30 → $0.30", "no floating-point noise in the text");
});

test("SC-4: the warning says how far below zero and what to do", () => {
  assert.equal(negativeText({ sku: "TST-MUG-PINK", before: 4, after: -6 }), "TST-MUG-PINK will show -6: 6 more were sold than you have. Count TST-MUG-PINK after this.");
});

test("line states and the reason limits match the server", () => {
  assert.deepEqual([statusLabel("received"), statusLabel("counted"), statusLabel("not_counted")], ["Received", "Counted, not received", "Not counted"]);
  assert.deepEqual([REASON_MIN, REASON_MAX], [5, 500]);
});
