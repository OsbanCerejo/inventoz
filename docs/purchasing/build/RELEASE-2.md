# Release 2: the payment move (bundle B1)

Status: **in production since Dec 7 2026.** Built locally from Dec 4 ("yes start building it"); deployed and the move run by the
owner on Dec 7 (Part A and Part B of `DEPLOYMENT-RELEASE-2.md`). Payments are recorded in Purchasing.
Design source: addendum rev 2.1 §24.4 rows 6–8, §24.5, §24.6 (B1), §24.7; ADR 006, 013, 015, 016.

## What it does, in plain words

Today a payment is typed into the Invoice Tracker. After the move, every payment is recorded once, in
Purchasing's ledger, whichever screen the employee uses. The Invoice Tracker's payment buttons keep working but
save through the ledger, and its payment fields show the ledger's figures.

The release ships **dormant**. Until the owner runs the move, the Invoice Tracker behaves exactly as today, and
its existing tests prove it. The move is one admin step with a dry run first.

## What is in it

| # | Part | After the move |
| --- | --- | --- |
| 1 | Schedules for every invoice | The move gives every non-archived invoice a payment schedule: the vendor's terms on the order date, else the Invoice Tracker due date, else no due date. Invoices created or edited in the Invoice Tracker afterwards get or update their schedule in the same save |
| 2 | Past payments brought over | Each active partial-payment row becomes a legacy settlement with its own amount and date; a "paid" invoice gets one more for the rest, dated with its payment date. Never an invented payment (ADR 006). A dry-run report lists every invoice that doesn't add up, and the owner reviews it before the move |
| 3 | Invoice Tracker payment buttons through the ledger | **Add Payment** and **Mark paid** post ledger payments to that invoice, with a request id so a retry never pays twice |
| 4 | Payment fields read-only in the Invoice Tracker | Payment status, due date and payment date show the ledger's figures, with a link to the invoice in Purchasing. The edit route ignores them when unchanged and refuses them when changed |
| 5 | Projection | After every ledger write, the ledger writes the Invoice Tracker's `paymentStatus`, `paymentDate`, `paymentDueBy` and `partialPaymentAmount` in the same transaction (§24.5 table). The Invoice Tracker list, its filters and the reminder emails keep working unchanged |
| 6 | Database guard | Triggers refuse changes to those four fields, and new or changed partial-payment rows, unless the ledger's projection writes them. Protects against an older build, a script or manual SQL |
| 7 | Stale dialogs | `invoiceTrackerInvoices.updatedAt` widened to milliseconds, so a dialog opened before a payment gets the "changed by someone else" message |
| 8 | Nightly control | A new integrity check: the Invoice Tracker's four fields equal the projection for every scheduled invoice. All 13 of the ledger's checks run every night at 3:45 AM New York time; each night's result is kept and shown on Purchasing's Overview and Reports (see "The nightly check" below) |
| 9 | Purchasing additions | Mark paid on an invoice (FB-012); move a payment to another invoice in one step (FB-013); reverse a legacy settlement (FB-014, needed because an employee can remove a payment row today). All three built (Dec 4) |
| 10 | The move itself | `scripts/purchasing/payment-move.js`: `--dry-run` only reads and prints, per invoice, its schedule, its legacy settlements, its payment fields now and after, and anything blocking. `--apply --approval <ref> --reason "…"` creates the schedules and legacy settlements, moves `payments.record`, `invoice.due_dates` and `invoice.payment_status_fields` to Purchasing (S3) and writes the projection, in one transaction. Before committing it compares every invoice with the dry run and runs the ledger's control checks; any difference rolls everything back. Running it twice changes nothing. Forward only (ADR 016). `--verify` re-runs the checks later |

Not in it: credits, refunds and holds (Release 3); payment proofs attached to ledger payments (they stay on the
invoice as today); remittance emails to vendors (no real vendor communications).

## Rules the real data needed (found while building, Dec 4)

These come from the Nov 30 copy and from the tests. Each is in the code and has a test.

