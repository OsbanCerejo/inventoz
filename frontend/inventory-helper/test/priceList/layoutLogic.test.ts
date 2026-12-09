// node --test "test/priceList/*.test.ts"
// Price List layout A (Dec 9, 2026) screen rules (src/pages/priceList/priceListLogic.ts): which Reorder rows start
// ticked and what "Add selected" adds, one search card per product, and old vendor lists. Everything here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  groupOffers,
  isStaleList,
  listAgeDays,
  listAgeText,
  reorderSelection,
  type OurProduct,
  type ReorderOffer,
  type ReorderRow,
  type SearchOffer,
} from "../../src/pages/priceList/priceListLogic.ts";

const offerOf = (offerId: number, vendorName: string, price: number, availableQty: number | null = 40): ReorderOffer => ({
  offerId,
  vendorName,
  productName: `Item ${offerId}`,
  price,
  availableQty,
});

const row = (sku: string, fields: Partial<ReorderRow>): ReorderRow => ({
  sku,
  onHand: 0,
  minimum: null,
  soldPerMonth: 4,
  belowMinimum: false,
  runningOut: true,
  suggested: 4,
  weeksLeft: 0,
  inCart: 0,
  toBuy: 4,
  offers: [],
  ...fields,
});

const rows = [
  row("CB-1", { toBuy: 5, offers: [offerOf(6, "Alder Supply", 8.75, 3)] }),
  row("KH-100", { toBuy: 9, offers: [offerOf(4, "Alder Supply", 17.25, 6), offerOf(3, "Northwind Fragrance Supply", 18.5)] }),
  row("RO-100", { toBuy: 0, inCart: 9, offers: [offerOf(1, "Northwind Fragrance Supply", 17.9)] }),
  row("VS-1", { toBuy: 2, offers: [] }),
];

const none = { ticks: {}, quantities: {}, chosenOffer: {} };

test("rows a vendor has and the cart doesn't cover start ticked; a row no vendor has can't be ticked", () => {
  const sel = reorderSelection(rows, none);
  assert.equal(sel.tickable, 3, "VS-1 has no vendor");
  assert.equal(sel.selected, 2, "RO-100 is covered by the cart, so it starts unticked");
  assert.equal(sel.allTicked, false);
  assert.deepEqual(sel.items, [
    { sku: "CB-1", offerId: 6, quantity: 5 },
    { sku: "KH-100", offerId: 4, quantity: 9 },
  ]);
  assert.equal(sel.total, 5 * 8.75 + 9 * 17.25);
  assert.equal(sel.vendorCount, 1);
  assert.deepEqual(reorderSelection(rows, { ...none, ticks: { "VS-1": true } }).items.length, 2, "ticking VS-1 does nothing");
});

test("Add selected uses each row's own vendor and Buy number; an empty Buy box is named, not added", () => {
  const sel = reorderSelection(rows, {
    ticks: { "CB-1": false, "RO-100": true },
    quantities: { "KH-100": "12", "RO-100": "" },
    chosenOffer: { "KH-100": 3 },
  });
  assert.equal(sel.selected, 2);
  assert.deepEqual(sel.items, [{ sku: "KH-100", offerId: 3, quantity: 12 }]);
  assert.deepEqual(sel.noQuantity, ["RO-100"]);
  assert.equal(sel.total, 222);
  assert.equal(sel.vendorCount, 1);

  const all = reorderSelection(rows, { ...none, ticks: { "RO-100": true }, quantities: { "RO-100": "3" } });
  assert.equal(all.allTicked, true);
  assert.equal(all.vendorCount, 2);
  assert.equal(reorderSelection([], none).allTicked, false, "nothing to tick is not all ticked");
});

const ours = (sku: string): OurProduct => ({ sku, onHand: 4, minimum: null, soldPerMonth: 13 });
const offer = (id: number, vendorName: string, upc: string | null, price: number, matched: OurProduct[] = []): SearchOffer => ({
  id,
  vendorName,
  upc,
  productName: `Item ${id}`,
  price,
  identityKey: `${vendorName}::${id}`,
  ours: matched,
});

test("search cards: one per product of ours (a hand-linked item without a UPC joins it), else by barcode", () => {
  const groups = groupOffers([
    offer(1, "Alder Supply", "012345678905", 17.25, [ours("RO-100")]),
    offer(2, "Lotus Lane Supply", null, 17.5, [ours("RO-100")]),
    offer(3, "Cedar Bay", "099999999990", 18),
    offer(4, "Moss Hill", "0099999999990", 18.5),
    offer(5, "Zephyr Wholesale", null, 19),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.key, g.offers.map((o) => o.id)]),
    [
      ["sku:RO-100", [1, 2]],
      ["upc:99999999990", [3, 4]],
      ["offer:5", [5]],
    ]
  );
  assert.equal(groups[0].ours[0].sku, "RO-100");
  assert.equal(groups[0].upc, "012345678905");
  assert.deepEqual(groups[1].ours, []);
});

test("vendor lists over 30 days old are marked", () => {
  const now = new Date("2026-12-09T15:00:00Z");
  assert.equal(listAgeDays("2026-12-09T08:00:00Z", now), 0);
  assert.equal(listAgeText(0), "today");
  assert.equal(listAgeText(1), "1 day ago");
  assert.equal(listAgeDays("2026-10-29T12:00:00Z", now), 41);
  assert.equal(listAgeText(41), "41 days ago");
  assert.equal(isStaleList("2026-11-09T15:00:00Z", now), false, "exactly 30 days is not yet old");
  assert.equal(isStaleList("2026-11-08T15:00:00Z", now), true);
});
