# Release 3: credits, refunds and holds (roadmap R2.3, stage S4)

Status: planning, started Dec 7 2026 at the owner's request ("we can start working on release 3"). Local only;
production steps need the owner's explicit approval, as before.

## What it does, in plain words

Today in production only payments are recorded in Purchasing. Release 3 opens the rest of the money that moves
between you and a vendor:

- **Vendor credits** (credit memos): the vendor owes you money back, for example $500 for damaged goods. The credit
  is applied to one or more open invoices and lowers what you owe.
- **Refunds**: the vendor actually pays you money back, for example when you paid in advance or paid twice.
- **Holds**: you hold back part of an invoice on purpose, for example $1,200 until missing items arrive. A hold
  never changes what you owe; it only stops that part from being paid until it is released (ADR 012).

## What already exists

The ledger has done all three since Release 1. Every credit, refund, hold and release goes through the same
checked commands as payments: vendor lock, request id, recalculated counters. The 300-step random test and the
10,000-step run checked them against the reference model. The screens exist too: **Record credit**, **Place hold**
and the refund form in Purchasing.

In production they are locked. Write type `credits.refunds_holds` is owned by `none`, so the server answers
"Credits, refunds and holds are not open in Purchasing yet. Nothing was saved."

## What Release 3 adds (draft, to be confirmed by the decisions below)

| # | Part |
| --- | --- |
| 1 | The decisions below, built and tested |
| 2 | How credits and holds show in the Invoice Tracker (R3-1) and in the reminder emails (R3-2) |
| 3 | Reverse a refund (FB-014, the part not built yet) |
| 4 | An opening step like the payment move: one command with a dry run, an approval reference and a reason. It moves `credits.refunds_holds` to Purchasing; forward only (ADR 016) |
| 5 | Characterization tests first, then the full suite, a rehearsal on the latest nightly backup, the owner trying it on a local copy, then deployment |

## Decisions for the owner (one at a time)

| ID | Question | Status |
| --- | --- | --- |
| R3-1 | The Invoice Tracker has no credit field. A credit applied to an invoice now shows there as part of the "partial payment amount", and as "paid" when it covers the rest. Keep that, or show the credit separately? | open |
| R3-2 | An invoice with a hold keeps its due date, so its reminder emails keep coming. Keep reminding, remind only for the part not on hold, or pause while anything is held? | open |
| R3-3 | Who may record credits and refunds and place holds: admins only at first, or named staff too? | open |
| R3-4 | A credit not applied to any invoice yet stays on the vendor's balance until someone applies it. Keep that, or apply it to the oldest open invoice by itself? | open |
| R3-5 | Include reversing a refund (FB-014) in this release? | open |
