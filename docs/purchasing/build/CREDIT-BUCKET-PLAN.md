# Plan: the credit limit decides what is due now (Dec 11 2026)

Status: **plan agreed (CB-1..CB-8 and the 11 smaller rules, Dec 11). Part A (the calculation and a read-only
preview in Settings) is live since Dec 11 (`8214606`), see [RELEASE-5.5-PART-A.md](RELEASE-5.5-PART-A.md). Part B
(the switch and the rule) is live and switched on since Dec 11 (`b375fe5`), see [RELEASE-5.5-PART-B.md](RELEASE-5.5-PART-B.md).
Part C not built.**

Today a vendor's credit limit (Vendors → Terms and credit → credit limit) is only measured and shown: "credit used",
"still available", and a red "Over the credit limit" alert. Due dates come from the payment terms alone, so going over
the limit changes nothing that is due. This plan makes the limit decide what is due now.

## Decisions (owner, Dec 11)

| # | Decision |
| --- | --- |
| Rule | The limit is a bucket. It fills with unpaid invoice amounts, oldest order date first. The part of an invoice inside the bucket is due on its terms date. The part that doesn't fit is due on that invoice's order date. It is worked out again whenever an invoice, payment or credit changes. |
| CB-1 | For a vendor with a credit limit, every payment goes to the oldest unpaid invoice first, even when someone presses "Pay this invoice" on a newer one. |
| CB-2 | The rule applies to every vendor with a credit limit in force. Vendors without one work as now. |
| CB-3 | Advances (money sent before an invoice exists) and credits go onto the oldest unpaid invoice automatically. |
| CB-4 | Our numbers decide. What the vendor says is available is shown beside ours, with a warning when they differ. |
| CB-5 | At switch-on the rule covers every invoice already open. The owner sees a preview first. |
| CB-6 | An invoice whose schedule someone changed by hand (Change schedule, with a reason) keeps those dates. It still takes space in the bucket. |
| CB-7 | A payment or credit can be put on one invoice only, when the vendor asks ("Pay this invoice only (vendor asked)"), with a reason. It stays there. |
| CB-8 | Only invoices **entered in the system on or after Dec 1 2026** take part, whatever their order date. Older invoices take no bucket space, keep their own due dates, and never receive oldest-first payments. They are paid as now. |

## Worked examples

All examples use vendor ABC: credit limit $50,000, Net 30 from the order date. Net 30 counts exactly 30 days.
The numbers were checked with a small script.

**E1. Invoice 2 goes over the limit.** Invoice 123 is $29,000, ordered Dec 4. Invoice 2 is $65,000, ordered Dec 9.

| Invoice | Due |
| --- | --- |
| 123 | $29,000 on Jan 3 |
| 2 | **$44,000 on Dec 9 (over the limit)** + $21,000 on Jan 8 |

Due now: $44,000. That is always everything unpaid ($94,000) minus the limit ($50,000).

**E2. Pay the $44,000 on Dec 9 (oldest first).** It pays invoice 123 ($29,000), then $15,000 of invoice 2.

| Invoice | Due |
| --- | --- |
| 123 | Paid |
| 2 | $50,000 on Jan 8 |

Nothing is due now, and nothing is due Jan 3.

**E3. Pay the $44,000 to invoice 2 only (the vendor asked).**

| Invoice | Due |
| --- | --- |
| 123 | $29,000 on Jan 3 |
| 2 | $21,000 on Jan 8 |

Nothing is due now in E2 or E3. Pinning a payment changes only which invoice stays open, and so the date.

**E4. Pay only part of it.** Start from E1 and pay $29,000 on Dec 20. Oldest first, it pays invoice 123.

| Invoice | Due |
| --- | --- |
| 123 | Paid |
| 2 | **$15,000 on Dec 9 (over the limit, now late)** + $50,000 on Jan 8 |

**E5. An older invoice is entered late.** Start from E1. On Dec 12, invoice 4 is entered: $10,000, ordered Dec 2. It
takes its place in line by order date.

| Invoice | Due |
| --- | --- |
| 4 | $10,000 on Jan 1 |
| 123 | $29,000 on Jan 3 |
| 2 | **$54,000 on Dec 9 (over the limit)** + $11,000 on Jan 8 |

**E6. An advance.** On Dec 1 you send ABC $10,000 before any invoice exists. On Dec 4 invoice 123 ($29,000) is
entered. The $10,000 goes onto it straight away, leaving $19,000 due Jan 3.

**E7. Changed by hand.** Start from E1. ABC agrees you can pay the $44,000 in two parts, and someone enters that with
Change schedule. Invoice 2's lines are $22,000 on Dec 20, $22,000 on Dec 31 and $21,000 on Jan 8. The rule leaves
them alone, so nothing is due now.

## Terms other than "Net X days"

The part inside the bucket keeps the dates its terms give. The overflow is taken from the parts due soonest, and is due
on the order date.

- **Prepaid:** no change, because everything is already due on the order date.
- **Due on receipt, or Net X from the received date:** the overflow is due on the order date. The rest waits for the
  received date, as now.
- **Deposit and balance**, for example 20% deposit with the balance at Net 30, on invoice 2 in E1: the deposit
  ($13,000) is already due on the order date and counts toward the overflow. So $44,000 is due Dec 9 (the deposit plus
  $31,000 of the balance), and $21,000 of the balance is due Jan 8.
- **Installments**, for example invoice 3 for $60,000, ordered Dec 10, in 3 installments 30 days apart, with $30,000
  of bucket space left: the first installment and half of the second ($30,000) are due Dec 10. The rest stays at
  $10,000 on Feb 8 and $20,000 on Mar 10.

