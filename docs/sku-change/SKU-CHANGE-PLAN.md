# Change a SKU everywhere: plan

Status, December 18, 2026: all eight decisions (SK-1 to SK-8, section 8) are made. Release 1 (rename) is built and not
deployed yet: see `GO-LIVE.md`. Releases 2 and 3 are not started.

Checked against production code `c2c4c3a`, the production backup of December 17 (table definitions, counts and where
SKUs appear) and the Listing Management app (`bab9180`).

## 1. What it is for

SKU `ABC` is wrong and must be `ADC`. After the change, Inventoz shows `ADC` everywhere: stock, inbounds, invoices,
sales, scans, analytics, history. Someone who doesn't know about the change finds no sign of `ABC`. It looks like the
product was always `ADC`.

There are two cases:

| Case | Example | What happens |
| --- | --- | --- |
| **Rename** | `DIO-FR-US-00012` should be `DIO-FR-SE-00012`, and no product has that SKU yet | The product and all its records take the new SKU |
| **Merge** | The same perfume was added twice, as `DIO-FR-US-00012` and `DIO-FR-US-00047` | All records of the first move to the second, the stock is added together, and the first disappears |

You don't choose the case. Inventoz looks at the new SKU and tells you which one it is.

**How many:** 16,541 active products. 304 groups (670 products) share both UPC and condition, so those are likely
merges.

## 2. What was found

### 2.1 Where a SKU is stored

Every text column of all 134 tables was scanned. 27 tables hold a SKU today, and 4 more can (price list links, returns
and invoice shipment lines). It appears in five forms:

| Form | Where | About how many |
| --- | --- | --- |
| **The SKU itself** | Product, details, listings, fragrance notes, inbounds, invoice lines, receiving lines, vendor prices, TikTok and Whatnot scans, TikTok sales units, old Whatnot log, eBay orders, marketplace sales, Sales Tracker, sales orders, HBA orders and visits, stock updates, monthly sales summary | 510,000 |
| **Inside a longer code** | Manual stock-in numbers (`ABC-12-3-2026-1`), old Sales Tracker numbers, and copies of them in vendor prices and history | 9,500 |
| **Inside a sentence** | "Linked product ABC to item #AUC1-45." | 120,000 |
| **Scanned codes and stickers** | What the scanner read when someone scanned a SKU label; TikTok stickers that are a SKU | 39,000 |
| **Inside saved history** | Before and after details in the activity log, stock-update answers, HBA carts, Purchasing history | 133,000 |

A typical product has 11 rows. The busiest has 2,733.

### 2.2 Why changing the SKU in the tables is not enough

Seven things would bring `ABC` back, or break something, after the change:

1. **Listing Management (TikTok and Walmart) would set the listing to 0.** It checks Inventoz every 10 seconds. If
   `ABC` is gone, it treats the product as missing and writes quantity 0 to the live listing. It doesn't raise it again
   by itself. Open orders for `ABC` could no longer be approved.
2. **Old labels.** The printed label's barcode is the SKU, not the UPC. Scanned on TikTok or Whatnot, an old label
   answers "No product found", and the failed scan saves `ABC` again.
3. **eBay and Walmart orders** arrive with the SKU that is on the listing. Orders for `ABC` would be listed as missing,
   and **their stock would not be deducted**.
4. **TikTok order files** carry the listing's SKU and would save `ABC` again.
5. **The nightly sales summary** adds and updates rows but never deletes. One forgotten row brings `ABC` back.
6. **HBA customers' carts** live in their browsers. A cart with `ABC` makes the whole order fail.
7. **Purchasing's history is locked by the database**, so `ABC` would stay in it.

### 2.3 The SKU Merge page we have

It moves 19 kinds of records, but it is far from "nobody can tell". It leaves `ABC` in the history, scan messages,
scanned codes, stickers, stock-in numbers, TikTok sales units, price list links, returns and Purchasing history. The
old product stays, with 0 stock. From reading its code, it also:
- can't rename to a new SKU;
- doesn't recalculate the average cost;
- moves the product up the Daily Checklist, because its old TikTok sales look like this week's;
- **would wipe a product's stock, details, listings and fragrance notes if the two SKUs differ only in capital
  letters** (`abc` into `ABC`), because the database treats them as the same product.

