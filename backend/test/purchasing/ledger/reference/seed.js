// One internally reconciled sample dataset (fictional vendors). Every figure on every finance screen is derived from it.
// Built by replaying ordinary commands through the engine, so the history, statuses and balances come out of the same rules.
var FinSeed = (function () {
  "use strict";
  var TODAY = "2026-12-03";
  var V = [
    { id: "V1", code: "NFS", name: "Northfield Fragrance Supply", terms: { type: "net", days: 30, basis: "invoiceDate" }, limit: 6000000, basis: "net", warnPct: 80,
      confirmed: { amount: 2400000, on: "2026-11-20", by: "Vendor rep email" }, contact: "ar@northfield.example", method: "ACH" },
    { id: "V2", code: "CBW", name: "Coastline Beauty Wholesale", terms: { type: "net", days: 15, basis: "receivedDate" }, limit: 2500000, basis: "gross", warnPct: 80,
      confirmed: null, contact: "billing@coastline.example", method: "ACH" },
    { id: "V3", code: "MRD", name: "Meridian Distributors", terms: { type: "prepaid", basis: "invoiceDate" }, limit: null, basis: "net", warnPct: 80,
      confirmed: null, contact: "orders@meridian.example", method: "Wire" },
    { id: "V4", code: "HLI", name: "Harbor Lane Imports", terms: { type: "installments", count: 3, interval: 30, basis: "invoiceDate" }, limit: 4000000, basis: "net", warnPct: 80,
      confirmed: null, contact: "credit@harborlane.example", method: "Wire" },
    { id: "V5", code: "SCT", name: "Summit Cosmetics Trading", terms: { type: "net", days: 45, basis: "shipDate" }, limit: null, basis: "net", warnPct: 80,
      confirmed: null, contact: "ar@summit.example", method: "Zelle" }
  ];
  // [command, args]; dates are business dates. Amounts in cents.
  var CMDS = [
    ["createInvoice", { id: "M-760", vendorId: "V3", number: "M-760", invoiceDate: "2026-05-02", total: 1240000, lines: 22, migrated: true }],
    ["postTxn", { id: "LS-0337", type: "legacy_settlement", vendorId: "V3", date: "2026-05-10", amount: 1240000, allocations: [{ invoiceId: "M-760", amount: 1240000 }],
      note: "Migrated: marked Paid in the old tracker on 2026-05-10; no payment details recorded" }],
    ["createInvoice", { id: "C-5490", vendorId: "V2", number: "C-5490", invoiceDate: "2026-08-10", receivedDate: "2026-08-17", total: 112000, archived: true, archivedOn: "2026-10-01", lines: 4, migrated: true, unverified: true }],
    ["createInvoice", { id: "H-3302", vendorId: "V4", number: "H-3302", invoiceDate: "2026-09-01", total: 3000000, lines: 48 }],
    ["postTxn", { id: "PAY-099", type: "payment", vendorId: "V5", date: "2026-09-15", amount: 300000, method: "Zelle", ref: "Deposit for order SCT-4471" }],
    ["createInvoice", { id: "N-1041", vendorId: "V1", number: "N-1041", invoiceDate: "2026-09-20", total: 1845000, lines: 31 }],
    ["postTxn", { id: "PAY-102", type: "payment", vendorId: "V4", date: "2026-10-01", amount: 1000000, method: "Wire", ref: "FW 1001-88", allocations: [{ invoiceId: "H-3302", amount: 1000000 }] }],
    ["createInvoice", { id: "S-7712", vendorId: "V5", number: "S-7712", invoiceDate: "2026-10-02", shipDate: "2026-10-05", total: 560000, lines: 12 }],
    ["allocate", { txnId: "PAY-099", date: "2026-10-05", allocations: [{ invoiceId: "S-7712", amount: 120000 }] }],
    ["createInvoice", { id: "H-3310", vendorId: "V4", number: "H-3310", invoiceDate: "2026-10-10", total: 840000, lines: 9 }],
    ["createInvoice", { id: "N-1057", vendorId: "V1", number: "N-1057", invoiceDate: "2026-10-15", total: 2230000, lines: 40 }],
    ["postTxn", { id: "PAY-101", type: "payment", vendorId: "V1", date: "2026-10-18", amount: 1845000, method: "ACH", ref: "ACH 55102", allocations: [{ invoiceId: "N-1041", amount: 1845000 }] }],
    ["postTxn", { id: "RF-301", type: "refund", vendorId: "V5", date: "2026-10-20", amount: 180000, refundOf: "PAY-099", method: "Zelle", note: "Order SCT-4471 partly cancelled" }],
    ["createInvoice", { id: "C-5520", vendorId: "V2", number: "C-5520", invoiceDate: "2026-10-28", receivedDate: "2026-11-05", total: 781540, lines: 17 }],
    ["postTxn", { id: "PAY-103", type: "payment", vendorId: "V4", date: "2026-10-30", amount: 600000, method: "Wire", ref: "FW 1030-12", allocations: [{ invoiceId: "H-3302", amount: 600000 }] }],
    ["reschedule", { invoiceId: "H-3302", date: "2026-11-05", reason: "Extension agreed by email on Nov 4", rows: [{ amount: 700000, dueDate: "2026-12-10" }, { amount: 700000, dueDate: "2027-01-10" }] }],
    ["createInvoice", { id: "N-1063", vendorId: "V1", number: "N-1063", invoiceDate: "2026-11-08", total: 1598000, lines: 26 }],
    ["postTxn", { id: "PAY-104", type: "payment", vendorId: "V1", date: "2026-11-10", amount: 1200000, method: "ACH", ref: "ACH 55870", allocations: [{ invoiceId: "N-1057", amount: 1200000 }] }],
    ["placeHold", { invoiceId: "N-1057", amount: 125000, reason: "Pending credit", note: "6 damaged units; credit requested", date: "2026-11-12" }],
    ["placeHold", { invoiceId: "H-3310", oblKey: 1, amount: 80000, reason: "Price dispute", note: "Billed $12.40, quote was $11.60 on 1,000 units", date: "2026-11-12" }],
    ["createInvoice", { id: "C-5534", vendorId: "V2", number: "C-5534", invoiceDate: "2026-11-12", receivedDate: "2026-11-28", total: 1120475, lines: 21, recv: "partial" }],
    ["postTxn", { id: "CR-202", type: "credit_memo", vendorId: "V4", date: "2026-11-15", amount: 150000, category: "Volume rebate", ref: "HLI-RB-Q3",
      links: [{ type: "agreement", ref: "2026 rebate letter" }], note: "Q3 volume rebate; not tied to any invoice or product" }],
    ["allocate", { txnId: "CR-202", date: "2026-11-16", allocations: [{ invoiceId: "H-3302", amount: 100000 }] }],
    ["postTxn", { id: "PAY-108", type: "payment", vendorId: "V5", date: "2026-11-18", amount: 200000, method: "Zelle", ref: "Z-77810", allocations: [{ invoiceId: "S-7712", amount: 200000 }] }],
    ["postTxn", { id: "CR-201", type: "credit_memo", vendorId: "V1", date: "2026-11-20", amount: 125000, category: "Damaged goods", ref: "NFS-CM-0442",
      links: [{ type: "invoice", ref: "N-1057" }, { type: "receipt", ref: "RC-0912" }, { type: "product", ref: "6 units, SKU NF-ROSE-50" }], note: "Confirmed by vendor; not yet applied" }],
    ["createInvoice", { id: "S-7720", vendorId: "V5", number: "S-7720", invoiceDate: "2026-11-20", total: 425000, lines: 8, ship: "ordered", recv: "not started", verify: "pending" }],
    ["placeHold", { invoiceId: "H-3310", amount: 40000, reason: "Missing goods", note: "2 cartons short on delivery", date: "2026-11-20" }],
    ["postTxn", { id: "PAY-105", type: "payment", vendorId: "V2", date: "2026-11-21", amount: 781540, method: "ACH", ref: "ACH 56011", allocations: [{ invoiceId: "C-5520", amount: 781540 }] }],
    ["reverseTxn", { txnId: "PAY-105", kind: "failed", date: "2026-11-24", reason: "ACH returned (R01, insufficient funds)" }],
    ["postTxn", { id: "PAY-109", type: "payment", vendorId: "V5", date: "2026-11-25", amount: 150000, method: "Zelle", ref: "Z-78044", allocations: [{ invoiceId: "S-7712", amount: 150000 }] }],
    ["createInvoice", { id: "N-1070", vendorId: "V1", number: "N-1070", invoiceDate: "2026-11-25", total: 964000, lines: 15, ship: "shipped", recv: "not started", verify: "pending" }],
    ["createInvoice", { id: "C-5541", vendorId: "V2", number: "C-5541", invoiceDate: "2026-11-26", total: 698000, lines: 11, ship: "shipped", recv: "not started", verify: "pending" }],
    ["postTxn", { id: "PAY-110", type: "payment", vendorId: "V5", date: "2026-11-28", amount: 90000, method: "Zelle", ref: "(none)", allocations: [{ invoiceId: "S-7712", amount: 90000 }] }],
    ["reverseTxn", { txnId: "PAY-110", kind: "reversed", date: "2026-11-29", reason: "Recorded in error; the payment was never sent" }],
    ["createInvoice", { id: "M-889", vendorId: "V3", number: "M-889", invoiceDate: "2026-11-30", total: 450000, lines: 6, ship: "shipped", recv: "not started", verify: "pending" }],
    ["postTxn", { id: "PAY-106", type: "payment", vendorId: "V3", date: "2026-11-30", amount: 450000, method: "Wire", ref: "FW 1130-03", allocations: [{ invoiceId: "M-889", amount: 450000 }] }],
    ["postTxn", { id: "PAY-107", type: "payment", vendorId: "V2", date: "2026-12-01", amount: 500000, method: "Wire", ref: "FW 1201-07", note: "Deposit requested before the next order ships" }],
    ["createInvoice", { id: "M-901", vendorId: "V3", number: "M-901", invoiceDate: "2026-12-03", total: 327550, lines: 5, ship: "ordered", recv: "not started", verify: "pending" }]
  ];
  // Scenarios the dataset demonstrates (the addendum's test list refers to these).
  var SCENARIOS = [
    { id: "O", inv: "H-3302", text: "Remaining installments rescheduled after earlier ones were paid; the paid $6,000 stays where it was" },
    { id: "P", inv: "H-3302", text: "Rebate credit applied after partial installment payments ($1,000 of $1,500; $500 left)" },
    { id: "S", inv: null, vendor: "V5", text: "Partial vendor refund: $1,800 of a $3,000 deposit refunded, $1,200 applied to S-7712" },
    { id: "T", inv: "H-3310", text: "Two holds at once: one on a specific overdue installment, one invoice-level" },
    { id: "U", inv: "N-1057", text: "A hold and a confirmed credit for the same damage; nothing is released or applied automatically" },
    { id: "V", inv: null, vendor: "V2", text: "Advance payment ($5,000) waiting to be applied; gross-basis vendor over its credit limit" },
    { id: "Failed", inv: "C-5520", text: "Failed ACH payment restored the balance; the invoice is overdue again" },
    { id: "Reversal", inv: "S-7712", text: "Payment recorded in error and reversed with a reason; history kept" },
    { id: "Legacy", inv: "M-760", text: "Legacy settlement from migration: paid, but not reported as verified cash" },
    { id: "Archived", inv: "C-5490", text: "Archived invoice with an open balance: left out of what is owed (decision R2-3, Dec 7; it replaced \"archiving never removes the balance\"); its records stay" },
    { id: "No date", inv: "C-5541", text: "No received date yet, so no due date is invented ('Waiting for received date')" }
  ];
  function build(E) {
    var S = E.create(TODAY);
    V.forEach(function (v) { S = E.run(S, "addVendor", v).state; });
    CMDS.forEach(function (c) {
      var args = JSON.parse(JSON.stringify(c[1]));
      if (args.oblKey) { // resolve "installment n of this invoice" to the active row id
        var rows = S.obls.filter(function (o) { return o.invoiceId === args.invoiceId && o.status === "active"; }).sort(function (a, b) { return a.seq - b.seq; });
        args.oblId = rows[args.oblKey - 1].id; delete args.oblKey;
      }
      S = E.run(S, c[0], args).state;
    });
    return S;
  }
  return { TODAY: TODAY, build: build, SCENARIOS: SCENARIOS };
})();
if (typeof module !== "undefined") module.exports = FinSeed;
