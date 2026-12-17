# Paying for shipping (Dec 16, 2026)

The owner asked how to record a payment for the shipping of an invoice. Shipping is often done by someone other than the
invoice's vendor (a driver paid by Zelle or cash, a shipping company), and sometimes it is on the vendor's own bill. Both
are built. Migration: `20261216_purchasing_160_shipping_payments` (two new tables, nothing existing changes).

On Dec 17 the shippers' invoices got a section of their own: see "The Shipping section". Migration:
`20261217_purchasing_170_shipping_invoices` (one new table, filled from the links there are).

## Shipping by someone else: "Add shipping"

On the invoice's page. Who shipped it (someone on file, or a new name), the amount, paid already (day and method) or to
pay later (a day, optional), a note, and other invoices the same trip was for.

- It becomes a small bill of its own under the shipper: an invoice with no items, numbered `SHIP-<invoice number>`
  (`-2`, `-3`… for the next ones of the same shipper). A new name becomes a vendor, category Service provider.
- So what is owed to a shipper, its history, its due dates and the Overview work like everywhere in Purchasing. What is
  owed to the goods vendor, and its credit limit, never change.
- `invoiceShippingShares` says how much of the bill is for which invoice. The parts always add up to the bill. The form
  divides evenly in whole dollars ($125 over two: $63 and $62); each part can be typed.
- Pay later without a day: the shipper's own payment terms decide when they count from the invoice date; otherwise it is
  due the same day, so it shows as money to pay.
- One save, all or nothing: the vendor, the bill, the parts and the payment.
- Permissions: edit invoices; also record payments when it is paid already, and add vendors for a new name.

**Remove** (with a reason) cancels the payment made for it and archives the bill. It is refused while that payment also
pays something else. There is no edit: remove it and add it again. Editing the bill itself is refused, here and in the
Invoice Tracker.

A shipper's bill is never in Receiving or in the Goods filters.

## The Shipping section (Dec 17)

The owner: shippers' invoices must not be among the regular invoices, and can be linked to the invoices they shipped,
optionally, as a vendor often ships itself and charges it on its own invoice.

- **A tab "Shipping"** after Invoices: the shippers' invoices with the invoices each one shipped, what is owed (Open, Due
  now, Next 7 days, Later), "New shipping invoice" and "Record payment" (one payment for several trips). It is part of the
  Invoices area: the same setting and permissions, no switch of its own.
- **Apart from the vendors' invoices.** They are in neither the Invoices tab, its boxes and its Restore list, nor the old
  Invoice Tracker's list. A link to one under Invoices opens it in Shipping.
- **The Overview's** totals, chart and vendor table are the vendors' invoices only. What is owed to shippers is in a box of
  its own, "Shipping to pay". "Paid" leaves out what went to shippers. The credit limit of a vendor that also ships for us
  still covers everything owed to it.
- **Payments, Vendors and Reports** still include shippers: the aging report, the statements and the exports cover
  everything that is owed.
- **The number** is the shipper's own when there is one (the same number twice for one shipper is refused, as for any
  invoice). Without one it is `SHIP-<invoice number>`, or `SHIP-<day>` when it isn't linked.
- **Linking is optional** and can be changed at any time: none, one or several invoices, in parts that add up to the whole
  amount. From the shipping invoice ("Link invoices") or from a vendor's invoice ("Link a shipping invoice"). It never
  changes what is owed. Each change is in the history of the invoices it touched (`invoice.shipping_added`,
  `_changed`, `_unlinked`). Saving over someone else's change is refused (`links_changed`).
- **Shipping charged on the vendor's own invoice** is not here: it is part of that invoice, owed to that vendor.

`invoiceShippingBills` says which invoices are shippers', linked or not; before it, an invoice was a shipper's because it was
linked. Every invoice that had a link was put in it by the migration.

## Shipping on the vendor's own bill: "Pay shipping"

Typed in the invoice's Shipping box, as before. The invoice's page then shows Goods and Shipping apart (amount, paid,
open). "Pay shipping" records a payment for the shipping, or part of it, never more than is open of it.

- The payment is an ordinary one, marked in `invoiceShippingPayments`. It always stays on this invoice, also for a vendor
  whose money otherwise goes onto the oldest invoices (rule CB-7).
- Any other payment pays the goods first and reaches the shipping once the goods are paid. Paying the whole invoice pays
  both (`splitOf` in `backend/modules/purchasing/shared/shipping.js`).
- Moving part of such a payment to another invoice: what stays still pays the shipping, what moves pays the other invoice.

## Where

| What | File |
| --- | --- |
| Add, link, remove, who shipped before | `backend/modules/purchasing/invoices/shippingBills.js` |
| Pay shipping | `payInvoiceShipping` in `backend/modules/purchasing/ledger/ledgerService.js` |
| Reads | `backend/modules/purchasing/shared/shipping.js`, `shippingOf` in `ledger/queries.js` |
| Screens | `frontend/inventory-helper/src/purchasing/ledger/shipping/` |
| Tests | `backend/test/purchasing/invoices/shipping-payments.test.js`, `frontend/.../test/purchasing/shippingSplit.test.ts`, `e2e/shipping.e2e.test.js` |

## Rehearsal on the nightly backup of Dec 17, 2026 (local copy)

- The copy matched the file: 134 tables, 1,257,411 rows. Migration 160 was the only one pending. It added its two
  tables and changed no other row; its `down` worked while unused and refused once used.
- 1,607 reads (456 invoices, 65 vendors, 404 payments, the lists, reports, exports and the Invoice Tracker) gave the same
  figures with the version in production (`daed141`), before and after the migration, and with this version. Only the new
  fields were added. 13 of 13 checks pass.
- On real invoices: a driver paid by Zelle, one trip over two invoices ($63 and $62), and Pay shipping. No vendor's balance
  or credit limit changed when a driver was added; after taking everything back, every balance was as at the start. Done
  with the credit-limit rule off (as in production that day) and on.

## Going back

The screens and the routes can be rolled back by deploying the version before: the tables are then unused, and
shippers' bills show as ordinary invoices. Migration 160's `down` refuses once anything was recorded; 170's refuses while a
shipping invoice is linked to nothing (the version before would no longer know it is one).

### Rehearsal of migration 170 (Dec 17, 2026, the same local copy with 8 made-up shippers' bills)

- It took 0.02 seconds, added its one table with the linked bills in it, and changed no other table. Its `down` worked and it
  was applied again.
- 1,638 reads: the version in production (`f80a3e2`) reads exactly the same before and after the migration, so going back is
  safe. With this version only two things differ, as meant: the Overview (what was paid to the made-up driver, and the
  driver's line in the vendor table) and the old Invoice Tracker's list (without the shippers' bills).
- On real invoices: a shipping invoice linked to nothing, then to two invoices ($63 and $62), then to one, then to none, then
  removed. The vendors' invoices and every other figure of the Overview stayed as they were. 13 of 13 checks pass.
