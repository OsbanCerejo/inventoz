// node --test "test/purchasing/*.test.ts"
// Release 5: the words and rules of Purchasing's receiving screens (src/purchasing/receiving/format.ts): a typed count,
// why an invoice isn't ready, the lines a Receive press may take, and what a receipt does to stock (decision R5-5).

import { test } from "node:test";
import assert from "node:assert/strict";
import { differenceText, notReadyText, parseCount, reasonLabel, receivableLines, stockEffect, REASONS } from "../../src/purchasing/receiving/format.ts";
import type { ReceivingLine } from "../../src/purchasing/receiving/receivingApi.ts";

const line = (over: Partial<ReceivingLine>): ReceivingLine => ({
  rowId: 1,
  sku: "TST-ROSE-100",
  itemName: "Rose Oud",
  label: null,
  status: "counted",
  expectedQty: 4,
  countedQty: 4,
  difference: 0,
  reason: null,
  countedByName: null,
  countedAt: null,
  receivedQty: null,
  receivedAt: null,
  receivedByName: null,
  batchId: null,
  addedLater: false,
  stockOnReceipt: null,
  stockAddedLater: false,
  ...over,
});

test("a count is a whole number, 0 or more", () => {
  assert.equal(parseCount("0"), 0);
  assert.equal(parseCount(" 12 "), 12);
  for (const bad of ["", " ", "-1", "2.5", "1e3", "abc", "3 boxes"]) assert.equal(parseCount(bad), null, bad);
});

test("differences and reasons in words", () => {
  assert.equal(differenceText(-2), "−2");
  assert.equal(differenceText(1), "+1");
  assert.equal(differenceText(0), "");
  assert.equal(differenceText(null), "");
  assert.equal(reasonLabel("short_shipped"), "Short shipped");
  assert.equal(reasonLabel(null), "No reason");
  assert.equal(reasonLabel("none"), "No reason");
  assert.deepEqual(
    REASONS.map((r) => r.value),
    ["short_shipped", "damaged", "backordered", "not_in_carton", "counting_error", "overage"],
    "the server's six reasons"
  );
});

test("why an invoice isn't ready, in one sentence", () => {
  assert.equal(notReadyText([]), "");
  assert.equal(notReadyText(["items_not_checked"]), "Not ready to receive: the item check isn't marked Verified.");
  assert.equal(
    notReadyText(["shipment_not_received", "items_not_checked", "no_items"]),
    "Not ready to receive: the shipment isn't marked Received with a received date, the item check isn't marked Verified and the invoice has no items."
  );
});

test("Receive takes only counted lines that exist", () => {
  const lines = [
    line({ rowId: 1, status: "counted" }),
    line({ rowId: 2, status: "not_counted", countedQty: null }),
    line({ rowId: 3, status: "received" }),
    line({ rowId: null, status: "not_started" }),
  ];
  assert.deepEqual(receivableLines(lines).map((l) => l.rowId), [1]);
});

test("R5-5: what a receipt does to stock, in words", () => {
  const own = line({ countedQty: 4 });
  const later = line({ rowId: 2, sku: "TST-AMBER-30", countedQty: 2, addedLater: true });
  assert.deepEqual(stockEffect([own], false), { units: 4, toStock: 4, later: 0, text: "4 units will be added to stock." });
  const mixed = stockEffect([own, later], false);
  assert.equal(mixed.toStock, 4);
  assert.equal(mixed.later, 2);
  assert.match(mixed.text, /^4 units will be added to stock\. 2 units of items added later are received without stock/);
  const recordOnly = stockEffect([own, later], true);
  assert.equal(recordOnly.toStock, 0);
  assert.equal(recordOnly.text, "Record only: the receipt is recorded and stock doesn't change.");
  assert.equal(stockEffect([line({ countedQty: 1 })], false).text, "1 unit will be added to stock.");
});
