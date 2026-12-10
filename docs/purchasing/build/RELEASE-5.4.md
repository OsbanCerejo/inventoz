# Release 5.4: three small additions (Dec 10 2026)

Status: **built Dec 10 on `purchasing/small-additions`, brought up to `production` `0b5d4fa` (the Tweaks session's
Price List commits; no file in common) and tested again on the combined code; not deployed.**

The owner asked on Dec 10 for three changes in Purchasing:

1. **Receiving: verify every line at once.** "Verify all not counted" already did this, but it only appeared after
   *Start receiving*, as a small outlined button, so it was easy to miss. The owner chose to keep how it works and make
   it easy to find:
   - Before *Start receiving*, the Lines box shows the button greyed out, with the note "Press Start receiving above
     first. Then count each line, or use Verify all to count every line at its invoiced quantity in one click."
   - After *Start receiving*, while nothing is counted, **Verify all not counted** is the main (filled) button. Once
     lines are counted, **Receive counted** becomes the main button, as before.
   - The Lines box says: "If every line matches the invoice, Verify all counts them all in one click."
   - The rule is unchanged (R5-4): lines already counted keep their count and reason. The button's name is unchanged,
     so the staff guide's receiving clip still matches.
2. **Invoice files: a "Packing slip" kind.** The Files box on an invoice now offers *Invoice file*, *Payment proof*
   and **Packing slip**.
   - A packing slip is kept in Purchasing only. The Invoice Tracker keeps showing only the invoice file and payment
     proofs (`invoices/invoiceFiles.js` is unchanged), so a packing slip never replaces the Tracker's invoice file.
   - Its sensitivity is **normal** (`documents/documentService.js`), like a contract or a price list: a packing slip
     lists goods, not money. The Files box itself still needs the financial-documents permission, as before.
   - Removing one says "removed from this invoice" without mentioning the Invoice Tracker.
3. **Payments: a "Bank transfer" method.** The Method list (Pay this invoice, Record payment, refunds, Mark paid) has
   **Bank transfer**, after Wire. It is stored as `bank_transfer`.
   - Payments keep their method in `vendorTransactions.method`, which a database rule (`vt_method`, migration 020)
     limits to the known methods. **Migration 140** (`20261210_purchasing_140_bank_transfer_method.js`) widens that
     rule by one value. No row changes; every existing payment already fits.
   - Its down step refuses while any payment is recorded as Bank transfer.
   - Vendor profiles' "preferred payment method" list is a separate list and is unchanged.

## Checks run (Dec 10, local test MySQL)

| Check | Result |
| --- | --- |
| New server tests: bank transfer (3, including migration 140 down and up on MySQL), packing slip (1) | Pass |
| Full backend suite | 492/492 |
| Browser tests: release4 (files), release5 (receiving), purchasing-ledger (payments) | 26/26 |
| Full browser suite | 120/120 |
| Screen unit tests (`npm run test:purchasing`) | 25/25 |
| Type check | 88 older errors outside Purchasing, none in Purchasing |
| Purchasing lint | 2 older warnings, unchanged |
| **Again on top of `production` `0b5d4fa`** (Price List commits included): full backend suite | 498/498 |
| Same: full browser suite | 121/121 |
| Same: screen unit tests, Purchasing and Price List | 25/25 and 24/24 |
| Same: type check | 88 older errors, none in Purchasing or Price List |

## Deploy (owner)

The same shape as Release 5.3: one migration, backend first.

1. **Snapshot (advised):** RDS snapshot `inventoz-before-release5-4-2026-12-10`.
2. **Put the code on `production`** with the commands Claude gives (fetch first: other sessions push there too).
3. **Deploy the backend.** Logs: `Schema guard: schema NOT current: N pending migration(s): ...`. The list must be
   `20261210_purchasing_140_bank_transfer_method.js` (this release), plus
   `20261210_pricelist_040_sales_summary_month_index.js` only if the Price List speed change (`0b5d4fa`, Tweaks
   session) has not been migrated yet. So **1 or 2**, and no other names. Anything else: stop and ask. Purchasing says
   it is being updated until step 5; the Invoice Tracker keeps working.
4. **Apply the database change** in the backend Console: `npx sequelize-cli db:migrate:status` (the `down` lines are
   exactly the files from step 3), then `npm run migrate`, then the status again (all `up`). On an error, don't run it
   again: copy the error lines and ask.
5. **Restart the backend.** Logs: `Schema guard: schema current`.
6. **Deploy the frontend**, then reload the site with Ctrl+F5.
7. **Look, don't change anything:**
   - an invoice's Files box → Add file → Kind lists **Packing slip**;
   - Pay this invoice → Method lists **Bank transfer**;
   - an invoice not yet started in Receiving shows the greyed **Verify all not counted** button and the note.

## Rollback

| Situation | Action |
| --- | --- |
| A screen problem | `git revert` this release's commit and push it to `production` the normal way (no force: other sessions' work stays), then deploy backend and frontend. Don't undo the migration: the wider rule is harmless to the old code |
| Migration failure | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask |
| Undo the migration too | Only if no payment uses Bank transfer (the down step refuses otherwise): `npx sequelize-cli db:migrate:undo --name 20261210_purchasing_140_bank_transfer_method.js` |

About 30 days after the deploy, if all is well: delete the snapshot.
