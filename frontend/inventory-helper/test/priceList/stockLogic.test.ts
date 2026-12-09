// node --test "test/priceList/*.test.ts"
// Price List step 2 screen rules (src/pages/priceList/priceListLogic.ts): how our stock, the last price paid and the
// Reorder list read. Every product and figure here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filterReorder,
  lastPaidText,
  productLabel,
  reorderReason,
  salesMonthsLabel,
  stockLine,
  type OurProduct,
  type ReorderRow,
} from "../../src/pages/priceList/priceListLogic.ts";

const rose: OurProduct = {
  sku: "RO-100",
  brand: "Test House",
  itemName: "Rose Oud",
  size: "100 ml",
  upc: "012345678905",
  onHand: 4,
  minimum: 10,
  soldPerMonth: 13,
};

const row = (fields: Partial<ReorderRow>): ReorderRow => ({
  ...rose,
  belowMinimum: false,
  runningOut: true,
  suggested: 9,
  weeksLeft: 1.2,
  inCart: 0,
  toBuy: 9,
  offers: [],
  ...fields,
});

test("our product reads as SKU, name and size, then stock, minimum and sales", () => {
  assert.equal(productLabel(rose), "RO-100 · Test House Rose Oud · 100 ml");
  assert.equal(stockLine(rose), "4 on hand · min 10 · sells ~13/mo");
  assert.equal(stockLine({ ...rose, minimum: null, soldPerMonth: 0.3333 }), "4 on hand · sells ~0.3/mo");
  assert.equal(stockLine({ ...rose, minimum: null, soldPerMonth: 0 }), "4 on hand · no recent sales");
});

test("the offer price against what we last paid; nothing without a last price", () => {
  const paid = { ...rose, lastPaid: { price: 19.7, vendorName: "Alder Supply", date: "2026-11-02" } };
  assert.deepEqual(lastPaidText(18.5, paid), { text: "Last paid $19.70 · $1.20 less", direction: "down" });
  assert.deepEqual(lastPaidText(20.2, paid), { text: "Last paid $19.70 · $0.50 more", direction: "up" });
  assert.deepEqual(lastPaidText(19.7, paid), { text: "Last paid $19.70 · same price", direction: "same" });
  assert.equal(lastPaidText(18.5, rose), null, "no cost figures (no permission, or never bought)");
  assert.equal(lastPaidText(18.5, undefined), null);
});

test("why a product is on the Reorder list", () => {
  assert.deepEqual(reorderReason(row({})), ["Runs out in ~1.2 weeks"]);
  assert.deepEqual(reorderReason(row({ onHand: 0, weeksLeft: 0 })), ["Sold out"]);
  assert.deepEqual(reorderReason(row({ weeksLeft: 1 })), ["Runs out in ~1 week"]);
  assert.deepEqual(reorderReason(row({ runningOut: false, belowMinimum: true, soldPerMonth: 0, weeksLeft: null })), ["Below minimum"]);
  assert.deepEqual(reorderReason(row({ belowMinimum: true, weeksLeft: 0.5 })), ["Runs out in ~0.5 weeks", "Below minimum"]);
});

test("Reorder filters: words across SKU, brand, name and UPC, and only items a vendor has", () => {
  const rows = [
    row({ sku: "RO-100", offers: [{ offerId: 1, vendorName: "Alder Supply", productName: "Rose", price: 17.25, availableQty: 6 }] }),
    row({ sku: "AMB-50", itemName: "Amber Night", upc: "012345678912" }),
  ];
  assert.deepEqual(filterReorder(rows, { text: "amber" }).map((r) => r.sku), ["AMB-50"]);
  assert.deepEqual(filterReorder(rows, { text: "test house ro-100" }).map((r) => r.sku), ["RO-100"]);
  assert.deepEqual(filterReorder(rows, { text: "678912" }).map((r) => r.sku), ["AMB-50"]);
  assert.deepEqual(filterReorder(rows, { onlyWithOffers: true }).map((r) => r.sku), ["RO-100"]);
  assert.equal(filterReorder(rows).length, 2);
});

test("sales months label", () => {
  assert.equal(salesMonthsLabel({ from: "2026-09", to: "2026-11", months: 3 }), "Sep–Nov 2026");
  assert.equal(salesMonthsLabel({ from: "2026-11", to: "2027-01", months: 3 }), "Nov 2026–Jan 2027");
});
