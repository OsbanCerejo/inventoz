// node --test "test/priceList/*.test.ts"
// Vendor price history on the Price List (Dec 10, 2026): the "since" tag on a vendor line, a vendor's price at a
// moment (held until the next list changed it, unknown in a gap), the graph's timeline and the table's lines; and
// the graph's time ranges (3 months, 1 year, All), its hover card (cheapest first) and each vendor's fixed colour.
// Every vendor and price here is invented.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  historyRangeOptions,
  historyRangeStart,
  historyTimeline,
  priceAt,
  priceChangeTag,
  segmentText,
  shortDate,
  tipLines,
  vendorColorSlots,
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

const daysBefore = (n: number) => new Date(NOW.getTime() - n * 24 * 3600 * 1000).toISOString();
const monthsBefore = (n: number) => {
  const d = new Date(NOW);
  d.setMonth(d.getMonth() - n);
  return d.getTime();
};

test("a time range starts at the first thing inside it, or at its own start when a price runs across it", () => {
  // Lists only in the last 10 days; we paid 50 and 200 days ago (like a card on the first week of history).
  const recent: HistoryResponse = {
    since: daysBefore(10),
    series: [{ identityKey: "a", vendorName: "Alder Supply", productName: null, segments: [seg(23.5, daysBefore(10), daysBefore(1), { current: true })] }],
    paid: [
      { sku: "RO-1", price: 21, vendorName: "MTZ", invoice: "A", date: daysBefore(200) },
      { sku: "RO-1", price: 22, vendorName: "MTZ", invoice: "B", date: daysBefore(50) },
    ],
  };
  assert.equal(historyRangeStart(recent, 3, NOW), new Date(daysBefore(50)).getTime(), "3 months: from the payment 50 days ago");
  assert.equal(historyRangeStart(recent, 12, NOW), new Date(daysBefore(200)).getTime());
  assert.equal(historyRangeStart(recent, null, NOW), new Date(daysBefore(200)).getTime());
  // "1 year" would show exactly what "All" shows, so only "3 months" and "All" are offered.
  assert.deepEqual(historyRangeOptions(recent, NOW).map((option) => option.id), ["3m", "all"]);

  // A vendor at the same price for 400 days: the line runs across every range's start.
  const long: HistoryResponse = {
    since: daysBefore(400),
    series: [{ identityKey: "a", vendorName: "Alder Supply", productName: null, segments: [seg(20, daysBefore(400), daysBefore(1), { current: true })] }],
  };
  assert.equal(historyRangeStart(long, 3, NOW), monthsBefore(3));
  assert.deepEqual(historyRangeOptions(long, NOW).map((option) => option.id), ["3m", "1y", "all"]);

  // Nothing in the last 3 months (the item left the vendor's list 200 days ago): no "3 months".
  const old: HistoryResponse = {
    since: daysBefore(300),
    series: [{ identityKey: "a", vendorName: "Alder Supply", productName: null, segments: [seg(20, daysBefore(300), daysBefore(200))] }],
  };
  assert.equal(historyRangeStart(old, 3, NOW), null);
  assert.deepEqual(historyRangeOptions(old, NOW).map((option) => option.id), ["all"]);

  // Everything inside 3 months: one range, so no buttons are needed.
  const fresh: HistoryResponse = {
    since: daysBefore(5),
    series: [{ identityKey: "a", vendorName: "Alder Supply", productName: null, segments: [seg(20, daysBefore(5), daysBefore(1), { current: true })] }],
  };
  assert.deepEqual(historyRangeOptions(fresh, NOW).map((option) => option.id), ["all"]);
  assert.deepEqual(historyRangeOptions({ since: null, series: [] }, NOW), []);
});

