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
  lastsText,
  productTitle,
  salesMonthsLabel,
  stockFacts,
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

test("our product reads as SKU, name and size; a search card shows on hand, sales, minimum and how long it lasts", () => {
  assert.equal(productLabel(rose), "RO-100 · Test House Rose Oud · 100 ml");
  assert.equal(productTitle(rose), "Test House Rose Oud 100 ml");
  assert.equal(productTitle({ sku: "X-1", onHand: 0, minimum: null, soldPerMonth: 0 }), "X-1");

  const facts = (fields: Partial<OurProduct>) => stockFacts({ ...rose, ...fields }).map((f) => `${f.label}: ${f.value}${f.alert ? " (red)" : ""}${f.muted ? " (grey)" : ""}`);
  // 4 on hand, below the minimum of 10; 13 a month is ~3.25 a week, so 4 lasts about 1 week.
  assert.deepEqual(facts({}), ["On hand: 4 (red)", "Sells per month: ~13", "Minimum: 10", "Lasts about: 1 week (red)"]);
  assert.deepEqual(facts({ onHand: 40, minimum: null, soldPerMonth: 0.3333 }), [
    "On hand: 40",
    "Sells per month: ~0.3",
    "Minimum: Not set (grey)",
    "Lasts about: Over a year",
  ]);
  assert.deepEqual(facts({ onHand: 0, minimum: 5, soldPerMonth: 0 }), ["On hand: 0 (red)", "Sells per month: None (grey)", "Minimum: 5", "Lasts about: Sold out (red)"]);

  assert.deepEqual(facts({ onHand: 3, soldPerMonth: 0 }).slice(1), ["Sells per month: None (grey)", "Minimum: 10", "Lasts about: No sales (grey)"]);

  const lasts = (onHand: number, soldPerMonth: number) => lastsText({ ...rose, onHand, soldPerMonth });
  assert.equal(lasts(3, 0), "No sales");
  assert.equal(lasts(1, 8), "Under 1 week"); // 2 a week
  assert.equal(lasts(6, 8), "3 weeks");
  assert.equal(lasts(20, 8), "3 months"); // 10 weeks is over 8, so it reads in months (10 / 4 = 2.5, rounds to 3)
  assert.equal(lasts(100, 8), "Over a year"); // 50 weeks = 12.5 months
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
