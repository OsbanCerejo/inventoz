# Paying for shipping (Dec 16, 2026)

The owner asked how to record a payment for the shipping of an invoice. Shipping is often done by someone other than the
invoice's vendor (a driver paid by Zelle or cash, a shipping company), and sometimes it is on the vendor's own bill. Both
are built. Migration: `20261216_purchasing_160_shipping_payments` (two new tables, nothing existing changes).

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

A shipper's bill is never in Receiving or in the Goods filters. The invoice list says "Shipping for 123".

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
| Add, remove, who shipped before | `backend/modules/purchasing/invoices/shippingBills.js` |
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

The screens and the routes can be rolled back by deploying the version before: the two tables are then unused, and
shippers' bills show as ordinary invoices. The migration's `down` refuses once anything was recorded.