test("from a range's start the timeline begins with each price as it stood then, and leaves out earlier payments", () => {
  const history: HistoryResponse = {
    since: daysBefore(400),
    series: [
      {
        identityKey: "a",
        vendorName: "Alder Supply",
        productName: null,
        segments: [seg(20, daysBefore(400), daysBefore(60)), seg(19, daysBefore(30), daysBefore(1), { current: true })],
      },
    ],
    paid: [
      { sku: "RO-1", price: 18, vendorName: "MTZ", invoice: "OLD", date: daysBefore(200) },
      { sku: "RO-1", price: 18.5, vendorName: "MTZ", invoice: "NEW", date: daysBefore(20) },
    ],
  };
  const from = monthsBefore(3);
  const rows = historyTimeline(history, NOW, from);
  assert.equal(rows[0].t, from, "starts at the range's start");
  assert.equal(rows[0].s0, 20, "the $20 price still held then (the next list changed it)");
  assert.ok(rows.every((row) => row.t >= from));
  assert.deepEqual(rows.filter((row) => row.paid !== undefined).map((row) => row.paid), [18.5], "only the payment inside the range");
  assert.equal(rows[rows.length - 1].t, NOW.getTime());
});

test("the hover card lists vendors cheapest first, marks the cheapest, and leaves out hidden lines", () => {
  const series = [
    { key: "s0", name: "Alder Supply" },
    { key: "s1", name: "B&R" },
    { key: "s2", name: "Cosmopolitan" },
    { key: "s3", name: "KD Fragrances" },
  ];
  const row = { t: 1, s0: 24.8, s1: 23.5, s2: 23.5, s3: null };
  assert.deepEqual(
    tipLines(row, series).map((line) => [line.name, line.price, line.cheapest]),
    [
      ["B&R", 23.5, true],
      ["Cosmopolitan", 23.5, true],
      ["Alder Supply", 24.8, false],
    ],
    "tied cheapest both marked; a vendor with no price then is left out"
  );
  assert.deepEqual(
    tipLines(row, series, new Set(["s1"])).map((line) => [line.name, line.cheapest]),
    [
      ["Cosmopolitan", true],
      ["Alder Supply", false],
    ]
  );
  assert.deepEqual(
    tipLines(row, series, new Set(["s1", "s2"])).map((line) => [line.name, line.cheapest]),
    [["Alder Supply", false]],
    "one vendor alone isn't called the cheapest"
  );
});

test("a vendor has the same colour on every card: its place in the order vendors first sent a list", () => {
  const v = (vendorName: string, vendorNumber: number | null) => ({ vendorName, vendorNumber });
  // Cards list vendors alphabetically; the colour follows the vendor, not its place on the card.
  assert.deepEqual(vendorColorSlots([v("Alder Supply", 3), v("Saturn Beauty", 0)], 8), [3, 0]);
  assert.deepEqual(vendorColorSlots([v("Saturn Beauty", 0)], 8), [0]);
  assert.deepEqual(vendorColorSlots([v("B&R", 1), v("Saturn Beauty", 0)], 8), [1, 0]);
  // The ninth vendor wants the first colour: on a card with the first vendor, the first vendor keeps it.
  assert.deepEqual(vendorColorSlots([v("Alder Supply", 8), v("Saturn Beauty", 0)], 8), [1, 0]);
  assert.deepEqual(vendorColorSlots([v("Alder Supply", 8), v("Cedar Lane", 1)], 8), [0, 1]);
  assert.deepEqual(vendorColorSlots([v("Alder Supply", 8), v("Cedar Lane", 1), v("Saturn Beauty", 0)], 8), [2, 1, 0]);
  // The same vendor with two items on the card: two colours. A vendor with no number takes the first free one.
  assert.deepEqual(vendorColorSlots([v("Alder Supply", 2), v("Alder Supply", 2)], 8), [2, 3]);
  assert.deepEqual(vendorColorSlots([v("Old Vendor", null), v("Saturn Beauty", 0)], 8), [1, 0]);
  assert.deepEqual(vendorColorSlots([{ vendorName: "Before numbers" }], 8), [0]);
});