## 3. How it will work

Screen: **Change SKU** (decision SK-4).

1. **Type the old and the new SKU**, or paste two columns from Excel for many at once.
2. **See what to do first, and what will change:**
   > **Rename** `DIO-FR-US-00012` → `DIO-FR-SE-00012`, Dior Sauvage 3.4 oz, stock 14
   >
   > **Before you confirm**
   > 1. Approve the 2 waiting eBay orders that still have the old SKU.
   > 2. Change the SKU on eBay (Buy4LessToday): 6 orders in the last 90 days.
   > 3. Print the 14 new labels here.
   >
   > **Right after:** put the new labels on. Old ones stop scanning.
   >
   > **Will change:** 3 inbounds, 3 invoices, 212 TikTok sales, 40 Whatnot sales, 26 history entries
   > The SKU says Sealed, but the product says Unsealed.
3. **Type a reason, tick that the steps before are done, and confirm.** Everything changes in one step, or nothing does.
4. **Inventoz checks itself:** it searches every table for the old SKU and shows "Nothing left", or exactly what and
   where.

**Many at once:** each SKU is its own change, so one problem doesn't stop the rest. The list marks every line as
Rename, Merge or Can't (with the reason). Swaps (`A` ↔ `B`) and chains (`A` → `B`, `B` → `C`) are worked out for you.

**A merge** shows both products side by side first: name, stock, cost, location, details.

## 4. What changes, place by place

| Place | Rename | Merge |
| --- | --- | --- |
| Product | New SKU; stock, cost, location and the rest stay | Stock is added, average cost is recalculated from both purchase histories, the old product is removed |
| Details, listings, fragrance notes | New SKU | The kept product's values win; its empty fields are filled from the old one |
| Inbounds, invoices, receiving, vendor prices | New SKU; amounts, dates and receipts stay | Same. In 17 of the 827 likely pairs, a stock-in number would exist twice; it gets the next free batch number |
| Sales, marketplace orders, returns, HBA orders, price list links | New SKU | Same |
| TikTok and Whatnot scans, messages, scanned codes, stickers, sales units | New SKU, in the sentences too | Same. Refused if one package has both SKUs as stickers, because its sales would drop out of the analytics |
| Monthly sales summary | New SKU | Recalculated from the sales, not added up |
| Activity log (Audit Log page) | New SKU in every entry, including the before and after details | Same, with SK-7 for the old product's "created" entry |
| Stock-update history, HBA carts and visits | New SKU | Same; two cart lines become one |
| Purchasing history (locked) | New SKU only, see section 5 | Same |
| Corrections list | New SKU | An entry that would read "ADC → ADC" is hidden |
| Notes and references typed by people | New SKU where the exact old SKU appears; each one is shown in the preview | Same |
| Brand's number counter | Raised if the new number is higher, so the number is never given out twice | No change |

**Rules for every row**
- **Dates stay as they are**, including "last updated". Nothing looks recently touched, and no report counts old sales
  as new.
- **Only the exact SKU is replaced.** `ABC-00001` is never changed inside `ABC-000012`.
- **Capital letters don't matter** when searching, so `abc` is found too. Changing only capital letters works.
- **No entry about the change is added to the activity log.** The only record is the private one (SK-1).

**Not changed:** names, brand, category, condition, prices and, on a rename, stock. If the new SKU's letters don't
match the product's brand, category or condition, the preview says so (SK-8).

## 5. How it stays safe

- **All or nothing.** One database transaction. An error leaves everything as it was.
- **The preview is the real change, undone.** It makes the change, reads the result, then takes it back, as Corrections
  does. What you see is what you get.
- **Complete today and later.** All places are in one list in the code. An automatic test fails if someone adds a
  table with a SKU and forgets this list, so a new module can't leave a gap.
