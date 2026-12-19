# Corrections: quantity and price (Dec 19, 2026)

The owner, Dec 19: "in the corrections part of purchasing, i can only correct the sku but not the quantity or pricing. i
need that to be an option too." The design below was shown first and approved the same day ("Yes, build it"). It extends
Release 5.3 ([RELEASE-5.3.md](RELEASE-5.3.md)); SC-1 to SC-6 stay as they are: admins only, its own area, a reason every
time, undone by correcting back.

No migration. No new permission, route, table or setting.

## What an admin can change

One **Correct** button per line replaces "Correct SKU". Any of: the **SKU**, the **quantity on the invoice**, the
**quantity received**, the **unit price**. **Check what changes** shows the result first (the server does the correction
and rolls it back), then a reason and **Correct**.

| Changed | What follows |
|---|---|
| Quantity received | Stock (by the difference), the stock-in record, the price history's quantity, the average cost |
| Quantity on the invoice | What the items add up to, and so what is owed (see Money) |
| Unit price | The price history, the average cost, what the items add up to. No stock |
| SKU | As in Release 5.3 |

Two kinds of mistake:

- **Typed wrong.** The bill says 10 and 10 came, but 100 was entered and received: both quantities become 10.
- **Counted wrong.** The bill says 10 and 8 came, but 10 was received: only the quantity received becomes 8. The bill is
  still owed for 10 until the vendor credits it.

When received and invoiced differ, a reason is chosen from Receiving's own list, and the line appears with Receiving's
differences.

## Rules

- **Stock moves only by the difference.** 100 received, corrected to 90: 10 come off today's stock. What was sold since
  still counts. A product may go below zero only after the admin ticks that they understand (SC-4).
- **Not twice.** If the stock of the product was changed by hand since the line was received, the panel lists those
  changes. Unticking **Change the stock** corrects everything except the stock.
- **Payments and credits never move.**
  - *Not paid in full:* what is owed follows the new total. Refused when the new total is below what was already paid on it
    (move or cancel a payment first), as with Edit invoice.
  - *Paid in full:* it stays paid. The difference is recorded as kept out of what is owed (decision R2-5; it can be undone on
    the invoice's page). When the total goes up, the admin can tick that the difference is owed. When it goes down and the
    vendor owes it back, it is recorded as a vendor credit, as always.
  - *With a typed bill total (Release 5.2):* the bill decides what is owed, so nothing owed changes. Only how the items
    compare with the bill does: the "totals don't match" alert may open or close.
  - *Already asking about a changed total* (items added later): the question stays open and asks about the new total.
- **The credit-limit rule runs after it**, as after any change of what is owed. The preview names the vendor's other
  invoices whose due dates move.
- **Two lines that couldn't be told apart are refused:** a correction that would give two lines of one invoice the same
  SKU, price and kind. (This now holds for a correction of the SKU too.)
- **A line not received yet** (on an invoice with something received): its SKU, invoiced quantity and price can change. If it
  was counted and the invoiced quantity changes, it is counted again, as after Edit invoice. What was received is typed in
  Receiving, not here.
- **Two lines of the bill behind one receiving line** (11 such lines in the Dec 17 data): the difference goes on the last
  one; neither can become 0.
- **Received 0** switches the price history row off and leaves the stock-in record at 0; correcting it again brings both
  back. A line whose receipt was 0 gets the records of a receipt when its quantity is corrected upwards.
- **Not included:** removing a whole line. An invoice with nothing received yet is changed with Edit invoice.

Also good to know: Whatnot and TikTok profit and the price scanner use a product's current average cost, so a corrected cost
shows in past figures too. Returns keep the unit cost saved when they were decided.

## Where it is

- `backend/modules/purchasing/corrections/CorrectionService.js`: the correction, in one transaction. Lock order: vendor →
  invoice → lines → products.
- `backend/modules/purchasing/corrections/invoiceMoney.js`: what follows for what is owed, only through the ledger's own
  commands (`syncInvoiceTotal`, `keepTotalDifference`).
- `backend/modules/purchasing/ledger/openLines.js`: the vendor's open amounts before and after (taken out of
  `agreementEdit.js`, which uses it too).
- `frontend/inventory-helper/src/purchasing/corrections/CorrectLineDrawer.tsx` (was `CorrectSkuDrawer.tsx`), `words.ts`.
- History: the Purchasing event is `correction.line_corrected` (`correction.sku_corrected` when only the SKU changed, as
  before) and the activity log type stays `purchasing_correction`; both hold before and after of every value.
- Tests: `backend/test/purchasing/corrections/quantity-price.test.js`, `corrections.test.js`,
  `e2e/corrections.e2e.test.js`, `frontend/inventory-helper/test/purchasing/corrections.test.ts`.

## Going live

1. Deploy the backend, then the frontend right after it. This change has no migration and no switch: Corrections is already
   on for admins. Between the two deploys the old screen keeps working for a SKU.
2. If the Change SKU release (`76bb67d`) was not deployed before, it goes out with this one and its migration
   `20261218_skuchange_010_tables.js` has to be applied (see `docs/sku-change/GO-LIVE.md`). Until it is, all of
   Purchasing answers that a database change is missing.
3. Check: Purchasing → Corrections → an invoice → **Correct** → change a price by one cent → **Check what changes** →
   **Cancel**. Nothing is kept.

Undo: deploy the version before it. Corrections already made stay. The older screen lists only corrections of a SKU alone;
the others are still in the history.

## Checked on Dec 19, 2026

| Check | Result |
| --- | --- |
| Backend tests (all) | 853 of 853 pass |
| Browser tests (all) | 195 of 195 pass (192 before + 3 new) |
| Frontend unit tests (Purchasing) | 48 of 48 pass; no new TypeScript or lint message |
| Rehearsal on the local copy of the Dec 17 backup | 695 previews on 52 received invoices of every kind (paid, part paid, unpaid, with and without a typed bill total): stock, average cost, items total and amount owed all equal to figures worked out apart from the app; no record changed. 112 real corrections, each line corrected back: every record, stock, average cost and amount owed as before; the ledger's own checks pass before and after. The slowest preview took 63 ms |

Not rehearsed on that copy: a vendor whose other invoices' due dates move (covered by a test with invented data).