## Smaller rules (owner agreed to all 11, Dec 11)

Asked one at a time, each with an example; the owner kept every one as written. Two points from those examples:
rule 5 assumes an invoice is archived only when it is finished, cancelled or entered by mistake. Under rule 10, when a
credit facility expires the vendor goes back to terms only (CB-2), and a facility that starts in the future applies on
its start day.

1. **"Oldest" means the earliest order date.** Ties go to the invoice entered first. This is not the earliest due
   date. With due dates, invoice 2's overflow (due Dec 9) would come before invoice 123 (due Jan 3), which is the
   opposite of your rule. Today's "Fill oldest first" button sorts by due date. For these vendors it will sort by
   order date.
2. **Held amounts still take up bucket space**, because the vendor still counts them. Oldest-first payments skip held
   amounts, since a hold is there to stop that amount being paid.
3. **Mark paid** on an invoice means "this invoice is paid", so it counts as "this invoice only". The reason is filled
   in as "Marked paid".
4. **Payments made in the Invoice Tracker** (Add Payment, Mark paid) are for one invoice by nature, so they stay on
   that invoice.
5. **Archived invoices don't count.** They can't be paid in Purchasing either.
6. **An invoice inside the limit keeps its schedule exactly as it is.** The rule only touches invoices with an
   overflow, or ones that had one before.
7. **A due date typed from the bill** (the "typed or terms" choice at entry) counts as that invoice's terms date. Only
   Change schedule counts as "changed by hand".
8. **Taking money off an invoice:** for these vendors, the money would go straight back onto the oldest invoice. So
   moving money is done with **Move to another invoice**, which needs a reason (CB-7). A refund can only come from
   money that isn't on any invoice, and for these vendors that happens only when nothing is open.
9. **A hold on one specific line** (not the whole invoice) keeps that invoice's dates until the hold is released. This
   is the same limit Change schedule has today. The preview and the nightly check list such invoices.
10. **Credit limit changes:** a new, changed or expired credit limit reworks that vendor's dates the same day.
11. **History is kept.** Each change is a normal schedule change with the reason "Credit limit", so aging and
    statements for a past date still show what was due then.

## What staff will see

- **Pay this invoice / Record payment:** a "Where this money goes" list, for example "Invoice 123: $29,000 (paid in
  full). Invoice 2: $15,000." There is a tick box **"Pay this invoice only (vendor asked)"**, and ticking it makes the
  Reason field required. On Record payment, the tick box lets staff choose the invoices themselves.
- **Record credit:** the same list and the same tick box.
- **Invoice page:** each due line says either "Over the credit limit, due on the order date" or "Inside the credit
  limit".
- **Vendor page, Terms and credit:**
  - Limit, Inside the bucket, and **Over the limit (due now)**.
  - The vendor's last stated figure, for example "ABC said $15,000 available on Dec 9; we work out $21,000. Check
    with the vendor." (CB-4)
- **Overview:** an "Over limit, due now" amount per vendor.
- **Purchasing Settings (admins):** a "Credit limit decides what is due" switch, with the preview.

## Switching it on (CB-5)

1. Deploy with the switch **off**. Nothing changes for anyone.
2. Open the preview in Purchasing Settings. It lists every vendor with a credit limit and shows:
   - the limit, what's unpaid, and what becomes due now (including amounts that will be late from day one);
   - every invoice whose dates change, from and to;
   - every advance and credit that will be put on an invoice;
   - invoices the rule will leave alone (changed by hand, or a hold on one line).
3. If the preview looks right, switch it on with a reason. The rule runs for every vendor with a limit in one go.
4. If something is wrong, switch it off. New payments then stop going oldest first. Dates already changed stay as
   they are until someone changes them, the same as any schedule change.

## How it's built

- **Part A, the calculation and the preview:** no money or dates change. The calculation is one small piece of code,
  and every example above is a test of it. This part can go live first, so you can look at the preview on real data.
- **Part B, the switch and the rule:**
  - the rule rewrites due lines through the same mechanism Change schedule uses;
  - payments go oldest first, and advances and credits go onto invoices automatically;
  - the "this invoice only" choice and the screens above.
- **Part C:**
  - a nightly check: for every vendor with a limit, what's due now matches the rule, apart from invoices it leaves
    alone;
  - the staff guide section.
- **Database changes, one migration:**
  - due lines get a new source, "credit limit";
  - payment and credit applications get a reason column for "this invoice only";
  - one new Purchasing setting for the switch.
- **Checks before go-live (as usual):**
  - full server and browser suites;
  - a rehearsal on the latest backup, including the preview on real data;
  - your local try;
  - deploy and switch on the same day.

## Invoices entered before Dec 1 (CB-8)

"Before Dec 1" means the day the invoice was entered (created) in the system, not its order date.

- An invoice entered Dec 12 with an order date of Nov 28 **counts**. It takes its place in line by its order date, as
  in E5.
- An invoice entered Nov 20 doesn't count, even if it's still unpaid.
- Invoices entered Dec 1 to Dec 7 in the Invoice Tracker count too.
- Invoices that don't count are left out of the bucket entirely, and their due dates and payments work as now.
- Oldest-first payments skip them. To pay one, use "Pay this invoice" on it, which works as now with no reason needed,
  because the rule doesn't cover it. Paying it in the Invoice Tracker also works.
- The vendor page shows them on their own line, for example "Not counted: $10,000 on 1 invoice from before Dec 1". That
  way, our numbers can still be compared with what the vendor says (CB-4).
- This doesn't depend on the "Show old data" switch (Dec 8), which only hides or shows invoices.
