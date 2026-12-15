// The invoice list's goods pill: one pill that moves from Received to Partly inbound to Inbound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { arrivalStatus } from "../../src/purchasing/ledger/format.ts";

const pill = (receivedDate: string | null, inboundStatus: string | null) => arrivalStatus({ receivedDate, inboundStatus }, receivedDate ? "Dec 7, 2026" : "—");

test("no pill before the goods arrive", () => {
  assert.equal(pill(null, "pending"), null);
  assert.equal(pill(null, null), null);
});

test("a received date shows Received until the goods are inbounded", () => {
  assert.deepEqual(pill("2026-12-07", "pending"), { tone: "info", label: "Received", title: "Received Dec 7, 2026. Not inbounded yet." });
  assert.equal(pill("2026-12-07", null)?.label, "Received");
});

test("inbounded: Partly inbound while lines are left, Inbound once every line is in", () => {
  assert.deepEqual(pill("2026-12-07", "partial"), { tone: "warn", label: "Partly inbound", title: "Some items are inbounded, the rest are not yet. Received Dec 7, 2026." });
  assert.deepEqual(pill("2026-12-07", "done"), { tone: "ok", label: "Inbound", title: "Every item is counted and inbounded. Received Dec 7, 2026." });
});

test("an older invoice inbounded without a received date still shows Inbound, with no made-up date", () => {
  assert.deepEqual(pill(null, "done"), { tone: "ok", label: "Inbound", title: "Every item is counted and inbounded." });
});
