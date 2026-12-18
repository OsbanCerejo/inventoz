# Change SKU, release 1 (rename): what it does and how to deploy

Branch `feature/sku-change`. Builds release 1 of `docs/sku-change/SKU-CHANGE-PLAN.md` with the decisions SK-1 to SK-8.
**Nobody but you sees it:** Utilities → **Change SKU** appears only for the owner, and the server refuses everyone else,
other admins too. No record changes when it goes live; records change only when you change a SKU on the page.

## What it does

1. Type the old and the new SKU and click **Check**, or choose **A list** and paste two columns from Excel.
2. The page shows the product, how many records will change and where, anything that doesn't fit (the SKU says Sealed,
   the product says Unsealed), and the typed notes that change. This is the real change, made and taken back.
3. **First:** approve the waiting orders with the old SKU (counted for you), change the SKU on the listings (listed for
   you), print the new labels (one for each piece in stock). Tick "All three are done" and say why it changes.
4. **Change SKU.** Everything changes in one step, or nothing does. Then Inventoz searches the whole database for the
   old SKU and shows the result. Put the new labels on right away: old ones stop scanning (SK-2).

**Past changes**, at the bottom, is the private record (SK-1): the only place that still knows an old SKU. **Check** there
searches the whole database again.

In a list, two SKUs that swap and SKUs that move along (`A` → `B`, `B` → `C`) are done together, at most 8 in one go. A
line that can't be done says why, and doesn't stop the others.

**Refused, with the reason:** the new SKU is already a product, or was one before and still has records (that is a
merge: release 2); it is another product's UPC or alternative SKU; it has a form the scanners don't read; the product is
linked in Listing Management (release 3); the old SKU is a short number or only a few letters, which can't be told apart
from the numbers of orders, invoices and stickers. In the backup of December 17 that last one is a single product, whose
SKU is one letter.

**While others are working:** the change never makes anyone's work fail. If someone is closing a package or saving
something with this product at that moment, it lets go, tries again by itself, and after a few tries says "Someone is
working on this product right now". Nothing is changed then.

**Afterwards, by itself:** rows that still arrive with the old SKU (an old label scanned, a late order file) get the new
one after 1 minute, after 15 minutes and every night at 1:45 AM New York time. Stickers of packages still being packed
change once the package is packed. Stock is never touched.

**To undo a change,** change the SKU back on the same page. A product can always go back to the SKU it had, also when that
SKU has an unusual form. What people typed or scanned in small letters comes back in the product's own capitals.

**What stays:** a picture's web address that contains the old SKU; the notes of old Invoice Tracker payments, which are
locked (none names a SKU in the backup of December 17).

## What else changes for people

- **A product page whose SKU doesn't exist** says "No product has this SKU." It stayed empty before.
- **After Edit Product,** the product page reads the product again instead of showing what the edit page handed over.
- **Saving details or listings of a SKU that no product has** is refused. Before, it made a loose row. This stops a page
  left open during a change from bringing the old SKU back.
- **The HBA website** takes products that are no longer in its catalogue out of a customer's cart, with a note. Before,
  the whole order was refused at the end.

Everything else stays as it was, including the SKU Merge page (it goes in release 2).

## The database change

`20261218_skuchange_010_tables.js` (one migration):

| What | How |
| --- | --- |
| `skuChanges` (new) | one row per change: old SKU, new SKU, who, when, why, the product as it was, how many records |
| `purchasingEvents_no_update` (replaced) | the lock on Purchasing's history stays. It opens only for the connection of a SKU change that is running, and only for the four columns that can hold the SKU. Every other edit, and every delete, is still refused |

No existing row changes. Undo (`down`) puts the old lock back and drops `skuChanges`; it refuses once a SKU was changed.

## Listing Management: one permission

Inventoz has to see which products Listing Management knows, because a linked SKU that disappears would set its live
listing to 0. It reads one table there, `listing_mgmt.managed_products`, and writes nothing. If it can't read it, the
page says so and changes nothing.

