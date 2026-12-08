// node --test "test/purchasing/*.test.ts"
// Release 5.1 "Show old data": the short day on the "Before Dec 8" tag and notes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { shortDay } from "../../src/purchasing/shared/dates.ts";

test("shortDay drops the year, and falls back to the Dec 8 cut-off", () => {
  assert.equal(shortDay("2026-12-08"), "Dec 8");
  assert.equal(shortDay("2027-01-15"), "Jan 15");
  assert.equal(shortDay(null), "Dec 8");
  assert.equal(shortDay(""), "Dec 8");
});
