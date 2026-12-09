// node --test "test/priceList/*.test.ts"
// Price List screen rules (src/pages/priceList/priceListLogic.ts): similar vendor names, grouping search results by
// product with the best price marked, and the cart's notices. Every vendor and item here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cartNoticeText,
  exactVendor,
  groupOffers,
  isBestPrice,
  isSimilarVendorName,
  priceChange,
  similarVendors,
  type CartItem,
  type SearchOffer,
  type VendorOption,
} from "../../src/pages/priceList/priceListLogic.ts";

const vendor = (name: string, withList = false): VendorOption => ({
  name,
  inPurchasing: true,
  priceList: withList ? { id: 1, originalName: "list.xlsx", productCount: 10, createdAt: "2026-12-01T10:00:00Z" } : null,
  columnsSaved: withList,
});

test("similar vendor names: spacing, legal suffixes and small typos match; different vendors don't", () => {
  assert.equal(isSimilarVendorName("Nandan Sons", "Nandansons"), true);
  assert.equal(isSimilarVendorName("Cedar Bay LLC", "Cedar Bay"), true);
  assert.equal(isSimilarVendorName("Northwind Suply", "Northwind Supply"), true);
  assert.equal(isSimilarVendorName("Cedar Bay", "  cedar   bay "), false, "the same name is not a question");
  assert.equal(isSimilarVendorName("Alder Supply", "Zephyr Wholesale"), false);
  assert.equal(isSimilarVendorName("ABC", "ABD"), false, "too short to guess");
});

test("a typed name that is listed needs no question; a near miss offers the listed one, price-list vendors first", () => {
  const vendors = [vendor("Nandansons"), vendor("Nandansons Inc", true), vendor("Lotus Lane Supply")];
  assert.equal(exactVendor(" nandansons ", vendors)?.name, "Nandansons");
  assert.deepEqual(similarVendors("nandansons", vendors), []);
  assert.deepEqual(
    similarVendors("Nandan Sons", vendors).map((v) => v.name),
    ["Nandansons Inc", "Nandansons"]
  );
  assert.deepEqual(similarVendors("Brand New Vendor", vendors), []);
});

const offer = (id: number, vendorName: string, upc: string | null, price: number): SearchOffer => ({
  id,
  vendorName,
  upc,
  productName: `Item ${upc || id}`,
  price,
  identityKey: `${vendorName}::${upc || id}`,
});

test("search results group by barcode (leading zeros ignored), cheapest first, best price marked", () => {
  const groups = groupOffers([
    offer(1, "Zephyr Wholesale", "0012345678905", 17.5),
    offer(2, "Lotus Lane Supply", null, 18),
    offer(3, "Alder Supply", "012345678905", 19),
    offer(4, "Cedar Bay", "012345678912", 20),
    offer(5, "Moss Hill", "012345678912", 20),
  ]);
  assert.deepEqual(
    groups.map((g) => g.offers.map((o) => o.id)),
    [[1, 3], [2], [4, 5]]
  );
  assert.equal(isBestPrice(groups[0], groups[0].offers[0]), true);
  assert.equal(isBestPrice(groups[0], groups[0].offers[1]), false);
  assert.equal(isBestPrice(groups[1], groups[1].offers[0]), false, "one vendor: nothing to compare");
  assert.equal(isBestPrice(groups[2], groups[2].offers[0]), false, "a tie is not a best price");
});

const line = (changes: Partial<CartItem>): CartItem => ({
  id: 1,
  vendorName: "Cedar Bay",
  identityKey: "cedar bay::upc::012345678905",
  productName: "Rose Oud 100ml",
  price: "17.90",
  previousPrice: null,
  missingFromListAt: null,
  availableQty: null,
  quantity: 6,
  ...changes,
});

test("cart: price changes, missing items and over-available lines are counted for the notice", () => {
  assert.deepEqual(priceChange(line({ previousPrice: "18.50" })), { was: 18.5, direction: "down" });
  assert.deepEqual(priceChange(line({ previousPrice: "16.00" })), { was: 16, direction: "up" });
  assert.equal(priceChange(line({ previousPrice: "17.90" })), null);
  assert.equal(cartNoticeText([line({})]), null);
  assert.equal(
    cartNoticeText([
      line({ id: 1, previousPrice: "18.50" }),
      line({ id: 2, missingFromListAt: "2026-12-09T10:00:00Z", availableQty: 1 }),
      line({ id: 3, availableQty: 5 }),
    ]),
    "1 line changed price since added; 1 line is not on the vendor's latest list; 1 line asks for more than the vendor has. Check the marked lines before saving the cart."
  );
});
