// node --test "test/purchasing/*.test.ts"
// Release 5.2: the words for an invoice's bill total against its items (src/purchasing/ledger/billTotalWords.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { differenceWords, stateWords } from "../../src/purchasing/ledger/billTotalWords.ts";
import type { BillTotal } from "../../src/purchasing/ledger/types.ts";

const b = (over: Partial<BillTotal>): BillTotal => ({
  billCents: 100000,
  itemsCents: 98000,
  differenceCents: -2000,
  received: true,
  state: "to_check",
  checked: null,
  history: [],
  ...over,
});

test("the difference in words", () => {
  assert.equal(differenceWords(b({})), "Items, shipping and other charges come to $980.00, $20.00 less than the bill ($1,000.00).");
  assert.equal(differenceWords(b({ itemsCents: 102500 })), "Items, shipping and other charges come to $1,025.00, $25.00 more than the bill ($1,000.00).");
  assert.equal(differenceWords(b({ itemsCents: 100000 })), "Items, shipping and other charges come to $1,000.00, the same as the bill.");
  assert.equal(differenceWords(b({ billCents: null })), "");
});

test("where it stands, for each state", () => {
  assert.equal(stateWords(b({ state: "items_to_add", received: false, itemsCents: 60000 })), "Items still to add: $400.00. Checked again once the shipment is received and checked.");
  assert.equal(stateWords(b({ state: "items_over", received: false, itemsCents: 100500 })), "The items come to $5.00 more than the bill. Checked again once the shipment is received and checked.");
  assert.equal(stateWords(b({})), "The totals don't match: $20.00 less than the bill. Needs checking.");
  assert.equal(stateWords(b({ state: "checked" })), "Checked: the $20.00 difference stays.");
  assert.equal(stateWords(b({ state: "matches", itemsCents: 100000 })), "The items add up to the bill's total.");
  assert.equal(stateWords(b({ state: "none", billCents: null })), "No bill total was typed for this invoice, so its total is what the items add up to.");
});
