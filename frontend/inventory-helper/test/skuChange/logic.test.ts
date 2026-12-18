import { test } from "node:test";
import assert from "node:assert/strict";
import { labelCopies, parseList, plural, waitingOrders, withNewSku } from "../../src/skuChange/logic.ts";

test("a pasted list: tabs, commas, arrows and spaces, without its header and empty lines", () => {
  const text = "Old SKU\tNew SKU\r\nDIO-FR-US-00012\tDIO-FR-SE-00012\r\n\r\nA-FR-SE-1, B-FR-SE-1\nC-1;D-1\n E-1 -> F-1 \nG-1 → H-1\nI-1   J-1\nK-1";
  assert.deepEqual(parseList(text), [
    { from: "DIO-FR-US-00012", to: "DIO-FR-SE-00012" },
    { from: "A-FR-SE-1", to: "B-FR-SE-1" },
    { from: "C-1", to: "D-1" },
    { from: "E-1", to: "F-1" },
    { from: "G-1", to: "H-1" },
    { from: "I-1", to: "J-1" },
    { from: "K-1", to: "" },
  ]);
  assert.deepEqual(parseList("A-1 B-1 C-1"), [{ from: "A-1", to: "B-1 C-1" }], "the server says what is wrong with it");
  assert.deepEqual(parseList("OLD-FR-SE-00012 NEW-FR-SE-00012"), [{ from: "OLD-FR-SE-00012", to: "NEW-FR-SE-00012" }], "a SKU that starts like a header");
  assert.deepEqual(parseList(" \n\n"), []);
});

test("waiting orders are counted once each, also for lots; other SKUs don't count", () => {
  const orders = [
    { orderId: 1, items: [{ sku: "dio-fr-us-00012" }, { sku: "DIO-FR-US-00012_lot_of_3" }] },
    { orderId: 2, items: [{ sku: " DIO-FR-US-00012_QTY_2 " }] },
    { orderId: 3, items: [{ sku: "DIO-FR-US-000123" }, { sku: null }, {}] },
    { orderId: 4 },
  ];
  assert.equal(waitingOrders(orders, "DIO-FR-US-00012"), 2);
  assert.equal(waitingOrders([], "DIO-FR-US-00012"), 0);
});

test("labels: one per piece in stock, at least one, with the new SKU", () => {
  assert.deepEqual([14, 0, -3, 2.9, Number.NaN, 5000].map(labelCopies), [14, 1, 1, 2, 1, 300]);
  assert.deepEqual(withNewSku({ sku: "A-1", itemName: "Sauvage (A-1)", brand: "Dior" }, "B-1"), { sku: "B-1", itemName: "Sauvage (B-1)", brand: "Dior" });
  assert.equal(withNewSku({ sku: "A-1", itemName: null }, "B-1").itemName, null);
  assert.deepEqual([plural(1, "record"), plural(1200, "record")], ["1 record", "1,200 records"]);
});