- **The old SKU must be gone before saving.** The change looks for it again inside the same transaction and cancels
  itself if any row is left in those places. The search through every other table follows right after.
- **Late arrivals.** Someone can be scanning at that exact second, and a failed scan of an old label saves `ABC` again.
  A follow-up runs after 1 minute, after 15 minutes and every night, and changes any late `ABC` row to `ADC`. It needs
  the private record (SK-1). It only tidies the records: it doesn't make old labels work or deduct any stock. It stops
  for a SKU as soon as another product uses it.
- **Purchasing's locked history.** The database lock stays. It opens only for the SKU change that is running, only for
  the text holding the SKU, and closes by itself. Any other edit is still refused.
- **One change at a time**, and never while the nightly summaries run.
- **Refused, with the reason:** an unknown SKU; a new SKU with spaces or in a form the scanners reject; a new SKU that
  is another product's UPC or alternative SKU; a product Listing Management knows (until release 3).

**Proven already** on a throwaway database with production's table definitions and no data (MySQL 8.0; production has
8.4): 13 checks, all passed. They cover the locked history, the product key, and changing Inventoz and a small copy of
Listing Management's tables in the same instant. Finding one SKU's rows and changing its scans took about 0.6 seconds
with 170,000 made-up scans and 67,000 made-up history rows on this computer.

## 6. The outside world

Inventoz can't change these. The preview lists the ones that apply:

| What | What you do |
| --- | --- |
| Labels on the shelf | Print the new ones on the Change SKU page and put them on right after the change. The product page prints the old SKU until then, and new labels don't scan until then |
| SKU on eBay, Walmart and TikTok listings | Approve the orders already waiting, change the SKU there, then do the change here straight away. An order that arrives in between has the new SKU: approve it after the change |
| Emails already sent, files already downloaded or uploaded, paper | Nothing |
| Old database backups | Nothing. If a backup is ever restored, the changes made after it are run again from a copy of the private record kept outside the database |
| One product picture whose web address contains its SKU | Nothing; changing the address would break the picture |

**After the change, the old SKU is unknown to Inventoz** (SK-2), the same as a SKU that never existed:

| What arrives with `ABC` | What happens |
| --- | --- |
| A scanned old label | "No product found" |
| An eBay or Walmart order | Listed under "Not Found" before approval. **If it is approved anyway, its sale isn't recorded, its stock isn't deducted, and it can't be approved again.** You would deduct it by hand |
| A TikTok order file | Loads as today: the file's SKU is only the sticker on the package. The follow-up changes it after the package is closed |
| An HBA customer's saved cart | The old line is removed when the customer opens the site, with a note that the item is no longer available. Without this, their whole order would be refused |
| An invoice, a sale or a return typed with `ABC` | Product not found |

**For swaps** (`A` ↔ `B`), old labels don't fail: they scan as the other product. Relabel before anyone scans.

**Opening the old product address** (`/products/ABC`) shows "No product with this SKU", the same as for a SKU that
never existed.

## 7. What can't be perfect

- **A rename** leaves no sign inside Inventoz, apart from the private record and the picture address in section 6.
- **A merge leaves one more:** old entries keep the stock numbers they recorded. If `ABC` went 10 → 9 and `ADC` went
  40 → 39 on the same day, the joined history shows both. Changing those numbers would mean inventing history, so the
  plan doesn't.
- **A rename can be undone:** change it back the same way. **A merge has no undo button,** because afterwards nobody
  can tell which shelf units came from which product. The private record keeps the old product and the list of moved
  rows, so a wrong merge can still be repaired by script.

## 8. Decisions

