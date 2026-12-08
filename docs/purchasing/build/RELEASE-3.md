# Release 3: credits, refunds and holds (roadmap R2.3, stage S4)

Status: **in production since Dec 8 2026.** Decided and built Dec 7, rehearsed on the Dec 7 nightly backup and tried
by the owner on a local copy; deployed and opened by the owner on Dec 8 (Part A and Part B of
`DEPLOYMENT-RELEASE-3.md`). Credits, refunds and holds are open in Purchasing, for admins only (R3-3).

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

## What Release 3 adds

| # | Part | Where |
| --- | --- | --- |
| 1 | **The Invoice Tracker shows credits (R3-1 B).** Its fields stay as they are: a credit applied to an invoice counts toward the paid amount, so what is owed stays right. The invoice window's payment log says "Includes a $100.00 vendor credit. See Purchasing." (linked) and labels the credit's row "Vendor credit". The reminder email's line reads "Partial Payment Received: $300.00 (includes a $100.00 vendor credit; see Purchasing)" | `ledger/invoiceTrackerAdapter.js` (`creditCents`), `routes/InvoiceTracker.js` (`vendorCreditApplied`), `pages/InvoiceTracker.tsx`, `Services/InvoiceTrackerPaymentReminderService.js` |
| 2 | **Reminders and holds (R3-2 B).** When everything still owed is on hold, the automatic reminder isn't sent and nothing is logged (the server log says why). When part is on hold the email adds "On hold: $200.00 (price difference). Pay now: $500.00." The reason shown is the hold's reason, never its free-text notes. After a release the usual schedule resumes: the next morning once the invoice is overdue, else the next reminder day before the due date. A reminder sent by hand still goes, with the hold line. If the ledger can't be read, the usual email goes (one reminder too many rather than one missed) | `Services/InvoiceTrackerPaymentReminderService.js` |
| 3 | **Admins only at first (R3-3 A).** Nothing to build: `credits.record` and `holds.manage` are granted to nobody and admins pass every check. Granting either later is a tick on the Users page | none |
| 4 | **Unapplied credit stays on the vendor's balance (R3-4 A).** Unchanged behaviour | none |
| 5 | **Undo a refund (R3-5 A, FB-014).** On the refund's page: **Undo refund**, a reason, a second step to confirm (no browser dialog). The refund stays in the history as "Undone"; its amount is free again on the credit or advance it came from; the credit's page lists its refunds (undone ones too); the vendor statement gets a "Refund undone" line and still ends at what is owed. Needs the payments-reverse permission (admins) and `credits.refunds_holds` open. Only ever "reversed", never "failed" | `ledger/ledgerService.js` (`reverseRefund`), `ledger/router.js`, `ledger/queries.js` (statement, `transactionDetail.refunds` and `refundOfNumber`), `PaymentDetail.tsx`, `TransactionDrawers.tsx` |
| 6 | **The opening step.** `node scripts/purchasing/open-credits.js --dry-run`, then `--apply --approval <ref> --reason "<why>"`, then `--verify`. It moves `credits.refunds_holds` from `none` to the service (stage S4) in one transaction with an audit row and a `credits.opened` event; forward only (ADR 016); a second run changes nothing. It refuses until the payment move has run, while any credit, refund or hold already exists, or while a control check fails. Nothing in the Invoice Tracker changes | `ledger/creditsOpening.js`, `scripts/purchasing/open-credits.js` |

No new migration: every table, column and permission already exists in production.

The reference model (`test/purchasing/ledger/reference/engine.js`) gained the "Refund reversed" statement line, and the
random test now also undoes refunds.

## Decisions for the owner (one at a time)