| Situation | What the move does | Why |
| --- | --- | --- |
| Invoice total is $0 (no priced lines yet). The Nov 30 copy has 40: 20 marked paid, 20 unpaid | Keeps the Invoice Tracker's status, dates and amount as they are | The ledger has nothing to say about an invoice with nothing on it. Without this rule, the 20 unpaid ones would have turned "paid" |
| Invoice created as "partial" in the Invoice Tracker | Its first payment is dated with the day it was entered, not its due date | The Invoice Tracker dates that first payment with the due date (known quirk). A payment dated in the future breaks the as-of reports |
| Any other payment dated after the move day | Blocks the move until the date is corrected in the Invoice Tracker | A future payment date is a typing error |
| Invoice has a typed due date, and the vendor has no terms (or its terms give that same date) | That date becomes its schedule | Nothing the staff see changes at the move |
| Invoice has a typed due date, and the vendor's terms give another date | Blocks the move until someone chooses which date in Purchasing ("Set up schedule" on the invoice); nothing picks one by itself (decision R2-4, see "Typed due date or vendor's terms" below) | The owner: "we dont want anyone to win". On the Nov 30 copy no vendor has terms yet, so none |
| No typed due date, and the vendor has terms in Purchasing | Due date from the vendor's terms on the order date; "unpaid" becomes "credit" with that date. The dry run lists each one | That is what terms are for. On the Nov 30 copy no vendor has terms yet, so none |
| Archived invoices | Moved like the others (schedule and old payments), then left out of everything owed (decision R2-3, see "Archived invoices" below) | An archived invoice can be restored, and then it needs its payments |
| Payment rows that add up to more than the invoice, a partial amount that doesn't match its rows, or payments in both the Invoice Tracker and Purchasing | Block the move, named in the dry run | The ledger would otherwise hold a wrong balance |

## Progress (local only)