1. After the deploy, open Utilities → Change SKU, type any SKU and a new one, and click Check. If no message about
   Listing Management appears, Inventoz's account can read it already and you are done.
2. Otherwise, find the name of Inventoz's database user: Easypanel → the Inventoz backend → Environment →
   `DB_USERNAME`. Then, in Workbench as the master user (put the name in place of `INVENTOZ_USER`):

   ```sql
   GRANT SELECT ON listing_mgmt.managed_products TO 'INVENTOZ_USER'@'%';
   ```

   To take it back: `REVOKE SELECT ON listing_mgmt.managed_products FROM 'INVENTOZ_USER'@'%';`

## Before you deploy

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-sku-change-<date>`), and wait until
   it is Available.
2. **Look** (read only):

   ```sql
   SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'inventory' AND TABLE_NAME = 'skuchanges';
   SELECT name FROM inventory.SequelizeMeta ORDER BY name DESC LIMIT 3;
   ```

   Expected: no rows; the newest migration is a `20261217` one.
3. Pick a quiet moment: between the backend deploy and the restart after the database change (2 to 3 minutes),
   Purchasing, Operating Expenses and Returns answer "being updated", as with every database change.

## Deploy (about 15 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261218_skuchange_010_tables.js`.
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current` and `Access rules: every route has a rule.`
5. **Frontend**: deploy, then reload the site with Ctrl+F5.

## First use

1. The Listing Management check above.
2. Change one SKU that sells little. Compare its product page, its history in the Audit Log and its TikTok analytics
   before and after: the same figures, with the new SKU.
3. Scan its new label at a scan station.
4. Then do the rest, a few at a time.

Keep a copy of **Past changes** outside Inventoz now and then: if a database backup is ever restored, the changes made
after it have to be made again.

## If something goes wrong

- **A change is refused or fails:** nothing was changed. The message says why; tell me if it isn't clear.
- **The search afterwards still finds the old SKU:** the page shows the table and the number of rows. Tell me what it says.
- **A wrong change:** change the SKU back on the same page.
- **Stop the nightly tidy-up:** set `SKU_CHANGE_FOLLOW_UP_CRON=off` on the backend and restart.
- **Going back to the version before:** redeploy it for the backend and the frontend. The new table and the lock stay and
  do no harm: without a running change the lock refuses everything, as before.

## Test results (run on Dec 18, 2026, on this branch)

| Check | Result |
| --- | --- |
| Backend tests (all) | **821 of 821 pass** (774 before + 47 new) |
| Browser tests (all) | **192 of 192 pass** (188 before + 4 new) |
| Every place at once | a SKU put in every place of the list: after the change the whole test database, as text, is the same except for the SKU, dates included; changed back, it is identical to before. The same for two SKUs that swap |
| **Rehearsal on the backup of December 17** (a private copy, deleted afterwards) | 19 SKUs, the busiest ones included: 16,322 records changed, nothing left, every preview equal to its result. Every row of all tables compared (1,257,413): only the SKU differs, plus the number counters of 13 brands. Changed back: identical to the start, every row. Two busy SKUs swapped and swapped back: identical too |
| Time, on that copy | preview 2 seconds, change 2 seconds, search afterwards 3 seconds, on this computer. Two SKUs that swap: 6 seconds. Expect it to be slower on the server |
| Working at the same time | a package closed during a change or a preview: the packer's work goes through, the stock is right, and the change follows. These tests fail on the version before the review, with a database deadlock |
| Review by a second reader | 7 findings; 6 fixed, each with a test where the code changed. The seventh: an old admin address that imports eBay orders (`/ebayOrders/sync`) would store old orders under the old SKU again. No screen uses it and it last wrote something in August 2025, so it stays as it is |
| TypeScript check | 88 errors, the same number as before; none in the new files |
| Lint | the new screens are clean |

Not tested: the check with the real Listing Management database (only with a stand-in, so do step 1 of "Listing
Management: one permission"), label printing on a real printer, and the change under MySQL 8.4.8 (tested on 8.0.46).
