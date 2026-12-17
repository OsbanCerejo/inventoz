// node --test "test/priceList/*.test.ts"
// Price List screen rules (src/pages/priceList/priceListLogic.ts): similar vendor names, grouping search results by
// product with the best price marked, the cart's notices, (Dec 10) the Google Images link for a UPC, and how many
// search cards are drawn at a time.
// Every vendor and item here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CARDS_STEP,
  cartNoticeText,
  exactVendor,
  googleImagesUrl,
  appendGroups,
  groupOffers,
  imageSearchCode,
  isBestPrice,
  isSimilarVendorName,
  moreCards,
  priceChange,
  repeatsHeadingUpc,
  similarVendors,
  type CartItem,
  type OurProduct,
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

test("a vendor line leaves out a UPC the card's heading already shows, and keeps a different or missing one", () => {
  // Not matched: the heading shows the card's own UPC, or "No UPC".
  const [same, none] = groupOffers([
    offer(1, "Zephyr Wholesale", "0012345678905", 17.5),
    offer(2, "Alder Supply", "012345678905", 19),
    offer(3, "Cedar Bay", null, 20),
  ]);
  assert.deepEqual(same.offers.map((o) => repeatsHeadingUpc(same, o)), [true, true]);
  assert.equal(repeatsHeadingUpc(none, none.offers[0]), true, "the heading says No UPC already");

  // Matched: the heading shows our product's UPC (here saved without its leading zero).
  const ours = (...upcs: (string | null)[]) => ({ upc: null, ours: upcs.map((upc, i) => ({ sku: `RO-${i}`, upc }) as OurProduct) });
  assert.equal(repeatsHeadingUpc(ours("12345678905"), { upc: "012345678905" }), true);
  assert.equal(repeatsHeadingUpc(ours("12345678905"), { upc: "777777777777" }), false, "linked by hand: the vendor's own UPC differs");
  assert.equal(repeatsHeadingUpc(ours("12345678905"), { upc: null }), false, "the vendor has none");
  assert.equal(repeatsHeadingUpc(ours(null), { upc: "012345678905" }), false, "ours has none: only the vendor line has it");
  assert.equal(repeatsHeadingUpc(ours(null), { upc: null }), false, "the heading doesn't say so");
  // Two products of ours in one heading: left out only when both have that UPC.
  assert.equal(repeatsHeadingUpc(ours("12345678905", "012345678905"), { upc: "012345678905" }), true);
  assert.equal(repeatsHeadingUpc(ours("12345678905", "777777777777"), { upc: "012345678905" }), false);
});

test("the next batch of results goes after the cards on screen: those stay the same objects, and none is doubled", () => {
  const first = groupOffers([offer(1, "Alder Supply", "012345678905", 19), offer(2, "Cedar Bay", "012345678912", 20)]);
  const next = groupOffers([offer(3, "Moss Hill", "012345678912", 18), offer(4, "Alder Supply", "012345678929", 5)]);
  const all = appendGroups(first, next);
  assert.deepEqual(all.map((g) => g.offers.map((o) => o.id)), [[1], [2], [4]]);
  assert.ok(all[0] === first[0] && all[1] === first[1]);
  assert.deepEqual(appendGroups([], next), next);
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

test("image search: a UPC-A missing its leading zero is searched as 12 digits; other codes as typed", () => {
  assert.equal(imageSearchCode("12345678905"), "012345678905", "11 digits: the spreadsheet dropped the leading zero");
  assert.equal(imageSearchCode("012345678905"), "012345678905");
  assert.equal(imageSearchCode("3614272049529"), "3614272049529", "an EAN-13 stays as it is");
  assert.equal(imageSearchCode(" 0123-4567 8905 "), "012345678905", "spaces and dashes go");
  assert.equal(imageSearchCode("ABC123XY"), "ABC123XY");
  assert.equal(imageSearchCode(""), null);
  assert.equal(imageSearchCode(null), null);
  assert.equal(googleImagesUrl("12345678905"), "https://www.google.com/search?tbm=isch&q=012345678905");
  assert.equal(googleImagesUrl("A&B 1"), "https://www.google.com/search?tbm=isch&q=A%26B1", "the code is encoded");
  assert.equal(googleImagesUrl(undefined), null);
});

test("a broad search draws 30 cards, then 30 more at a time, and says so until all are drawn", () => {
  assert.equal(CARDS_STEP, 30);
  assert.deepEqual(moreCards(30, 268), { text: "Showing 30 of 268 products.", button: "Show 30 more", next: 60 });
  assert.deepEqual(moreCards(240, 268), { text: "Showing 240 of 268 products.", button: "Show 28 more", next: 268 });
  assert.deepEqual(moreCards(30, 31), { text: "Showing 30 of 31 products.", button: "Show 1 more", next: 31 });
  assert.equal(moreCards(30, 30), null, "exactly 30: nothing more to show");
  assert.equal(moreCards(12, 12), null);
  assert.equal(moreCards(0, 0), null, "no results");
});