| ID | Question | Decision |
| --- | --- | --- |
| **SK-1** | Keep one private record of each change (old SKU, new SKU, who, when, why) that only you can open? | **Decided: yes** (owner, Dec 18). Without it there is no undo, no follow-up for late scans, and no way to explain an old paper invoice. Nobody else sees it |
| **SK-2** | Keep old labels and listings working, until they are replaced? | **Decided: no, let them fail** (owner, Dec 18; the recommendation was yes). So the preview lists what to do first, and you tick it before confirming |
| **SK-3** | Change the SKU inside locked Purchasing history too? | **Decided: yes** (owner, Dec 18), the SKU only. Everything else in that history stays locked |
| **SK-4** | Where, and for whom? | **Decided: its own page that replaces SKU Merge** (owner, Dec 18), planned for the owner only. Two pages that do nearly the same would cause mistakes. SKU Merge stays until merging is live here |
| **SK-5** | On a merge, whose details win? | **Decided: the SKU you keep** (owner, Dec 18). Its empty fields are filled from the old product |
| **SK-6** | Products linked in Listing Management? | **Decided: refuse them at first, add them in a later release** (owner, Dec 18). It needs a change in that app, and it changes decision D-14 there ("no remapping"): confirm that with the owner before building release 3 |
| **SK-7** | On a merge, the history shows "Product created" twice. Remove the old product's? | **Decided: yes** (owner, Dec 18). It stays in the private record |
| **SK-8** | The new SKU says Sealed but the product says Unsealed? | **Decided: warn only** (owner, Dec 18). You correct the product in Edit Product if needed |

## 9. Building it

| Release | What you get | Database change |
| --- | --- | --- |
| **1. Rename** | The page for you only, one SKU or a pasted list, preview with the list of what to do first, the private record, the "nothing left" check and the follow-up | Yes: two new tables, and the Purchasing history lock adjusted |
| **2. Merge** | Merging on the same page; the old SKU Merge page goes | No |
| **3. Listing Management** | Products linked to TikTok or Walmart listings can be changed too | Yes, in Listing Management |

- Each release goes live only with your approval, and you run the deploy.
- **If most SKUs you need to fix are on TikTok or Walmart,** release 3 should come before release 2. This read-only
  query shows how many products are linked:

  ```sql
  SELECT marketplace, state, COUNT(*) AS listings, COUNT(DISTINCT sku) AS skus
  FROM listing_mgmt.listing_mappings
  GROUP BY marketplace, state;
  ```

- **The faster Packing and Orders screens (speed group 2)** can go live before or after this: with SK-2 decided, this
  work no longer changes those two screens.

**Tests before release 1 goes live**
1. One test per place in the list, plus the test that keeps the list complete.
2. Old label, old listing, old TikTok file and old HBA cart after a change: each must do exactly what section 6 says, and
   the follow-up must remove every `ABC` they leave.
3. Someone scanning, approving orders and receiving an invoice while the change runs.
4. **Rehearsal on a copy of production.** Save the figures from every screen and report, change 20 SKUs (the busiest
   one included), and compare. Every figure must be the same, with only the SKU different. Then change them back; the
   copy must match the original.
5. The full existing test suite, to show nothing else broke.

## 10. For the developer

**Module:** `backend/modules/skuChange/`
- `places.js`: the one list. Each entry has the table, column, row key, how to find the SKU, and how to rename and
  merge it.
- `SkuChangeService.js`: preview, change, recent, follow-up.
- `followUp.js`: moves late rows of the old SKU to the new one. It skips a SKU that is a product again, and stickers of
  TikTok packages still open.
- `replace.js`: exact SKU replacement in text and JSON.

Purchasing and Returns change their own tables through a function they export, because `architecture.test.js` allows
Purchasing tables only inside that module.

**Tables**
- `skuChanges`: oldSku, newSku, kind, status, connectionId, reason, userId, requestId (unique), counts, the old
  product as JSON, createdAt.
- `skuChangeRows`: changeId, table, row key. Merges only.

**Order inside the transaction** (READ COMMITTED)

The change never waits for a row while it holds others: it locks with `NOWAIT` and starts over when someone has one.
Closing a package locks its scans first and then the product; if a change waited the other way round, MySQL would break
off the packer's request. The named lock is held on a connection of its own until the change is committed.

1. Take the named lock. `core/summaryRuns.js` makes a change wait for `cron/salesSummary.js` and the TikTok summary.
2. Lock the product rows in SKU order, inactive ones included (`scope('all')`), and check everything again.
3. Insert `skuChanges` as running, with `connectionId = CONNECTION_ID()`.
4. Update the product key with raw SQL: `model.update` drops key columns. The foreign key carries
   `product_fragrance_notes`. For a merge, add the stock under the lock (`quantity` is text in production) and
   recalculate the average with `PricingService`.
