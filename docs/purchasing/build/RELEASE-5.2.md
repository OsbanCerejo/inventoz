# Release 5.2: the bill's total on every new invoice ("typed total")

Status: **live Dec 9** (`production` = `585cb3e`; the owner deployed it and confirmed it works as expected). Branch
`purchasing/typed-total`, from `production` `436f1db` (Release 5.1 and the Price List work). Nothing in production
changes until the owner approves the deployment (`DEPLOYMENT-RELEASE-5.2.md`).

## What it does, in plain words

Today an invoice's total is what its items add up to, plus shipping and other charges. New products often get their
SKU only when the shipment arrives, so until then the invoice is short, and a prepaid invoice shows less owed than was
paid. From this release, whoever enters an invoice in Purchasing types the **bill's total** (what the vendor's invoice
says). That total is what is owed: the payment schedule, payments, balances, aging, statements and exports follow it.
The items are checked against it: once the shipment is received and checked, a difference opens an alert for whoever
reviews it. Nothing ever forces the two to match.

Example: the vendor bills $1,000 and it is prepaid on Dec 9. Three of the five products exist ($600). The invoice is
entered with a bill total of $1,000 and the three lines; the $1,000 payment fits and the invoice is paid. It shows
"Items still to add: $400". On Dec 15 the shipment arrives, the two new products are created and added ($380), and
shipping of $20 is typed: the items now come to $1,000 and nothing more happens. Had they come to $980, an alert
would open: "Items, shipping and other charges come to $980.00, $20.00 less than the bill." The reviewer fixes a line,
adds other charges, or clicks **Checked** with a reason ("$20 item short-shipped, vendor will credit").

## Decisions (owner, Dec 9, one question at a time)

| ID | Question | Decision |
| --- | --- | --- |
| TT-1 | The typed total and the items disagree? | An alert for whoever reviews it; they find out why and may fix the items or add other charges. **Nothing forces them to match** (no save, payment or receiving is refused over it). The typed total (the bill) is what is owed |
| TT-2 | When does the alert start, with items still missing? | **Once received**: until then only a quiet "Items still to add: $X" (or "Items come to $X more than the bill"); the alert opens if the totals still differ once the shipment is received and checked |
| TT-3 | Required or optional? | **Required on every new invoice** entered in Purchasing, even when all items are known (it catches a mistyped price before saving) |
| TT-4 | Items whose products don't exist yet? | **Added later** as normal lines once the products are created; lines still need an existing SKU |
| TT-5 | The reviewer leaves the difference? | **Checked, with a reason**: the alert closes; the difference and the reason stay on the invoice and in its history. A later change to the items or the total opens a new alert |
| TT-6 | Who may mark it checked? | **Anyone who can edit invoices** (who, when and why are kept) |
| TT-7 | Where do alerts show? | **On screen only**: a count on Overview, a "Totals to check" filter and tag in the invoice list, the difference and the **Checked** button on the invoice page. No emails |
| TT-8 | The vendor sends a corrected bill? | **Anyone who can edit invoices** changes the typed total, **with a reason**; the old and new totals, who and why are kept. It can't go below what is already paid (as today) |

Defaults the owner accepted with "start building":

- Invoices entered before this release, and any entered in the Invoice Tracker, have no typed total: their total is
  what their items add up to, exactly as today, and they never get a totals alert.
- The comparison is items + shipping + other charges against the typed total; any difference of 1 cent or more counts.
- The old "total changed, is the difference owed?" question (R2-5) can't arise from items on an invoice with a typed
  total (adding items doesn't change what is owed); invoices without one keep it.
- The Invoice Tracker keeps showing what the items add up to; the bill's total lives in Purchasing.

## Rules chosen while building

| Rule | Why |
| --- | --- |
| "Received and checked" = shipment status **received** and item check **Verified** or **Missing items** (the two answers that end checking) | TT-2; "Working on it" and "Not checked" still wait |
| The typed total lives in a new table, `invoiceBillTotals` (one row per invoice); the Invoice Tracker's tables don't change | The Invoice Tracker keeps working during the deploy (before the migration) and after a rollback; the old code simply doesn't see it |
| Everything that already reads "the invoice total" (one function, `invoiceTotals`) now reads the typed total when there is one | One place, so payments, schedules, Overview, aging, statements, exports and the integrity checks agree |
| A typed total can also be added later to an invoice without one, from the edit form, with a reason (same as a change) | TT-8; an old invoice can join in when its bill is at hand |
| A "Checked" is for the exact pair of amounts (bill, items) it was made on. If either changes, the alert opens again; if they come back to a checked pair, it stays checked | TT-5 |
| The Invoice Tracker's payment reminder emails show the ledger's total when there is one | The email's "Total Amount" would otherwise show the items' total, not what is owed |
| Changes of the typed total and every "Checked" go to the audit trail (`purchasingEvents`, `invoice.bill_total_set` and `invoice.totals_checked`) and are listed on the invoice page | TT-5, TT-8 |

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 9 | Decisions TT-1 to TT-8 asked one at a time; plan written | This file |
| Dec 9 | Built: migration 120 (`invoiceBillTotals`, `invoiceTotalChecks`); the bill's total in `invoiceTotals`; required on New invoice, changed with a reason in Edit invoice; the invoice page's Bill total panel, "The totals don't match" note and **Checked…**; Overview's count; the list's **Totals to check** tab and tag; the reminder email's total | `backend/test/purchasing/invoices/bill-total.test.js` 7 of 7, `e2e/typed-total.e2e.test.js` 3 of 3, `test/purchasing/billTotal.test.ts` and the form rules in `entry.test.ts` |
| Dec 9 | Older tests that add invoices in Purchasing now type the bill's total (Release 4's backend and browser tests); the demo-clip recorder types it too (clips not re-recorded) | Full suite: backend 467 of 467, browser 111 of 111, screen kit 19 of 19, Price List screen tests 13 of 13; type check and lint unchanged; nothing skipped |
| Dec 9 | Rehearsal kit (`release5.2-rehearsal`) tried on a made-up copy | All 5 steps pass |
| Dec 9 | Rehearsal on the Dec 8 nightly backup (the owner chose it over downloading Dec 9's) | All 5 steps pass: every read the same (owed $669,639.06, 13 of 13 checks), the rollback reads the same, the exercise adds up, migration 120's undo refuses; details in `DEPLOYMENT-RELEASE-5.2.md` |
| Dec 9 | Deployed by the owner: `585cb3e` pushed to `production`, migration 120 applied, backend restarted, frontend deployed | The owner: "it works as expected". Still to do: a bill-total section in the staff guide, and re-recording the two New invoice demo clips |
