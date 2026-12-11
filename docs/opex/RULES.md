# Operating Expenses: how the figures are worked out

What it costs to keep the business running. This page is the reference for every number the section shows.
Decisions D-1 to D-13 and R-1 (option A) were approved by the owner on Dec 11, 2026. The code is
`backend/modules/opex/` (engine in `engine/`), the screens are `frontend/inventory-helper/src/opex/`.

## Basics

- Money is kept in whole cents. Amounts are typed as text ("1234.56") and checked as text, never through floating
  point. Spread purchases are split to the cent with nothing lost (the extra cents go to the first months).
- "Today" is Eastern time (America/New_York), so a month starts and ends at Eastern midnight.
- Payments are **worked out** from each expense's definition when a page opens; they are not stored. What is stored
  is the definition (with its changes over time), what was actually paid for a payment (amount, a different day,
  skipped, a note), budgets and the change history.
- Months before the **records start** count nothing. The owner sets it in Settings (a correction, with a reason).

## Kinds of expense

| Kind | Example | How it counts |
| --- | --- | --- |
| One-time | snacks, a repair, a bonus, a refund (negative) | on its date |
| Repeating, fixed | rent, salary, software | each payment date, at its amount |
| Repeating, variable | hourly wages, electricity | each payment date; estimated until the paid amount is entered |
| Spread over months | forklift, computers | the total split over N months; the first part on the purchase date, the others on the 1st |

Repeating schedules: every week, every 2 weeks, every month, every 3 months, every year. Monthly dates keep their
day: a payment on the 31st falls on the last day of shorter months (Feb 28, or 29 in a leap year), then the 31st
again. A yearly payment on Feb 29 falls on Feb 28 in other years.

## Status of a payment

- **Recorded**: its date has passed and its amount is known (a fixed amount, or the amount entered).
- **Estimated**: its date has passed but it is variable and nobody has entered what was paid. It counts at its
  estimate and is listed under Expenses → Waiting for amounts.
- **Upcoming**: its date is still to come (at its amount, or its estimate if variable).
- **Skipped**: marked as not paid this time. It counts nothing and never feeds an estimate.

## Estimates (variable costs)

- Methods: the average of the last 3 entered amounts (default), the last entered amount, or a fixed amount given.
  With nothing entered yet, the starting amount typed when the expense was added.
- Only amounts entered for payments dated **before** the payment being estimated are used. Something entered for a
  later date never changes an earlier estimate. Skipped payments are ignored.
- Entered amounts never change by themselves. An estimate is always labelled "estimated" with the method it used.

## Typical month (the normal cost of running the business)

As of today (or, for an ended month, as of its last day):

1. Fixed repeating: each expense's amount × payments a year ÷ 12 (weekly × 52, every 2 weeks × 26, monthly × 12,
   quarterly × 4, yearly × 1), rounded once per expense.
2. Variable repeating: each one's current estimate, the same way.
3. Spread purchases: their part for that month.
4. **Usual one-time spending** (R-1 option A): one-time expenses and credits of the last 12 **complete** months,
   never before the records start (fewer months if there are fewer), divided by the number of months. A month with
   no one-time spending counts as zero. One-time expenses ticked "Exclude from typical operating cost" are left out
   (their total is shown). With no complete month yet: "Not enough history" (not zero). The months used are shown.

Total = the four lines. Per day = total × 12 ÷ 365. A year at this rate = total × 12. The amount of the typical
month that ends within 12 months (contracts with an end date, spreads finishing) is shown under it.

## A month

- **Ended month**: its total, and per day = total ÷ days in the month.
- **This month**: recorded + estimated so far; still scheduled; usual one-time spending still expected; expected
  month-end. Two daily figures, never mixed: **per day so far** = (recorded + estimated so far) ÷ days elapsed
  (today included); **projected per day, whole month** = expected month-end ÷ days in the month.
- **Usual one-time spending still expected** in a month = the average × days left ÷ days in the month (all days
  for a future month, none for an ended one), less one-time expenses already entered for the days still to come
  (not the excluded ones), never below zero. So a one-off entered ahead isn't counted twice.

## Next month's forecast

Fixed repeating; variable repeating (estimated); spread purchases; one-time already entered (if any); **scheduled
and estimated** (all of those); usual one-time spending (as above); **expected total**. Commitments and the usual
one-time spending are separate lines. The next 12 months show what is scheduled (estimates included), without the
usual one-time spending; the typical month's yearly rate is shown apart from it.

## Changes and the protected past

Every change is checked against the months it affects, by comparing each month's payments before and after.

- **Normal**: changes nothing in an ended month. Example: rent goes up from next month.
- **Added to an ended month** (late entry): adding an expense whose dates are in ended months, or entering the paid
  amount of a variable payment that had none. No reason needed; marked in the history and on those months.
- **Correction**: anything else that changes an ended month (an amount, a date, a category, an end date, a
  frequency, a spread, a budget, the records start). The screen shows each affected month before and after and asks
  for a reason. Saved with the reason and the effect; the month shows "Changed after it ended".
- Delete and restore always need a reason. Deleting removes the expense from every month; restoring puts every
  payment back exactly as it was.
- "Change from a date" applies from that date on; earlier payments keep their amounts. Later planned changes keep
  their own values, except a field that matched the old value, which follows the new one.
- A payment moved to another day counts in that day's month and keeps the amount rules of its scheduled date.
  Moving a payment onto a day that already has one keeps both.
- Ending an expense removes payments after the end date and planned changes after it; restarting adds a new period.
- Spread changes from a month keep the months before it and spread what is left over the months left.
- The history is append-only (the database refuses updates and deletes of it). Every save carries a request id,
  so a double click or a retry saves once; two people saving the same expense at once: the second is told to reload.

## Budgets

- An overall monthly budget and one per category. Set for one month only, or from a month on (carried forward until
  changed). "No budget from this month on" removes it from then.
- Spent = recorded + estimated so far. Projected: overall = expected month-end (usual one-time spending included);
  a category = what is scheduled for it (the usual one-time spending is not split by category).
- Changing an ended month's budget is a correction.

## Needs attention

Amounts to fill in; budgets projected at 90% or more (adjustable) and over; payments in the next 7 days; quarterly
and yearly renewals in the next 30 days; a repeating cost that went up 10% or more; a category 25% above its 3-month
average; a spread purchase's last month. Each can be turned off or adjusted in Settings. Hiding one hides it until
its numbers change.

## Access

Three levels: owner (one person), can edit, can view. Only the owner gives or removes access and changes the records
start. Being an Inventoz admin gives nothing here. Until an owner is set up, nobody can open the section. The menu
link shows only for people with access; the server checks every request.

## Not in this version

Bank feeds, CSV import, integrations, payroll, accounting, marketplace or purchasing data, background jobs,
approvals, receipts and exports. The old Operations Cost page (`/operations-cost`) is separate and unchanged; its
data is not moved.
