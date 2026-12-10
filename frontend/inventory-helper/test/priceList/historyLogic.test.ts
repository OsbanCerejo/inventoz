// node --test "test/priceList/*.test.ts"
// Vendor price history on the Price List (Dec 10, 2026): the "since" tag on a vendor line, a vendor's price at a
// moment (held until the next list changed it, unknown in a gap), the graph's timeline and the table's lines.
// Every vendor and price here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  historyTimeline,
  priceAt,
  priceChangeTag,
  segmentText,
  shortDate,
  type HistoryResponse,
  type HistorySegment,
} from "../../src/pages/priceList/priceListLogic.ts";

const NOW = new Date(2026, 11, 20, 12); // Dec 20, 2026, noon (local time)
const day = (d: number, month = 11, year = 2026) => new Date(year, month, d, 9).toISOString();
const seg = (price: number, from: string, to: string, extra: Partial<HistorySegment> = {}): HistorySegment => ({
  price,
  from,
  to,
  current: false,
  followsGap: false,
  ...extra,
});

test("dates read short, with the year only when it isn't this year", () => {
  assert.equal(shortDate(day(3), NOW), "Dec 3");
  assert.equal(shortDate(day(28, 10, 2025), NOW), "Nov 28, 2025");
});

test("the since tag: which way, how much, and the date of the list before", () => {
  const down = priceChangeTag({ price: 12.5, vendorName: "Alder Supply", priceChange: { previousPrice: 13.7, previousSeenAt: day(3) } }, NOW);
  assert.deepEqual(down, { text: "↓ $1.20 since Dec 3", down: true, detail: "Was $13.70 on Alder Supply's Dec 3 list." });
  const up = priceChangeTag({ price: 14.45, vendorName: "Alder Supply", priceChange: { previousPrice: 13.7, previousSeenAt: day(3) } }, NOW);
  assert.equal(up?.text, "↑ $0.75 since Dec 3");
  assert.equal(up?.down, false);
  assert.equal(priceChangeTag({ price: 12.5, vendorName: "Alder Supply", priceChange: null }, NOW), null);
});

test("a price holds until the next list changed it, and is unknown in a gap or after the item left the list", () => {
  // $12.50 on the Dec 1 and Dec 10 lists, $13.25 from Dec 11 (current).
  const changed = [seg(12.5, day(1), day(10)), seg(13.25, day(11), day(11), { current: true })];
  const at = (iso: string, hours = 0) => new Date(iso).getTime() + hours * 3600 * 1000;
  assert.equal(priceAt(changed, at(day(1), -1), NOW.getTime()), null, "before the first list");
  assert.equal(priceAt(changed, at(day(5)), NOW.getTime()), 12.5);
  assert.equal(priceAt(changed, at(day(10), 5), NOW.getTime()), 12.5, "held until the next list");
  assert.equal(priceAt(changed, at(day(11)), NOW.getTime()), 13.25);
  assert.equal(priceAt(changed, NOW.getTime(), NOW.getTime()), 13.25, "the current list's price holds today");

  // Missing from the Dec 11 list, back on Dec 15 at the same price.
  const gap = [seg(9, day(1), day(10)), seg(9, day(15), day(15), { followsGap: true })];
  assert.equal(priceAt(gap, at(day(12)), NOW.getTime()), null, "a gap");
  assert.equal(priceAt(gap, at(day(15)), NOW.getTime()), 9);
  assert.equal(priceAt(gap, at(day(18)), NOW.getTime()), null, "not on a current list any more");
});

test("the timeline has every vendor's price at each moment, breaks after a gap, and puts what we paid on its day", () => {
  const history: HistoryResponse = {
    since: day(1),
    series: [
      { identityKey: "a", vendorName: "Alder Supply", productName: "Rose", segments: [seg(12.5, day(1), day(10)), seg(13.25, day(11), day(11), { current: true })] },
      { identityKey: "n", vendorName: "Northwind", productName: "Rose", segments: [seg(9, day(1), day(10)), seg(9, day(15), day(15), { followsGap: true, current: true })] },
    ],
    paid: [{ sku: "RO-1", price: 19.7, vendorName: "Alder Supply", invoice: "INV-9", date: day(5) }],
  };
  const rows = historyTimeline(history, NOW);
  const times = rows.map((r) => r.t);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), "in time order");
  const at = (iso: string) => rows.find((r) => r.t === new Date(iso).getTime());
  assert.deepEqual([at(day(1))?.s0, at(day(1))?.s1], [12.5, 9]);
  assert.deepEqual([at(day(5))?.paid, at(day(5))?.paidText], [19.7, "Alder Supply, invoice INV-9"]);
  assert.deepEqual([at(day(11))?.s0, at(day(11))?.s1], [13.25, null], "Northwind is missing from its list then");
  assert.deepEqual([at(day(15))?.s0, at(day(15))?.s1], [13.25, 9]);
  const last = rows[rows.length - 1];
  assert.equal(last.t, NOW.getTime(), "the current prices run to today");
  assert.deepEqual([last.s0, last.s1], [13.25, 9]);
});

test("the table's lines", () => {
  assert.equal(segmentText(seg(12.5, day(1), day(10)), NOW), "$12.50 · Dec 1 to Dec 10");
  assert.equal(segmentText(seg(12.5, day(4), day(4)), NOW), "$12.50 · on Dec 4");
  assert.equal(segmentText(seg(13.25, day(11), day(18), { current: true }), NOW), "$13.25 · since Dec 11 (current list)");
  assert.equal(
    segmentText(seg(9, day(15), day(15), { followsGap: true, current: true }), NOW),
    "$9.00 · since Dec 15 (current list) · back after missing from a list"
  );
});
