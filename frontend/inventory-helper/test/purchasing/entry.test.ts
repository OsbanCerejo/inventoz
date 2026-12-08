// node --test "test/purchasing/*.test.ts"
// Release 4: the Purchasing invoice form's rules (src/purchasing/ledger/entry/entryForm.ts): what must be fixed before
// sending, the body in cents, the totals, and an edit that sends only what changed with its save stamp.

import { test } from "node:test";
import assert from "node:assert/strict";
import { changesFrom, check, draftOf, emptyDraft, listWords, lockedChanges, newLine, totals, type Draft } from "../../src/purchasing/ledger/entry/entryForm.ts";
import type { EntryInvoice } from "../../src/purchasing/ledger/entry/entryApi.ts";

const loaded: EntryInvoice = {
  id: 7,
  vendorId: 3,
  vendorName: "Harbor Scents Wholesale",
  vendorStatus: "active",
  invoiceNumber: "HS-100",
  orderDate: "2026-12-01",
  shipmentStatus: "received",
  itemCheckStatus: "verified",
  inboundStatus: "partial",
  receivingStarted: true,
  receivedDate: "2026-12-04",
  trackingInfo: null,
  notes: "first box",
  shippingCents: 1250,
  miscellaneousCents: 0,
  itemsCents: 10125,
  totalCents: 11375,
  typedDueDate: "2026-12-31",
  isArchived: false,
  archivedAt: null,
  updatedAt: "2026-12-05T14:00:00.000Z",
  lockedFields: ["vendor", "items", "shipmentStatus", "itemCheckStatus"],
  lines: [
    { sku: "TST-ROSE-100", itemName: "Rose", quantity: 2, unitPriceCents: 4150, lineTotalCents: 8300, addedLater: false },
    { sku: "TST-CEDAR-50", itemName: "Cedar", quantity: 1, unitPriceCents: 1825, lineTotalCents: 1825, addedLater: false },
  ],
};

const filled = (): Draft => ({
  ...emptyDraft("2026-12-08"),
  vendorId: 3,
  invoiceNumber: " HS-200 ",
  shipping: "12.50",
  lines: [
    { ...newLine(), sku: "TST-ROSE-100", quantity: "2", price: "41.50" },
    { ...newLine(), sku: " TST-CEDAR-50 ", quantity: "1", price: "18.25" },
    newLine(), // left blank: dropped, not refused
  ],
});

test("a new invoice: the body is in whole cents, blank lines are dropped, the typed due date is sent only if given", () => {
  const { problems, body } = check(filled(), { isNew: true });
  assert.deepEqual(problems, {});
  assert.deepEqual(body, {
    vendorId: 3,
    invoiceNumber: "HS-200",
    orderDate: "2026-12-08",
    shipmentStatus: "order_placed",
    itemCheckStatus: "not_checked",
    receivedDate: null,
    trackingInfo: null,
    notes: null,
    shippingCents: 1250,
    miscellaneousCents: 0,
    lines: [
      { sku: "TST-ROSE-100", quantity: 2, unitPriceCents: 4150 },
      { sku: "TST-CEDAR-50", quantity: 1, unitPriceCents: 1825 },
    ],
  });
  assert.equal(check({ ...filled(), dueDate: "2026-12-31" }, { isNew: true }).body?.dueDate, "2026-12-31");
  assert.deepEqual(totals(filled()), { itemsCents: 10125, shippingCents: 1250, miscCents: 0, totalCents: 11375 });
});

test("what must be fixed: vendor, number, date, a received date, amounts, and each started line", () => {
  const d: Draft = {
    ...emptyDraft(""),
    shipmentStatus: "received",
    shipping: "12.345",
    lines: [{ ...newLine(), sku: "", quantity: "0", price: "5" }, { ...newLine(), sku: "X-1", quantity: "1", price: "" }],
  };
  const { problems, body } = check(d, { isNew: true });
  assert.equal(body, null);
  assert.deepEqual(Object.keys(problems).filter((k) => !k.startsWith("line:")).sort(), ["invoiceNumber", "orderDate", "receivedDate", "shipping", "vendor"]);
  const lineProblems = Object.entries(problems).filter(([k]) => k.startsWith("line:")).map(([k]) => k.split(":")[2]).sort();
  assert.deepEqual(lineProblems, ["price", "quantity", "sku"]);
});

test("an edit sends only what changed, with the save stamp; nothing changed sends nothing", () => {
  const draft = draftOf(loaded);
  assert.equal(draft.shipping, "12.50");
  assert.equal(draft.misc, "");
  const same = check(draft, { isNew: false }).body!;
  assert.deepEqual(changesFrom(same, loaded), {});

  const fixed = check({ ...draft, invoiceNumber: "HS-100A", notes: "", shipping: "15" }, { isNew: false }).body!;
  assert.deepEqual(changesFrom(fixed, loaded), { invoiceNumber: "HS-100A", notes: null, shippingCents: 1500, expectedUpdatedAt: loaded.updatedAt });
  // Typing the same SKU in other letters is not a change; the due date is never sent on an edit.
  const caps = check({ ...draft, dueDate: "2027-01-15", lines: draft.lines.map((l) => ({ ...l, sku: l.sku.toLowerCase() })) }, { isNew: false }).body!;
  assert.deepEqual(changesFrom(caps, loaded), {});
});

test("after receiving, the locked fields an edit would touch are named (R4-4)", () => {
  const draft = draftOf(loaded);
  const lines = check({ ...draft, lines: [...draft.lines, { ...newLine(), sku: "TST-NEW", quantity: "1", price: "1" }] }, { isNew: false }).body!;
  assert.deepEqual(lockedChanges(changesFrom(lines, loaded), loaded.lockedFields), ["items"]);
  const header = check({ ...draft, notes: "second box" }, { isNew: false }).body!;
  assert.deepEqual(lockedChanges(changesFrom(header, loaded), loaded.lockedFields), []);
  assert.equal(listWords(["vendor", "item lines", "shipment status", "item check"]), "vendor, item lines, shipment status and item check");
  assert.equal(listWords(["vendor"]), "vendor");
});
