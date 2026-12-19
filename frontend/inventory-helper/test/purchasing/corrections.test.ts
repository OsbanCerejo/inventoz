// node --test "test/purchasing/*.test.ts"
// The words of the Corrections screen (src/purchasing/corrections/words.ts): what a correction changes (the SKU in
// Release 5.3, quantity and price since Dec 19), the average cost and the invoice's money before and after, and the
// warning when a product would go below zero (decision SC-4).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  asksIfOwed,
  averageText,
  changeOf,
  doneText,
  moneyNote,
  moneyRows,
  negativeText,
  otherChangeTexts,
  statusLabel,
  stockTexts,
  REASON_MAX,
  REASON_MIN,
} from "../../src/purchasing/corrections/words.ts";
import type { CorrectionMoney, CorrectionResult } from "../../src/purchasing/corrections/correctionsApi.ts";

const result = (over: Partial<CorrectionResult>): CorrectionResult => ({
  invoiceId: 7,
  invoiceNumber: "LKC-1001",
  vendorName: "Larkspur Ceramics",
  rowId: 11,
  changed: ["sku"],
  before: { sku: "TST-MUG-RED", invoiceQty: 10, receivedQty: 10, unitPriceCents: 500, differenceReason: null },
  after: { sku: "TST-MUG-BLUE", invoiceQty: 10, receivedQty: 10, unitPriceCents: 500, differenceReason: null },
  fromSku: "TST-MUG-RED",
  toSku: "TST-MUG-BLUE",
  toProductName: "Larkspur Blue Mug",
  status: "received",
  countCleared: false,
  stockChanges: [
    { sku: "TST-MUG-RED", change: -10 },
    { sku: "TST-MUG-BLUE", change: 10 },
  ],
  stockLeftAlone: false,
  products: [
    { role: "wrong", sku: "TST-MUG-RED", stockBefore: 30, stockAfter: 20, averageBefore: 4.5, averageAfter: 4 },
    { role: "right", sku: "TST-MUG-BLUE", stockBefore: 3, stockAfter: 13, averageBefore: 6, averageAfter: 5.5 },
  ],
  records: { invoiceLines: 1, receivingLines: 1, stockIn: 1, priceHistory: 1 },
  negative: null,
  money: null,
  ...over,
});

const money = (over: Partial<CorrectionMoney>): CorrectionMoney => ({
  outcome: "follows",
  paidInFull: false,
  differenceCents: -54000,
  paidCents: 0,
  totalCents: { before: 66000, after: 12000 },
  itemsCents: { before: 66000, after: 12000 },
  openCents: { before: 66000, after: 12000 },
  billCents: null,
  billState: { before: "none", after: "none" },
  otherInvoices: [],
  ...over,
});