5. Find the rows without locking, then update them by primary key in batches. `tiktokShipmentScans.productSku`,
   `scannedValue`, `message`, `whatnotLogs` and the JSON in `Logs` have no usable index, so an `UPDATE` that filters on
   them could lock rows people are scanning.
6. Update `tiktokAnalyticsUnits` in the same transaction. Its refresh follows `updatedAt`, which doesn't move.
7. Recalculate `skuSalesSummary` for this SKU and delete the old rows.
8. Raise `Brands.nextNumber` if needed.
9. Search the listed places again. Anything left: roll back.
10. Mark as done, clear `connectionId`, commit. Then clear the TikTok analytics cache (`router.clearCache`).

**Details that matter**
- `ProductVendorPrices.updatedAt` moves by itself: set `updatedAt = updatedAt`. Don't use Sequelize's bulk update
  anywhere here, because it writes `updatedAt`. `GET /products/checklist` orders products by it.
- JSON: read with `CAST(col AS CHAR)`, replace in the text, write with `CAST(? AS JSON)`. Parsing it in JavaScript
  would change large numbers.
- `whatnotLogs` and `ProductVendorPrices` use another text collation (`utf8mb4_0900_ai_ci`): convert both sides when
  joining.
- "Is it the same SKU?" needs an exact comparison, because the database ignores capital letters.
- What may follow a SKU and still count as it: `-M-D-YYYY-batch` in `Inbounds.compositeSku` and the sales key, and
  `_lot_of_N` in eBay orders.
- `tiktokShipmentItems.stickerNumber` and `tiktokShipmentScans.auctionStickerNumber` must change together, or an open
  package can't be closed. Stickers of an open package stay until it is closed, because the paper sticker still shows the
  old SKU; the preview says how many. The scans side is always in capitals.
- On an invoice not fully received, lines are matched by SKU and price (`getInboundGroupingKey`). A merge that would
  make two such lines equal is refused until it is received. None of the 827 likely pairs has this today.
- `purchasingEvents_no_update`: the new trigger allows the update only if a running `skuChanges` row has this
  `CONNECTION_ID()` and only `entityId`, `beforeJson` or `afterJson` differ.
- `POST /listings`, `PUT /listings` and the two `productDetails` writes use `findOrCreate` by SKU, so a page left open
  could create an `ABC` row again: refuse a SKU that is not a product. The follow-up tidies `POST /logs/addLog`.
- `Product.tsx` shows `location.state.updatedProduct` instead of fetching: always fetch, and handle "not found".
- Labels on the Change SKU page: `PrintableLabel` with the new SKU passed in, as many as the stock.
- HBA site: after `fetchCatalog`, drop cart lines whose SKU is not in the catalogue, and save the cart again.
- Waiting orders in the preview: read them the way `GET /orders/allOrders` does.
- Routes need a rule in `core/access/routePolicies.js` (owner only), and the page a line in `screenMap.json`.

**Listing Management (release 3)**
- A procedure in its database, `change_sku(old, new)`. Inventoz's account gets permission to run it and nothing else.
  It runs inside Inventoz's transaction, so both apps change at the same instant.
- It locks the SKU's `listing_state` rows and refuses while a quantity or price write is in progress. A write starting
  meanwhile waits, then reads the new SKU. Both were proven on the throwaway database.
- Six of its tables refuse SKU changes by trigger (`listing_mappings`, `activation_batches`, `order_lines`,
  `reservation_ledger`, `finalization_lines`, `inventory_movements`): same permit idea as for Purchasing history.
- The marketplace's own SKU (`external_variant_id`, `external_seller_sku`) stays. On Walmart it is the key of the
  listing.
- Release 1 needs read access to `listing_mgmt.managed_products (sku)` to know which products to refuse. If it can't
  read it, it refuses the change.