| ID | Question | Status |
| --- | --- | --- |
| R3-1 | The Invoice Tracker has no credit field. A credit applied to an invoice now shows there as part of the "partial payment amount", and as "paid" when it covers the rest. Keep that, or show the credit separately? | **Decided Dec 7 by the owner: B.** The fields stay as they are (the credit counts toward the partial amount, so what is owed stays right), and the invoice in the Invoice Tracker gets one line: "Includes a $500 vendor credit. See Purchasing." The reminder email's "Partial Payment Received" line gets the same note, so a credit is never read as money paid |
| R3-2 | An invoice with a hold keeps its due date, so its reminder emails keep coming. Keep reminding, remind only for the part not on hold, or pause while anything is held? | **Decided Dec 7 by the owner: B.** Remind only for money that can be paid now. When everything still owed is on hold, no reminder is sent; when some of it can be paid, the email adds one line, for example "On hold: $1,200 (12 items missing). Pay now: $3,800." When the hold is released, reminders start again the next morning (with the usual "Overdue by N days" if the due date has passed). The hold never changes the due date or what is owed |
| R3-3 | Who may record credits and refunds and place holds: admins only at first, or named staff too? | **Decided Dec 7 by the owner: A.** Admins only at launch: nobody is granted `credits.record` or `holds.manage`. Later the owner can tick either permission for a person on the Users page; no release needed |
| R3-4 | A credit not applied to any invoice yet stays on the vendor's balance until someone applies it. Keep that, or apply it to the oldest open invoice by itself? | **Decided Dec 7 by the owner: A.** Keep it: an unapplied credit stays on the vendor's balance ("$500 credit not used yet") until a person applies it to an invoice or records a refund. Nothing is applied automatically, because the vendor decides which invoice a credit is for |
| R3-5 | Include reversing a refund (FB-014) in this release? | **Decided Dec 7 by the owner: A.** Include it. An admin undoes a refund with a reason; the refunded amount goes back to the credit or advance it came from, and both the refund and its undo stay in the history, as with undoing a payment |

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 7 | Decisions R3-1 to R3-5 | Made by the owner (table above) |
| Dec 7 | Build and tests (local) | Release 3 tests 9 of 9 (5 of them fail on the old code, as they should); ledger and random tests 29 of 29; whole backend 380 of 380; browser 86 of 86; screen kit 5 of 5; type check unchanged (93 old errors, none in Purchasing). Nothing skipped |
| Dec 7 | Rehearsal on the Dec 7 nightly backup (same file as the Release 2 rehearsal; 98 tables, 1,167,303 rows, every count matched) | All 7 steps pass. (1) The 3 Release 2 database changes applied. (2) The payment move as in production: 423 invoices, 343 legacy settlements for $4,541,605.69, 0 Invoice Tracker fields changed, 0 blocked. (3) Reminders over 32 simulated days, old behaviour vs Release 3: 205 emails each, identical, 0 times the ledger could not be read. (4) Before the opening a credit is refused ("not open in Purchasing yet") and nothing is saved. (5) The real opening script: dry run "Nothing blocks the opening", all 13 checks; `--apply` without an approval refused; apply in 0.1 seconds; a second apply "already open, nothing was changed"; verify ok; one audit row and one `credits.opened` event. (6) After the opening: 0 Invoice Tracker fields changed, still owed the same ($669,639.06 before and after), 13 of 13 checks, reminders still identical (205 emails). (7) On one real invoice, with invented amounts: a $10 credit with $5 applied shows in the Invoice Tracker as $5 vendor credit and changes only that invoice; a $3 refund undone puts the $3 back on the credit; the statement still ends at the vendor's balance (down $10, with a "Refund undone" line); everything on hold stops the automatic reminder with nothing logged; a reminder sent by hand says "On hold: … (goods missing). Pay now: $0.00." and "includes a $5.00 vendor credit", never the hold's notes; with $1 on hold the automatic reminder goes with the hold line; 13 of 13 checks after |
| Dec 7 | The owner tried it on a local copy of the Dec 7 backup (move and opening done as in the rehearsal) | Done: a $50 credit with $20 applied to an invoice, a $10 refund recorded and undone, a hold placed and released. No server error; 13 of 13 checks after |
| Dec 7 | Full suite on the commit `99dbacc` (parent `c09be52`, the code then on `production`) | Backend 380 of 380, browser 86 of 86, screen kit 5 of 5, type check unchanged (93 old errors, the same as on `c09be52`). Nothing skipped |
| Dec 7 | Note for deployment | On the backup the server's startup line reads `Schema guard: schema current (1 applied migration(s) not shipped with this build)`. The 1 is `20241201_add_name_to_users.js`, an old migration applied long ago whose file is no longer in the code: expected, unrelated to Purchasing |
| Dec 8 | Part A deployed (owner) | `99dbacc` pushed to `production`; backend log as expected (database connected, `Schema guard: schema current (1 applied migration(s) not shipped with this build)`, no `[side-effects]`); frontend; smoke check passed (Invoice Tracker as before, Record credit showed "aren't open in Purchasing yet", Overview loads, no errors in the log) |
| Dec 8 | Part B, the opening (owner), the same day | `--verify`: "ok: credits, refunds and holds are open in Purchasing and the checks pass" |
