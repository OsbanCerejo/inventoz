# Release 5.3: Corrections, fix a line entered under the wrong SKU

Status: **LIVE Dec 9** (`production` = `93f687c`; Corrections turned on for admins the same day; the rehearsal on the
latest backup was skipped by the owner's choice). Built Dec 9 on `purchasing/sku-corrections`. All decisions
made (SC-1 to SC-6). The owner asked for it on Dec 9 ("plan the button") and said "Yes, start building". It goes live
through the usual gates (full suite, rehearsal on the latest backup, the owner's deploy): see
`DEPLOYMENT-RELEASE-5.3.md`.

## The problem, in plain words

An invoice line was entered under the wrong SKU: 10 × RED-MUG at $5, when the item was really BLUE-MUG. Quantity
and price are right.

- **Caught before any line of the invoice is received:** Edit invoice, change the SKU, save. Nothing else to do.
- **Caught after that line was received:** the system already added 10 to RED-MUG's stock (the shelf has 10
  BLUE-MUG), recalculated RED-MUG's average cost with the $5, and recorded the $5 in RED-MUG's vendor price history.
  The invoice's lines are locked once anything is received (decision R4-4), so there is no way to correct it on
  screen. Today it takes a database script (Dec 1).
- **Caught after other lines were received, but not this one:** the lines are locked too, so the SKU can't be changed
  even though no stock moved.

## What we will build

A new section **Purchasing → Corrections**, shown to admins only (SC-1, SC-2); the server refuses everyone else. It is not on
the invoice page and not on every invoice.

1. **Find the invoice:** vendor and invoice number.
2. **Its lines:** SKU, product name, price, quantity on the invoice and received, whether each line is received, and
   what it put into stock.
3. **Correct SKU** on a line: choose the right SKU (an existing product), type a reason, and see what will change
   before confirming:
   > RED-MUG stock 25 → 15, average cost $4.80 → $4.70
   > BLUE-MUG stock 3 → 13, average cost $6.00 → $5.54
   > Invoice 001's line, its receiving line, the stock-in record and the price history move to BLUE-MUG.
4. **Recent corrections:** who, when, which invoice, from which SKU to which, how many units, and why.

One correction, in one step that either completes fully or changes nothing:

| Record | What changes |
| --- | --- |
| The invoice line | its SKU, and its name (built from the product, as the Invoice Tracker builds it) |
| The receiving line | its SKU and name (its count, receipt and who received it stay) |
| The stock-in record (`Inbounds`, key `INVTRACK-<invoice>-<line>`) | its SKU |
| The vendor price history row for that receipt | its SKU; both products' average cost recalculated |
| Stock | only if the receipt added stock: the wrong product down, the right one up, by the units received |
| History | a new activity log row and a Purchasing event with before, after, who and why; the old rows stay |

Not changed: the invoice's total, bill total, payments, credits, the receipt itself, or the invoice number.

## Decisions

| ID | Question | Decision |
| --- | --- | --- |
| SC-1 | Where does it sit? | **Its own section in Purchasing ("Corrections"),** not a button on every invoice and not visible to everyone (owner, Dec 9) |
| SC-2 | Who can see and use it? | **Admins only** (owner, Dec 9). No permission is added to the roles list, so it can't be given to a role by mistake; opening it to a role later is a small code change. The section also has its own on/off switch in Purchasing Settings, like the other areas |
| SC-3 | Which lines can be corrected? | **Both kinds** (owner, Dec 9): received lines (records and stock move), and lines not received yet on an invoice whose lines are locked because another line was received (only the SKU changes; the line is then received as usual). Lines of an invoice with nothing received are still corrected with Edit invoice |
| SC-4 | The wrong product no longer has that much stock (RED-MUG shows 4, the correction takes 10)? | **Allow, with a warning** (owner, Dec 9). The preview says "RED-MUG will show −6: 6 more were sold than you have. Count RED-MUG after this." and the admin confirms it. The right product gets its full quantity at once. Inventoz already lets sales take stock below zero, so a negative figure is nothing new |
| SC-5 | Invoices entered before Dec 8 (from the Invoice Tracker)? | **Yes, include them** (owner, Dec 9). Same records, same correction; the Dec 1 case was one. Corrections finds them even while old data is hidden in Purchasing (Release 5.1's switch), since it is admins only and its job is fixing mistakes |
| SC-6 | Reason and undo | **Correct it back** (owner, Dec 9). Every correction needs a reason (5 to 500 characters). A wrong correction is undone by correcting the same line again, to the original SKU or straight to the right one, with the same preview, stock warning and reason. No separate Undo button. Every correction stays in the list |

## Defaults (unless the owner says otherwise)

- The right SKU must already exist and be active. Creating products stays where it is.
- Record-only invoices, and items added later whose stock wasn't added yet, move their records but no stock.
- A line received short (8 of 10) moves what was received (8).
- If the right SKU is already on the same invoice, the corrected line stays a separate line ("line 1 of 2").
- Each correction is one line. Correcting several lines is several corrections.
- The Invoice Tracker, Inbound, Price List and product screens show the corrected SKU without any change of their
  own, because they read the same records.

## Rules chosen while building (Dec 9)

- **Admins only, three ways:** the route refuses anyone without the admin role; the area's switch refuses anyone who
  isn't an admin even if its stored audience were changed; and Settings (screen and server) refuses any audience but
  "Admins only" for this area.
- **Receiving must be done in Purchasing** (its opening step has run, as in production since Dec 8); before that a
  correction is refused.
- **Which invoice items are behind a receiving line:** the items with the same SKU, price and kind (on the invoice, or
  added later), whose quantities add up to the line's. A line is refused, with the reason on the line, rather than
  guessed when:
  - another receiving line has the same SKU, price and kind (`line_ambiguous`);
  - the items don't add up to the line (`lines_disagree`);
  - it is an Invoice Tracker line (from before Purchasing recorded it) on an invoice that was reopened and is now
    record-only, so whether its stock was added can't be told (`stock_unknown`).
  These need a fix in the database. The rehearsal counts them on the real backup.
- **What a line put into stock:** for a line received in Purchasing, what its receipt recorded (plus stock added later
  for items found later); for an older Invoice Tracker line, the received quantity unless the invoice is record-only.
- **The preview runs the very same correction and rolls it back,** so what it shows is exactly what happens; it keeps
  nothing (no log row, no event, no request record). The stock and average cost it shows are what the products'
  pages show (the saved figures), before and after.
- **The line's name follows the product.** The Invoice Tracker always builds a line's name from its product (brand,
  name, size), so after a correction the name is built from the right product.
- **Safe to retry:** each correction carries a request key; sent twice (a lost answer, a double click), it is done once.
  A line changed since the page was opened is refused ("reload the page").
- **The invoice's save stamp moves,** so a form still open on that invoice is told to reload instead of saving old
  lines.
- **Finding invoices:** by invoice number (part of it is enough), optionally with the vendor; the 25 newest matches;
  archived invoices are left out. **Recent corrections:** the 50 newest, on the Corrections page and per invoice.
- **History:** each correction writes one activity log row (type `purchasing_correction`) and one Purchasing event
  (`correction.sku_corrected`) with the reason, who, before and after; nothing is deleted.

## Building it

| Step | What | Status |
| --- | --- | --- |
| 1 | Backend: the correction service (one transaction; the invoice, then its lines, then both products locked in SKU order), its routes (admins only), the area's switch (migration 130, off), a preview that runs the correction and rolls it back | **Done Dec 9** (`backend/modules/purchasing/corrections/`) |
| 2 | Screen: the Corrections section (find, lines, Correct SKU panel with preview and the stock warning, recent corrections); Settings keeps its audience at admins only | **Done Dec 9** (`frontend/inventory-helper/src/purchasing/corrections/`) |
| 3 | Tests: server 16 (every case above, including a correction and its undo returning every row to where it was, and nothing changing when it is refused), screen words 6, browser 6 | **Done Dec 9** |
| 4 | Rehearsal on the latest backup: every read the same before and after; a survey of every received invoice; one correction on the copy, checked record by record; then undone | Kit ready (`Downloads\inventoz-claude-handover\release5.3-rehearsal`), tried on a made-up copy (7 of 7); **skipped on the real backup** (owner, Dec 9) |
| 5 | The owner's deploy, then the section switched on for admins | **Done Dec 9** (`production` = `93f687c`, on for admins) |
