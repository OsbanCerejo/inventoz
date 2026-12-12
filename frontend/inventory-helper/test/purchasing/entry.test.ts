// node --test "test/purchasing/*.test.ts"
// Release 4: the Purchasing invoice form's rules (src/purchasing/ledger/entry/entryForm.ts): what must be fixed before
// sending, the body in cents, the totals, and an edit that sends only what changed with its save stamp.

import { test } from "node:test";
import assert from "node:assert/strict";
import { billComparison, changesFrom, check, draftOf, emptyDraft, listWords, lockedChanges, madeUpNumber, newLine, totals, type Draft } from "../../src/purchasing/ledger/entry/entryForm.ts";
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
  billTotalCents: 12000,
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
  billTotal: "113.75",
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
    billTotalCents: 11375,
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
  assert.deepEqual(Object.keys(problems).filter((k) => !k.startsWith("line:")).sort(), ["billTotal", "invoiceNumber", "orderDate", "receivedDate", "shipping", "vendor"]);
  const lineProblems = Object.entries(problems).filter(([k]) => k.startsWith("line:")).map(([k]) => k.split(":")[2]).sort();
  assert.deepEqual(lineProblems, ["price", "quantity", "sku"]);
});

test("Dec 12: the vendor gave no invoice number: no number needed, the server is asked to make one (adding only)", () => {
  const ticked = check({ ...filled(), invoiceNumber: "", noNumber: true }, { isNew: true });
  assert.deepEqual(ticked.problems, {});
  assert.equal(ticked.body?.noInvoiceNumber, true);
  assert.equal("invoiceNumber" in (ticked.body ?? {}), false, "a number typed before ticking is not sent");
  assert.equal(check({ ...filled(), noNumber: true }, { isNew: true }).body?.invoiceNumber, undefined);
  const missing = check({ ...filled(), invoiceNumber: " " }, { isNew: true });
  assert.equal(missing.problems.invoiceNumber, 'Enter the invoice number, or tick "The vendor gave no invoice number".');
  // An edit never asks for a made-up number.
  const edit = check({ ...draftOf(loaded), noNumber: true }, { isNew: false, billBefore: loaded.billTotalCents });
  assert.equal(edit.body?.noInvoiceNumber, undefined);
  assert.equal(edit.body?.invoiceNumber, loaded.invoiceNumber);
  assert.equal(madeUpNumber("2026-12-11"), "NONUM-2026-12-11");
  assert.equal(madeUpNumber(""), null);
});

test("an edit sends only what changed, with the save stamp; nothing changed sends nothing", () => {
  const draft = draftOf(loaded);
  assert.equal(draft.shipping, "12.50");
  assert.equal(draft.misc, "");
  const same = check(draft, { isNew: false, billBefore: loaded.billTotalCents }).body!;
  assert.deepEqual(changesFrom(same, loaded), {});

  const fixed = check({ ...draft, invoiceNumber: "HS-100A", notes: "", shipping: "15" }, { isNew: false, billBefore: loaded.billTotalCents }).body!;
  assert.deepEqual(changesFrom(fixed, loaded), { invoiceNumber: "HS-100A", notes: null, shippingCents: 1500, expectedUpdatedAt: loaded.updatedAt });
  // Typing the same SKU in other letters is not a change; the due date is never sent on an edit.
  const caps = check({ ...draft, dueDate: "2027-01-15", lines: draft.lines.map((l) => ({ ...l, sku: l.sku.toLowerCase() })) }, { isNew: false, billBefore: loaded.billTotalCents }).body!;
  assert.deepEqual(changesFrom(caps, loaded), {});
});

test("after receiving, the locked fields an edit would touch are named (R4-4)", () => {
  const draft = draftOf(loaded);
  const lines = check({ ...draft, lines: [...draft.lines, { ...newLine(), sku: "TST-NEW", quantity: "1", price: "1" }] }, { isNew: false, billBefore: loaded.billTotalCents }).body!;
  assert.deepEqual(lockedChanges(changesFrom(lines, loaded), loaded.lockedFields), ["items"]);
  const header = check({ ...draft, notes: "second box" }, { isNew: false, billBefore: loaded.billTotalCents }).body!;
  assert.deepEqual(lockedChanges(changesFrom(header, loaded), loaded.lockedFields), []);
  assert.equal(listWords(["vendor", "item lines", "shipment status", "item check"]), "vendor, item lines, shipment status and item check");
  assert.equal(listWords(["vendor"]), "vendor");
});

// Release 5.2 (TT-3, TT-8): the bill's total is required on a new invoice; on an edit it changes with a reason and is
// never removed; an invoice without one (the Invoice Tracker's) may get one, with a reason.
test("the bill's total: required when adding; a change needs a reason and is sent with it; it can't be removed", () => {
  assert.equal(check({ ...filled(), billTotal: "" }, { isNew: true }).problems.billTotal, "Type the bill's total (what the vendor's invoice says).");
  assert.equal(check({ ...filled(), billTotal: "12.345" }, { isNew: true }).problems.billTotal, "Enter an amount like 1000.00.");
  // A prepaid bill with no items yet is fine.
  assert.deepEqual(check({ ...filled(), billTotal: "1000", lines: [newLine()] }, { isNew: true }).body?.billTotalCents, 100000);

  const draft = draftOf(loaded);
  assert.equal(draft.billTotal, "120.00");
  const same = check(draft, { isNew: false, billBefore: 12000 }).body!;
  assert.deepEqual(changesFrom(same, loaded), {});
  const noReason = check({ ...draft, billTotal: "125" }, { isNew: false, billBefore: 12000 });
  assert.equal(noReason.body, null);
  assert.match(noReason.problems.billReason, /Say why the bill's total changed/);
  const changed = check({ ...draft, billTotal: "125", billReason: " corrected bill " }, { isNew: false, billBefore: 12000 }).body!;
  assert.deepEqual(changesFrom(changed, loaded), { billTotalCents: 12500, billTotalReason: "corrected bill", expectedUpdatedAt: loaded.updatedAt });
  assert.equal(check({ ...draft, billTotal: "" }, { isNew: false, billBefore: 12000 }).problems.billTotal, "The bill's total can be changed, not removed.");

  // No bill total yet: leaving it empty is fine; adding one needs a reason.
  const none = { ...loaded, billTotalCents: null };
  const d0 = draftOf(none);
  assert.equal(d0.billTotal, "");
  assert.deepEqual(changesFrom(check(d0, { isNew: false, billBefore: null }).body!, none), {});
  assert.match(check({ ...d0, billTotal: "113.75" }, { isNew: false, billBefore: null }).problems.billReason, /is added/);
});

test("the bill against the items while typing (TT-2)", () => {
  assert.equal(billComparison({ ...filled(), billTotal: "" }, 11375), null);
  assert.deepEqual(billComparison({ ...filled(), billTotal: "1000" }, 60000), { billCents: 100000, differenceCents: -40000 });
  assert.deepEqual(billComparison(filled(), 11375), { billCents: 11375, differenceCents: 0 });
});