| Part | State |
| --- | --- |
| 5 Projection | Built and tested: every ledger command projects the invoices it locked, in its own transaction, with an `invoice.payment_fields_projected` event. Before the move it writes nothing (all 106 existing ledger and Invoice Tracker tests pass unchanged) |
| 6 Database guard, 7 milliseconds | Built and tested (migration 060). Its undo refuses after the move. The Invoice Tracker model also declares `updatedAt` as `DATE(3)`: without it Sequelize writes whole seconds and the column change alone didn't help (the first test run caught this, 2 failures in 3 runs). The pinned one-second lock test now checks a stale save right after the first one (5 of 5 runs pass) |
| 1, 2, 10 The move | Built and tested (`test/purchasing/ledger/payment-move.test.js`, 10 tests: dry run writes nothing; blockers; a failure part-way leaves nothing; the move matches the dry run; a second run changes nothing; guard; a ledger payment updates the Invoice Tracker; the control check catches a mismatch; undo refused) |
| 8 Control check | Checks 12 and 13 added to the ledger's controls (fields equal the ledger; every invoice with a total has a schedule). Run every night since Dec 7 (built and tested, see "The nightly check"): `test/purchasing/ledger/nightly-controls.test.js` (9), browser test `e2e/nightly-checks.e2e.test.js` (5) |
| Reminders before and after the move | Tested (Dec 7): the real daily reminder job runs on the same 15 simulated days (covering every checkpoint: 30, 7, 3, 2, 1 and 0 days before, and overdue) before the move and after it. Every reminder (invoice, kind, day, recipient) and every email's text is identical, except the one invoice the dry run lists as changed (no due date, vendor with terms: it gets a due date and starts getting reminders, as listed). Credit, partial, paid, unpaid, archived, $0 and typed-due-date invoices are covered. A deliberately broken copy (a partial amount changed behind the ledger) fails it. `test/purchasing/ledger/reminders-move.test.js` (4) |
| Rehearsal on the Nov 30 copy (local, scratch copy dropped afterwards) | 416 invoices scheduled, 331 legacy settlements for $4,350,573.83, **0** Invoice Tracker fields changed, 0 blocked, every check passed, 3.3 seconds |
| Rehearsal on the Dec 7 nightly backup (local, with R2-1 to R2-5; scratch copy dropped afterwards) | The owner decrypted `inventory-20261207-081522Z.sql.gz`; loaded on this computer, every table's row count equal to the file (98 tables, 1,167,303 rows). Run under the test harness (no jobs, email dropped, no outside network). The 3 new migrations (060, 070, 080) in 0.3 seconds; production had nothing else pending. Purchasing in production held no vendor terms, schedules, payments or holds yet. Dry run: 423 invoices (20 archived, 38 at $0), **0 blocked**, **0 Invoice Tracker fields to change**, no due-date choice needed (R2-4), 7 schedules from a typed due date. The move: 5.1 seconds; 343 legacy settlements for $4,541,605.69; 0 fields changed; every invoice matched the plan; all 13 checks pass. Still owed (not archived): Invoice Tracker $669,639.06, Purchasing Overview $669,639.06, difference $0. Reminders: the real daily sweep on 32 simulated days (Dec 7 to Jan 7) before and after the move: 205 and 205, identical (invoice, day, kind, text) |
| The owner tried it (Dec 7) | On a local copy of the Dec 7 backup after the move (side effects off, this computer only): "everything looks good". Copy deleted afterwards |
| Ready to deploy (Dec 7) | `production` (`112b637`, the database permission check) merged into Release 2; no file changed on both sides. Full run on that code: backend 369 of 369, browser 82 of 82, screen kit 5 of 5, none skipped; type check unchanged; the screens build. Steps: `DEPLOYMENT-RELEASE-2.md` (Part A deploy, dormant; Part B the move, at least one working day later) |
| Deployed (Dec 7, owner) | Part A: snapshot `inventoz-before-release2-2026-12-07`; `b2a0e58` pushed to `production`; the backend showed exactly the 3 pending migrations; permission check ok; migrations applied; restart ("schema current"); frontend; smoke check passed. Part B the same day (nobody working for a few days, so waiting would have tested nothing): dry run equal to the Dec 7 rehearsal (423 invoices, 343 legacy settlements for $4,541,605.69, payment status 359 paid / 57 unpaid / 3 partial / 4 credit before and after, 0 fields to change, 0 blocked); snapshot `inventoz-before-payment-move-2026-12-07`; `--apply --approval owner-2026-12-07`: 423 schedules, 343 settlements, 0 Invoice Tracker fields changed, every check passed; `--verify` ok. Screens checked by the owner: Invoice Tracker payment fields locked, Add Payment and Mark Paid, "Cancel in Purchasing"; Overview Outstanding $669,639.06; all 13 integrity checks pass |
| 3, 4 Invoice Tracker buttons and screen through the ledger | Built and tested (Dec 4). Add Payment, a new **Mark Paid** button, creating and editing an invoice all save through the ledger after the move; the payment fields are locked ("Changed in Purchasing"); the trash icon is a "Cancel in Purchasing" link (R2-1 B). Before the move nothing changes: the screen asks `GET /invoice-tracker/payment-mode` and every existing Invoice Tracker test passes unchanged. Tests: `test/invoiceTracker/after-move.test.js` (14), `test/purchasing/ledger/legacy-reverse.test.js` (6), browser test `e2e/invoice-tracker-after-move.e2e.test.js` (7) |
| 9 FB-014 Cancel an old Invoice Tracker payment in Purchasing | Built and tested: the payment's page in Purchasing shows **Reverse** for it, for people with the payments-reverse permission only, with a reason of 3 characters or more; always "reversed", never "failed". The vendor statement shows the cancellation as its own line, "Earlier payment cancelled" |
| R2-5 Changed totals and items added later | Built and tested (Dec 4), see the section below |
| 9 FB-012 Mark paid in Purchasing | Built and tested (Dec 4). A **Mark paid** button on the invoice page: one payment for everything open, dated today, with an optional method and reference (note "Marked paid in Purchasing"). Same permission as recording a payment. Not offered, and refused by the server, while part of the invoice is on hold or while a changed total waits for a decision (R2-5). A retry with the same request pays nothing more |
| 9 FB-013 Move a payment to another invoice | Built and tested (Dec 4). **Move** next to each applied payment or credit, on the invoice page and the payment page: choose another open invoice of the same vendor and an amount (all of it by default), with a reason. In one transaction the moved part is undone on the first invoice (latest-due lines first, so the earliest stay paid), the rest of a line only partly moved goes back on it, and the amount is applied to the other invoice (earliest due first). Each new application points to the one it replaces; nothing is deleted. Screens show "Moved to CC-4002 Dec 4, 2026" and "Moved from CC-4001"; the Invoice Tracker shows the moved part as removed, with the reason. Not for an earlier Invoice Tracker payment (see rules). Tests: `test/purchasing/ledger/mark-paid-move.test.js` (9), browser test `e2e/mark-paid-move.e2e.test.js` (5) |
| Full run, Dec 4 evening | Backend 318 of 318, browser 50 of 50, none skipped |
| Full run, Dec 4 late night (with FB-012, FB-013) | Backend 343 of 343, browser 63 of 63, none skipped |
| Full run, Dec 7 (with the nightly check and the reminders test) | Backend 356 of 356, browser 68 of 68, none skipped. The first backend run had 10 failures with two causes, both fixed (see below); then the whole backend suite ran again |
| R2-3 Archived invoices | Built and tested (Dec 7), see "Archived invoices" below. `test/purchasing/ledger/archived.test.js` (6), browser test `e2e/archived-invoices.e2e.test.js` (7). With the code as it was before, all 6 backend tests fail |
| Full run, Dec 7 (with R2-3) | Backend 362 of 362, browser 75 of 75, none skipped. The first backend run had 3 failures, all in the sample-data test against the reference model, which still counted archived invoices; the model now follows R2-3 (see below), then the whole backend suite ran again |
| R2-4 Typed due date or vendor's terms | Built and tested (Dec 7), see "Typed due date or vendor's terms" below. `test/purchasing/ledger/due-date-choice.test.js` (4), browser test `e2e/due-date-choice.e2e.test.js` (7). With the code as it was before, all 4 backend tests fail |
| Full run, Dec 7 (with R2-4) | Backend 366 of 366, browser 82 of 82, none skipped; type check unchanged (93 old errors, none in Purchasing). The first backend run had 8 failures, all in `mark-paid-move.test.js`: one of its invoices had a typed due date that its vendor's terms disagree with, and the test relied on the old "typed date wins". It now chooses "the date typed" for that invoice before the move, as a person would; then the whole backend suite ran again |
| Full run, Dec 4 night (with R2-5) | Backend 334 of 334, browser 58 of 58, none skipped. One older test had checked the exact fields of the control report's "total changed" list; it now expects the new `keptCents` field too (still an exact match) |

