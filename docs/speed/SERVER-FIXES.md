# Speed, group 1: server fixes and how to deploy

Branch `feature/speed-server-fixes`, on top of `5a716ec`. Backend only: no screen changes.

## What it does

| Part | Before | After | Where |
| --- | --- | --- | --- |
| **Product page, sales panel** | every time a product was opened, the server counted every TikTok scan and order line ever made | counts only the shipments that product is in, with the same answer | `routes/Products.js`, `GET /products/salesSummary/:sku` |
| **One failed request** | a database error in an unprotected request stopped the whole server; everyone waited for the restart | that person sees "Something went wrong on the server. Please try again."; everyone else keeps working | `core/http/asyncErrors.js`, added in `index.js`; the four file uploads in `routes/InvoiceTracker.js` and `routes/Sales.js` |
| **Sign-in check when the database can't be asked** | answered "not signed in" (401), and the screens sign a person out on that | answers "try again" (503), so a short database hiccup doesn't send everyone to the login page. A wrong, expired or ended sign-in is still a 401 | `middleware/auth.js` |
| **Size of answers** | lists went out unzipped | JSON answers of 1 KB or more go out zipped; the browser unzips them by itself. Files, pictures, PDFs, CSV, small answers and the sign-in routes are untouched | `core/http/zipAnswers.js`, added in `index.js` |
| **Lookups by SKU** | three tables were read from start to end each time | an index on each | migration `20261215_speed_010_sku_indexes.js` |

The three indexes: `StockUpdateHistories (sku, status)` (every stock change of a verified product),
`Inbounds (sku)` (the product page's inbound history), `whatnotShipmentScans (productSku)` (the product page's average
Whatnot price). They change no data. The migration adds each one only if the table has no index that already does the
job, and can be run again safely.

Background jobs (eBay, reminders, summaries) are not changed.

## Test results (Dec 15, 2026)

| Check | Result |
| --- | --- |
| Backend tests (all) | 747 of 748 pass (23 new). The one failure, the payment move's "--dry-run writes nothing", fails the same way on production's untouched code: its sample due date is Dec 15, 2026, so it fails only on that day |
| Browser tests (all) | 170 of 170 pass |
| Production's code and the new code side by side, reading | 252 of the app's 258 read requests (the other 6 call eBay or Sephora), about 3,800 addresses on two practice databases. Same answers, except sign-in lists and clock times, which also differ between two runs of production's code |
| Side by side, saving | 104 steps (stock edits, inbounds, sales, invoices, file uploads, Whatnot and TikTok scans, packing, returns, merges): same answers and the same 135 tables afterwards, except password salts and sign-in records |
| Requests that stopped production's code | 6 addresses; the new code answered all of them and kept running |
| Database connection cut for 4 seconds with 60 requests under way | production's code stopped; the new code kept running, signed nobody out and worked again by itself |

Timings on made-up data (15,000 products, 300,000 TikTok scans):

| What | Before | After |
| --- | --- | --- |
| Product page, sales panel | 956 ms | 3 ms |
| The same, for the best seller (2,499 scans) | 1,128 ms | 37 ms |
| A simple request while 10 product pages open | 2,029 ms | 2 ms |
| Packing/Orders product list, size sent | 9.9 MB | 0.6 MB (real names zip less well: expect 5 to 10 times smaller) |

## Before you deploy

Read only. It shows whether the three lookups are missing on production too:

```sql
USE inventory;
SELECT t.TABLE_NAME AS tableName, t.ROW_FORMAT AS rowFormat, t.TABLE_ROWS AS aboutHowMany,
  (SELECT GROUP_CONCAT(s.INDEX_NAME) FROM information_schema.STATISTICS s
    WHERE s.TABLE_SCHEMA = t.TABLE_SCHEMA AND s.TABLE_NAME = t.TABLE_NAME
      AND s.SEQ_IN_INDEX = 1 AND LOWER(s.COLUMN_NAME) IN ('sku', 'productsku')) AS lookupAlreadyThere
FROM information_schema.TABLES t
WHERE t.TABLE_SCHEMA = 'inventory' AND LOWER(t.TABLE_NAME) IN ('stockupdatehistories', 'inbounds', 'whatnotshipmentscans');
```

Expected: three rows, `rowFormat` = Dynamic, `lookupAlreadyThere` = NULL. If a lookup is already there, that is fine: the
migration skips it. If `rowFormat` is not Dynamic, stop and ask: the index may not fit.

A snapshot is not required for this change (no data is touched), but taking one first costs nothing.

## Deploy (owner, about 10 minutes)

Pick a quiet moment: from the backend deploy until the restart (2 to 3 minutes), Purchasing, Operating Expenses and
Returns answer "being updated", as with every database change.

1. **Push** (the commands are in the chat message).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261215_speed_010_sku_indexes.js`.
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current` and `Access rules: every route has a rule.`
5. The frontend has no change in this branch (deploy it only if `ce76781` or `5a716ec` from Purchasing isn't live yet).

## After the deploy

1. Open a best-selling product: the 6-month sales panel fills in at once, with the same numbers as before.
2. Open Packing/Orders and the Products page: the lists look the same.
3. Scan one package on the packing screen and one on a sorting screen.
4. Open an invoice's file and a payment proof.

In the backend log, `Request failed: GET /…` followed by an error is a request that would have stopped the server before.
Send those lines over: each one is a small thing worth fixing.

## If something goes wrong

- **Lists look wrong or don't load:** in Easypanel → backend → Environment, add `ZIP_ANSWERS=off` and restart. Answers go
  out unzipped again, without a deploy.
- **Going back:** redeploy `5a716ec`. The indexes can stay; they change no answers. To take them out too, before
  redeploying: backend Console → `npx sequelize-cli db:migrate:undo --name 20261215_speed_010_sku_indexes.js`.
