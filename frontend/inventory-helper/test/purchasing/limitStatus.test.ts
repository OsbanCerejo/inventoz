// The credit-limit label: near from 80% (the server's warn), at exactly 100%, over above it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { limitStatus } from "../../src/purchasing/ledger/format.ts";

const balance = (usedCents: number, limitCents: number) => ({
  over: usedCents > limitCents,
  warn: usedCents >= limitCents * 0.8,
  availableCents: limitCents - usedCents,
});

test("the credit-limit label: none, near, at, over", () => {
  const label = (used: number) => limitStatus(balance(used, 1000000))?.label ?? null;
  assert.equal(label(799999), null);
  assert.equal(label(800000), "Near limit");
  // One cent left is still near, even though the screen rounds it to 100%.
  assert.equal(label(999999), "Near limit");
  assert.equal(label(1000000), "At limit");
  assert.equal(label(1000001), "Over limit");
  assert.equal(limitStatus(balance(1000000, 1000000))?.tone, "bad");
});

test("no credit limit: no label", () => {
  assert.equal(limitStatus({ over: false, warn: false, availableCents: null }), null);
});