## Found and fixed while testing (Dec 4)

| Finding | Fix | Test that now guards it |
| --- | --- | --- |
| After an old Invoice Tracker payment was cancelled, the vendor statement still subtracted it, so the statement no longer ended at what the vendor is owed (control check 9 failed) | The statement adds an "Earlier payment cancelled" line, as it already did for payments and credits; the reference model too | `legacy-reverse.test.js` (statement line and all checks). The randomized ledger test now also cancels old payments: with the old code it failed on 2 of 3 seeds, with the fix 5 of 5 pass |
| The move dated an invoice's first payment (an invoice entered as "partial") with the day it was entered, read straight from the stored time. The app stores times at a fixed −4 hours, so in winter (New York is −5) an invoice entered between 11 PM and midnight read as the next day: the payment was dated a day late, and a move run that same night refused the invoice as "dated after today" (found by the tests at 11:07 PM on Dec 4) | The day is now the New York date of the stored time (`nyDateOfStored`). Only invoices entered between 11 PM and midnight in winter change | `commands.test.js` (fixed values: 00:07 on Dec 5 stored is Dec 4), `payment-move.test.js` (expects the New York day) |
| Marking the existing inbound rows that came from the retroactive button: an original row with the same SKU and price, made in the same second as the item, matched too, so its stock could have been added twice | The match also requires that the row wasn't received before the item was added (an original row always was: the invoice can only be reopened after receipt). Still exactly 131 rows on the Nov 30 copy | `later-items.test.js` (the migration marks exactly the rows the button made, not the original one) |
| The new panels showed the day of a timestamp in UTC: an item added at 10:16 PM New York time on Dec 4 showed "Added later Dec 5" | Timestamps are shown as their local day (`formatLocalDate`). Older Purchasing screens have the same slip for "Inactive since" and the vendor list's "Changed" (not changed here) | `e2e/total-change.e2e.test.js` (the date shown equals the local day of the timestamp) |
| The Invoice Tracker decided "moved" by who records payments, while the projection and the field guard look at who owns the payment fields. Only the move changes them, together, so production could not disagree, but a Purchasing browser test that sets payments to Purchasing without the move did | The Invoice Tracker uses the projection's signal | `after-move.test.js` (a setting alone leaves the Invoice Tracker as today) and the existing Purchasing browser test, unchanged |