test("after a correction: what changed, and the stock before and after", () => {
  assert.equal(doneText(result({})), "TST-MUG-RED corrected. SKU TST-MUG-RED → TST-MUG-BLUE. Stock: TST-MUG-RED 30 → 20, TST-MUG-BLUE 3 → 13.");
  const quantity = result({
    changed: ["invoiceQty", "receivedQty", "unitPriceCents"],
    after: { sku: "TST-MUG-RED", invoiceQty: 8, receivedQty: 8, unitPriceCents: 625, differenceReason: null },
    toSku: "TST-MUG-RED",
    products: [{ role: "same", sku: "TST-MUG-RED", stockBefore: 4, stockAfter: -2, averageBefore: 5, averageAfter: 6.25 }],
    negative: { sku: "TST-MUG-RED", before: 4, after: -2 },
  });
  assert.equal(
    doneText(quantity),
    "TST-MUG-RED corrected. On the invoice 10 → 8, Received 10 → 8, Price $5.00 → $6.25. Stock: TST-MUG-RED 4 → -2. Count TST-MUG-RED: it now shows -2."
  );
  const same = [{ role: "same" as const, sku: "TST-MUG-RED", stockBefore: 4, stockAfter: 4, averageBefore: 5, averageAfter: 5 }];
  assert.match(doneText(result({ products: same, stockLeftAlone: true })), /The stock was left as it was\.$/);
  assert.match(doneText(result({ products: same, stockChanges: [] })), /The stock didn't change\.$/);
  assert.match(doneText(result({ products: same, stockChanges: [], countCleared: true })), /Count this line again in Receiving\.$/);
});

test("the list of corrections: quantities and price in words, stock up or down per product", () => {
  assert.deepEqual(
    otherChangeTexts({
      changes: [
        { field: "sku", from: "A", to: "B" },
        { field: "invoiceQty", from: 100, to: 10 },
        { field: "receivedQty", from: 100, to: 10 },
        { field: "unitPriceCents", from: 600, to: 650 },
      ],
    }),
    ["On the invoice 100 → 10", "Received 100 → 10", "Price $6.00 → $6.50"]
  );
  assert.deepEqual(stockTexts({ stockChanges: [{ sku: "A", change: -100 }, { sku: "B", change: 10 }], stockLeftAlone: false }), ["A −100", "B +10"]);
  assert.deepEqual(stockTexts({ stockChanges: [], stockLeftAlone: false }), ["None"]);
  assert.deepEqual(stockTexts({ stockChanges: [], stockLeftAlone: true }), ["Left as it was"]);
});

test("the invoice's money: its total and what is owed; with a typed bill total, how the items compare with it", () => {
  assert.deepEqual(moneyRows(money({})), [
    { label: "Invoice total", value: "$660.00 → $120.00" },
    { label: "Still owed", value: "$660.00 → $120.00" },
  ]);
  assert.deepEqual(
    moneyRows(
      money({ outcome: "same", billCents: 12000, openCents: { before: 12000, after: 12000 }, billState: { before: "to_check", after: "matches" }, paidCents: 100 })
    ),
    [
      { label: "Items and charges", value: "$660.00 → $120.00" },
      { label: "Bill total", value: "$120.00, the items match it" },
      { label: "Paid", value: "$1.00" },
      { label: "Still owed", value: "$120.00" },
    ]
  );
  assert.deepEqual(moneyRows(money({ outcome: "no_schedule", openCents: { before: null, after: null } })).map((r) => r.label), ["Invoice total"]);
});

test("a paid invoice whose total goes down: it stays paid, and the rest is a vendor credit", () => {
  const down = money({ outcome: "kept_paid", paidInFull: true, differenceCents: -600, paidCents: 6000, totalCents: { before: 6000, after: 5400 } });
  assert.equal(moneyNote(down, "Larkspur Ceramics"), "The invoice stays paid. If Larkspur Ceramics owes you the $6.00, record it as a vendor credit.");
  // $60 paid on a $65 total whose $5 was kept as paid: down to $50 leaves $10 too much, not $15; down to $62, nothing.
  assert.match(moneyNote({ ...down, differenceCents: -1500, totalCents: { before: 6500, after: 5000 } }, "Larkspur Ceramics") ?? "", /the \$10\.00,/);
  assert.equal(moneyNote({ ...down, differenceCents: -300, totalCents: { before: 6500, after: 6200 } }, "Larkspur Ceramics"), null);
  // $60 paid on a $50 total (the $10 was settled earlier): down to $45 adds $5.
  assert.match(moneyNote({ ...down, differenceCents: -500, totalCents: { before: 5000, after: 4500 } }, "Larkspur Ceramics") ?? "", /the \$5\.00,/);
  const up = { ...down, differenceCents: 600, totalCents: { before: 6000, after: 6600 } };
  assert.equal(moneyNote(up, "Larkspur Ceramics"), null, "up: the tick box asks");
  assert.deepEqual([asksIfOwed(up), asksIfOwed({ ...up, outcome: "follows" }), asksIfOwed(down), asksIfOwed(money({}))], [true, true, false, false]);
  assert.equal(asksIfOwed({ ...up, outcome: "undecided" }), false, "the invoice's page asks it");
  assert.equal(moneyNote(money({}), "Larkspur Ceramics"), null);
  assert.match(moneyNote(money({ outcome: "undecided" }), null) ?? "", /already asks/);
});

test("only what changes is sent; a quantity received that isn't the invoice's needs a reason", () => {
  const line = { sku: "TST-MUG-RED", expectedQty: 10, receivedQty: 10, unitPriceCents: 500 };
  const typed = { sku: " tst-mug-red ", invoiceQty: 10, receivedQty: 10, unitPriceCents: 500, differenceReason: "" };
  assert.deepEqual(changeOf(line, typed), { change: {}, changed: false, needsReason: false });
  assert.deepEqual(changeOf(line, { ...typed, unitPriceCents: 600 }), { change: { unitPriceCents: 600 }, changed: true, needsReason: false });
  assert.deepEqual(changeOf(line, { ...typed, receivedQty: 8 }), { change: { receivedQty: 8 }, changed: true, needsReason: true });
  assert.deepEqual(changeOf(line, { ...typed, receivedQty: 8, differenceReason: "damaged" }).change, { receivedQty: 8, differenceReason: "damaged" });
  // Received short already: changing only the price asks nothing again.
  assert.equal(changeOf({ ...line, receivedQty: 8 }, { ...typed, receivedQty: 8, unitPriceCents: 600, differenceReason: "damaged" }).needsReason, false);
  // Not received yet: there is no quantity received to send or explain.
  assert.deepEqual(changeOf({ ...line, receivedQty: null }, { ...typed, receivedQty: null, invoiceQty: 9 }), { change: { invoiceQty: 9 }, changed: true, needsReason: false });
});

test("average cost: one amount when it stays, before and after when it changes, 'none' with no purchase", () => {
  assert.equal(averageText(4.5, 4), "$4.50 → $4.00");
  assert.equal(averageText(6, 6), "$6.00");
  assert.equal(averageText(null, 5), "none → $5.00");
  assert.equal(averageText(5.5, null), "$5.50 → none");
  assert.equal(averageText(0.1 + 0.2, 0.3), "$0.30 → $0.30", "no floating-point noise in the text");
});

test("SC-4: the warning says how far below zero and what to do", () => {
  assert.equal(negativeText({ sku: "TST-MUG-PINK", before: 4, after: -6 }), "TST-MUG-PINK will show -6: 6 more were sold than you have. Count TST-MUG-PINK after this.");
});

test("line states and the reason limits match the server", () => {
  assert.deepEqual([statusLabel("received"), statusLabel("counted"), statusLabel("not_counted")], ["Received", "Counted, not received", "Not counted"]);
  assert.deepEqual([REASON_MIN, REASON_MAX], [5, 500]);
});