| The payment move tests fixed "today" at Dec 4, but one invoice is entered through the real Invoice Tracker route, so its first payment is dated the day the tests run. From Dec 5 on the move rightly refused it as "dated after today", and 9 tests failed (found Dec 7) | The tests use the real New York date. The code was right | `payment-move.test.js` (10 of 10 pass) |
| The nightly job reached into the ledger's own files; the architecture test allows code outside Purchasing to use only `modules/purchasing/index.js` | The job goes through `index.js` | `architecture.test.js` |

## Rules chosen while building the Invoice Tracker part (Dec 4)

Each is in the code and has a test. The owner can change any of them before the release.

| Situation after the move | What happens | Why |
| --- | --- | --- |
| A payment is dated after today (New York date) | Refused, nothing saved | A future payment is a typing error and breaks the as-of reports |
| A new invoice typed as "partial" | Its first payment is dated with the new "First Payment Date" field, or today when left blank | The old screen dated it with the due date (the known quirk above) |
| The invoice's total goes up or down | The schedule follows in the same save. Going below what is already paid is refused: "This invoice has $X in payments, more than its new total $Y. Ask someone with Purchasing access to cancel or move a payment first." | The ledger can't hold more paid than owed |
| Items added later to an old invoice (the retroactive items button) | Doesn't change what is owed by itself. The invoice stays as it was (paid stays paid); Purchasing flags it as "total changed" and asks what to do. See "Changed totals and items added later" below | **Decided Dec 4 by the owner (R2-5)** |
| The vendor is changed | Without payments, the schedule moves to the new vendor and the due dates stay. With payments, refused ("cancel or move the payments first") | A payment belongs to the vendor it was paid to |
| The received date is set or changed | Terms counted from receipt get their due date | Same as Purchasing |
| The order date is changed | Due dates don't move | A due date already shown to staff shouldn't jump; Purchasing can change it |
| A $0 invoice (no priced lines yet) | Its payment status, dates and amount are still set in the Invoice Tracker, as today. Once it has a total, the ledger decides | Same rule as the move |
| A save that leaves out the payment fields | Keeps them as they are | Before the move such a save cleared them to "unpaid"; after it the ledger owns them |
| "Mark paid" on an invoice with an amount on hold, or whose total changed and nobody has decided | Refused: "Release the hold first, or pay what is payable now" / "Decide on the invoice first, then mark it paid" | A hold exists to stop that amount being paid; "paid" shouldn't hide an open question |
| Moving an earlier Invoice Tracker payment (legacy settlement) to another invoice | Refused: reverse it, then record the payment on the right invoice | It records what the Invoice Tracker said was paid on that invoice, often "the rest" of a paid invoice rather than a real payment. Can be revisited |
| Dating a move earlier than today | Only an admin, and never before the payment was applied | Same rule as undoing an application |
| Someone without the payments-reverse permission clicks "Cancel in Purchasing" | They see the payment only if Purchasing is open to them, and never a Reverse button; the server refuses them too (tested) | Only people allowed to reverse payments may cancel one (R2-1 B) |

## Changed totals and items added later (decision R2-5, Dec 4)

The owner: "keep it paid and flag it as changed and ask what to do. also give an option to add the inventory for
newly added sku because of which the invoice was changed".

**Example from the Nov 30 copy.** One invoice, paid, originally $35,921.00. On Oct 21–23 2026, 131 items worth
$49,295.17 were added with the retroactive items button, so its total is now $85,216.17. After the move it stays
paid and Purchasing asks: keep it as paid (with a reason), or add $49,295.17 to what's owed. Its 131 new items are
still waiting in the inbound queue; once received, their stock can be added if they were never counted.

| Part | What it does |
| --- | --- |
| The question | On the invoice page in Purchasing: "The total changed. What should happen?", with the items added later and two buttons. **Keep it as paid** (or "Keep what's owed as it is" when not paid) needs a reason; the difference is recorded as not owed and the question goes away. **Add $X to what's owed** puts the difference on the schedule; a paid invoice becomes partly paid. Same permission as changing a schedule (payments.record) |
| Undo | A kept difference can be undone with a reason. The question comes back; the decision stays in the history ("Changes to the total") |
| A further change | Asks again, about that change only. What is owed is always the total less the active kept differences |
| The Invoice Tracker | Its window says "The total changed by +$X (items added later)… Someone with Purchasing access decides". After "keep", it says "$X of this invoice's total isn't owed (decided in Purchasing, with the reason there)". It changes nothing itself |
| The move | Treats a kept difference the same way: it pays what is owed (total less kept). An invoice whose total changed after it got a schedule blocks the move until someone decides |
| Stock for items added later | They are received as before, without stock (the invoice is record-only from then on). Once received, the "Items added later" panel offers **Add to stock** per item and "Add all N received to stock". It adds what was received, once per item, in one transaction, with a stock log line per item and an audit event. Not before receipt (the counted quantity isn't known), never twice, never for the invoice's original items, and not on an invoice that added stock when it was received. It can't be undone in Purchasing; a mistake is corrected with a stock adjustment. Permission: the one used to receive today (invoiceTracker.edit) |
| Database (migration 070) | New table `invoiceKeptDifferences` (amount, total and schedule then, reason, status, who and when, cancel reason). New columns on `invoiceTrackerInboundRows`: `addedRetroactively`, `stockAddedQty`, `stockAddedAt`, `stockAddedBy`. Existing rows are marked by matching them to their items: on the Nov 30 copy exactly the 131 rows of that one invoice. Its undo refuses once a decision or a stock addition exists |

Tests: `test/purchasing/ledger/total-change.test.js` (9), `test/purchasing/receiving/later-items.test.js` (7),
browser test `e2e/total-change.e2e.test.js` (8: the Invoice Tracker note before and after, the question, keep with
a reason, add to stock, undo, add to what's owed).

## Archived invoices (decision R2-3, Dec 7)

The owner: "keep the archived invoices out. they were not meant to be in the reports." In the Invoice Tracker,
"Delete" archives an invoice, and its list already hides archived invoices.

**Example from the Nov 30 copy.** 18 invoices are archived. One has money open on it: Lux America LXASI166563,
$5,328.00, received, never marked paid, archived Apr 28. After the move it is not in the Overview's outstanding total,
Lux America's balance, aging or the statement. If it was in fact paid, marking it paid in the Invoice Tracker before
the move records that.

| Part | What happens |
| --- | --- |
| What is owed | Archived invoices are left out of the Overview, vendor balances (and the credit-limit figures built on them), aging for any date, the vendor statement, the open-amounts export and the 13 integrity checks (nightly too). A vendor whose invoices are all archived owes nothing and isn't on the Overview |
| Their records | Kept. The move gives them a schedule and brings over their old payments like any other invoice, so restoring one just works. An archived invoice still opens in Purchasing with its own figures and a note: "This invoice is archived in the Invoice Tracker, so it is left out of balances, aging and statements…" |
| Invoice list | Hides archived invoices unless "Include archived" or "Only archived" is chosen (the server now hides them by default too, so the payment form never offers one) |
| Putting money on one | Refused, on the screen and by the server: no payment, credit, hold or schedule change on an archived invoice ("Restore it there to pay, credit, hold or reschedule it"), otherwise the money would vanish from every balance. Money already on one can still be moved off it or reversed |
| Statement | No archived invoice. A payment or credit that went wholly to archived invoices isn't on it either (an old Invoice Tracker payment of an archived paid invoice, for example). One that went partly to them keeps its full amount, as at the bank, followed by "Part applied to archived invoices" adding that part back, so the statement still ends at what is owed |
| Changed totals | An archived invoice whose total changed doesn't wait for a decision; restored, it waits again |
| Restoring | Restoring an invoice in the Invoice Tracker brings it back everywhere at once |
| Reminders | Unchanged: the reminder emails already skip archived invoices |

**Earlier rule replaced.** The reference model approved in Phase 1 counted archived invoices ("archiving never removes
the balance", sample invoice C-5490, $1,120.00). The model now follows R2-3: the approved sample totals are each
$1,120.00 lower (outstanding, overdue and net), and its follow-up payment, which paid C-5490 among three invoices, is
now refused by the model and the database alike and pays the other two. The test says so where the figures are.

## Typed due date or vendor's terms (decision R2-4, Dec 7)

The owner: "we dont want anyone to win. just make the user alert about this situation and then the user will choose
which to set as the due date."

**Example.** Cedar Lane's terms in Purchasing are net 30 from the invoice date. An invoice ordered Dec 1 with
"Due Dec 10" typed in the Invoice Tracker: the terms say Dec 31. The screen says so and asks; nothing is saved until
someone chooses "the date typed (Dec 10)" or "the vendor's terms (Dec 31)".

| Where | What happens |
| --- | --- |
| When it asks | Only when an invoice gets its first payment schedule, it has a typed due date, the vendor has terms in Purchasing, and the terms give a different date (or several installments). No typed date, no terms, or the same date: nothing to ask |
| Purchasing, invoice page (before and after the move) | "No schedule yet" note names both dates ("Its due date in the Invoice Tracker (Nov 20, 2026) and the vendor's terms (Net 30 from invoice date: Dec 2, 2026) don't agree"). **Set up schedule** shows the two choices, neither picked; the button stays off until one is. An archived invoice can be set up too (no money goes on it; the move schedules archived invoices anyway), so one can't hold up the move |
| The move | Refuses to run while an invoice still needs the choice; the dry run names it: "Its due date needs a choice: … Choose it in Purchasing first (Set up schedule on the invoice)." |
| Invoice Tracker, new invoice after the move | **Create Invoice** opens "Which due date?" with both dates; nothing is saved yet. "Back to the invoice" returns to the form; "Use the date typed (Dec 10, 2026)" or "Use the vendor's terms (Dec 31, 2026)" saves with that answer. The two buttons look the same, so neither is suggested |
| The Invoice Tracker afterwards | Shows the chosen date (choosing the terms changes its due date to theirs) |
| History | The schedule's history event keeps the choice, both dates and who chose |
| Server | Without a choice it refuses with `due_date_choice_needed` (409) and both dates; an unknown answer is refused (400). Nothing is written either way |

Replaces the rule proposed on Dec 4 ("a typed due date wins"). Payment-log buttons (Add Payment, Mark Paid) can't
meet this after the move: every invoice has its schedule by then.

## The nightly check (part 8, built Dec 7)

The same 13 checks as Reports > Integrity checks, run by a job every night, so a problem is seen even when nobody
opens Reports, and the history shows since when.

| Part | What it does |
| --- | --- |
| When | Every night at 3:45 AM New York time (after the 3:15 backup and the 3:30 TikTok rebuild). `PURCHASING_CONTROLS_CRON` changes the time; `off` turns it off. Like every job, `INVENTOZ_JOBS=off` stops it on a copy that isn't production |
| What it does | Runs the checks in one read-only snapshot (a payment saved meanwhile can't make two figures disagree), then saves one row: passed, failed (every check with its detail) or could not run (the error's message only, never the SQL). Also counts invoices whose total changed and wait for a decision; they are not failures |
| When it does nothing | While database migrations are pending, and while no invoice has a payment schedule yet (the ledger is empty). Only one row per night: a second server or a restart the same night adds nothing |
| Where it shows | Overview: one line under the figures, red when the last night failed ("Nightly check Dec 7, 2026: 1 check failing since Dec 6, 2026: …"), amber when the job hasn't run for two days. Reports: a "Nightly checks" panel with the last 30 nights. Same permission as Reports. The live check on both pages still runs when the page opens |
| Not in it | No email when it fails (it shows in the app and the server log). Can be added: it would go to the owner only, through the existing email settings |
| Database (migration 080) | New table `purchasingControlRuns` (night, time, how long, result, checks, failing check numbers, invoices waiting, error message). Unique per night. Its undo refuses once a night has been saved |

## How it is tested

- **Before the move:** every existing Invoice Tracker test passes unchanged against the new code.
- **Each Invoice Tracker action after the move:** the ledger rows, the projected fields, the audit event, a retry
  replays instead of paying twice, and a refusal leaves nothing behind.
- **Guard:** a direct `UPDATE` of a payment field, and the old build's routes, are refused after the move and
  allowed before it.
- **Reminders:** the same invoices get reminders before and after the move, on the same days, with the same text
  (`reminders-move.test.js`). Only invoices the dry run lists as changed may differ.
- **The move:** on fixtures and on the Nov 30 copy: every invoice's projected status equals its Invoice Tracker
  status except the invoices the report lists; the sum of legacy settlements equals what the Invoice Tracker says
  was paid; all integrity checks pass; a second run changes nothing; a failure part-way leaves nothing.
- **Browser tests:** the Invoice Tracker dialog before and after the move (`e2e/invoice-tracker-after-move.e2e.test.js`):
  trash icon and editable status before; after, locked fields, the old note and author kept, Add Payment, Mark Paid,
  and "Cancel in Purchasing" through to the reversal, which then shows as "Removed from this invoice on …: reason".
- **Rehearsal:** the whole move on a restored copy of the latest backup before any production step.

## Decisions for the owner

| # | Question | Answer |
| --- | --- | --- |
| R2-1 | Removing a payment from the Invoice Tracker's payment log after the move | **Decided Dec 4 by the owner: B.** The trash icon is replaced by a "Cancel in Purchasing" link. Only people with the payments-reverse permission cancel a payment, with a reason; it stays in the history as reversed (old Invoice Tracker payments through FB-014) |
| R2-2 | Vendor merges: a vendor that has payments in the ledger can't be merged today (FB-011). Do the vendor cleanup before the move, or build merging with payments | **Decided Dec 7 by the owner: not now** ("dont merge yet"). No vendor cleanup before the move and no merging with payments for now. After the move a vendor with a schedule or payments in Purchasing can't be merged away (nearly every vendor with an invoice); FB-011 stays in the backlog |
| R2-3 | Archived invoices: left out of balances and listed in the report (proposed) | **Decided Dec 7 by the owner: left out** ("keep the archived invoices out. they were not meant to be in the reports"). Not listed on Reports either; they stay findable with the invoice list's "Only archived". Built and tested, see "Archived invoices" |
| R2-4 | A typed due date on an invoice whose vendor has terms: which wins | **Decided Dec 7 by the owner: neither** ("we dont want anyone to win. just make the user alert about this situation and then the user will choose which to set as the due date"). The screen says both dates and a person chooses; the move waits for any still open. Built and tested, see "Typed due date or vendor's terms" |
| R2-5 | Items added later to a paid invoice | **Decided Dec 4 by the owner:** it stays paid, is flagged as "total changed", and Purchasing asks what to do (keep it, with a reason, or add the difference to what's owed). Stock for the items added later can be added once they are received |
