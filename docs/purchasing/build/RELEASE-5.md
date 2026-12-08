# Release 5: receiving in Purchasing (stage S5)

Status: **live in production since Dec 8 (owner): Part A and Part B done; receiving is open in Purchasing, for admins
only.** All decisions answered (R5-1 to R5-6, all A); full suite green; rehearsed on the Dec 8 nightly backup (5 of 5
steps pass). Deployment guide: `DEPLOYMENT-RELEASE-5.md`. Branch `purchasing/release5`, from `purchasing/release4`
48c484b; `production` is `897823a`. The Invoice Tracker becoming read-only is Release 6 and is not part of this
release.

## What it does, in plain words

Today an invoice is received in the Invoice Tracker, in five steps:

1. **Ready:** the invoice is marked Shipment "Received" with a received date, and Items check "Verified". Since
   Release 4 this can already be done in Purchasing's Edit invoice.
2. **Start:** "Start Inbound" asks one question: add the items to stock, or record only (history and prices are kept,
   stock doesn't change; used for old invoices whose stock was counted another way). The invoice's lines become
   receiving lines, one per SKU and price.
3. **Count:** for each line the employee types the quantity that arrived (it starts at the invoiced quantity). A
   different quantity needs a reason: short shipped, damaged, backordered, not in carton, counting error or overage.
   "Verify" accepts one line; "Verify All" accepts every line at the invoiced quantity.
4. **Receive:** the employee ticks verified lines and receives them, one at a time or together. Stock goes up, the
   Inbound record, the vendor price and the average cost are written, all in one step that either fully works or
   changes nothing (Purchasing's ReceivingService has done this part since Release 1).
5. **Later:** if items turn up that were not on the invoice, "Reopen — Add Missing SKUs" adds them. They are counted
   and received record-only, and Purchasing's invoice page can then add their stock once (decision R2-5).

Release 5 puts all five steps in Purchasing: a **Receiving** area listing what is waiting to be received, and a
receiving page per invoice for starting, counting, receiving and adding items found later. Every step saves through
one set of rules (ReceivingService), whichever screen it comes from, and goes into Purchasing's audit trail.

## What already exists

- **The receipt itself** (step 4) goes through `ReceivingService.submitInboundRows` from the Invoice Tracker since
  Release 1 (R1.2): one transaction, a retry with the same request key replays instead of receiving twice, tested
  for parity with the old code, for failures halfway, and for two people receiving at once.
- **Adding stock for items added later** (decision R2-5) is already in Purchasing (`LaterItemsPanel`, `POST
  /api/purchasing/receiving/invoices/:id/later-items/add-stock`).
- **Marking an invoice received and verified** (step 1) is in Purchasing's Edit invoice since Release 4, and editing
  an invoice before its first receipt already rebuilds its receiving lines (`syncInvoiceInboundRows`, moved to
  `modules/purchasing/invoices/rules.js` in Release 4).
- **The Receiving area** exists in Purchasing's menu and feature flags (`receiving`), but its page is a placeholder.
- **Write types** `receiving.stock_inbound` and `cost.acquisition` exist and are still recorded as owned by the
  Invoice Tracker (`legacy_route`).
- **Tests:** `test/invoiceTracker/receiving.test.js` (7) and `test/purchasing/receiving/` (receipt parity, failures,
  concurrency, cost, the Inbound page, items added later).

## What Release 5 adds

| # | Part |
| --- | --- |
| 1 | Characterization tests first: what the Invoice Tracker does today when receiving starts, a line is counted, "Verify All" is pressed, the invoice is reopened and items are added later, including its odd rules (see the findings) |
| 2 | ReceivingService gains the other steps: start (stock or record only, the receiving lines), count a line, verify all, add items found later (reopen and add in one step), with today's rules unless a decision below changes one; each in one transaction with an audit event |
| 3 | The Invoice Tracker's receiving routes (`inbound-review`, `inbound-rows/resolve`, `inbound-rows/resolve-all`, `reopen`, `items/retroactive`) become thin clients of ReceivingService; `inbound-submit` already is |
| 4 | Purchasing's Receiving area: a list of invoices ready to receive, partly received and recently done, with search by vendor and invoice number |
| 5 | Purchasing's receiving page for one invoice: start, count, verify, verify all, receive selected or one line (with a request key, so a double click or a retry never receives twice), the receipt history (who, when, how many lines), and adding items found later; reached from the Receiving list and from the invoice page |
| 6 | A new permission "Receiving: receive invoices in Purchasing", given to nobody (admins pass, R5-2); unit prices on the receiving page only with "Costs: see unit costs", and same-SKU lines labelled "line 1 of 2" (R5-3) |
| 7 | The rule changes the owner chose (R5-4 "Verify All" keeps counted lines, R5-5 record-only only for items added later), the same in both screens, from the opening on |
| 8 | A read-only "Differences" list in the Receiving area (R5-6) |
| 9 | The opening step: a script moves `receiving.stock_inbound` and `cost.acquisition` to the service (dry run, apply with approval, verify; forward only), as `open-invoice-entry.js` did. Until it runs, nothing changes for anyone and Purchasing's receiving page says receiving is still done in the Invoice Tracker |

**Not in Release 5:** undoing or correcting a receipt (neither screen can today; a wrong count is fixed on the
product's stock as today), vendor claims for missing or damaged items, the Inbound page (one SKU typed by hand,
`routes/Inbound.js`: not part of the Invoice Tracker, it already receives through ReceivingService and stays as it
is), and the Invoice Tracker becoming read-only (Release 6).

## Found while mapping the code (Dec 8)

| Finding | Where |
| --- | --- |
| Only the receipt goes through ReceivingService. Starting, counting, "Verify All", reopening and adding items later are written by the Invoice Tracker's own routes, and none of them is in Purchasing's audit trail | `routes/InvoiceTracker.js` `inbound-review`, `inbound-rows/resolve`, `resolve-all`, `reopen`, `items/retroactive` |
| `receiving.stock_inbound` and `cost.acquisition` are still recorded as owned by the Invoice Tracker, although its receipt has called the service since Release 1 | `purchasingAuthority`, migration `20261204_purchasing_001` |
| "Verify All" also overwrites lines already counted with a difference. Example: a line counted 8 of 10, "short shipped", goes back to 10, "match", and is then received as 10 | `resolve-all` (every line not yet received) |
| Adding items later to an invoice that is only **partly** received switches the whole invoice to record-only. The original lines still waiting are then received without adding stock, and "Add to stock" refuses them (it is only for items added later), so their stock can never be added | `items/retroactive` sets `skipQuantityOnInbound`; `ReceivingService.receiveInvoiceRows`; `addLaterStock` |
| "Start Inbound?" says "you cannot edit the invoice", but until the first line is received the invoice can still be edited, and an edit that changes a line's quantity resets that line's count | `syncInvoiceInboundRows`; the lock only starts once `inboundStatus` leaves `pending` (Release 4, R4-4) |
| "Verify All" reads the lines without locking them, so a receipt at the same moment from another window can leave a received line showing a different counted quantity than the one received | `resolve-all` (`findAll` without a lock) |
| The receiving dialog shows every line's unit price to anyone who can receive (`invoiceTracker.edit`). Purchasing shows unit prices only to people with "Costs: see unit costs" (the items-added-later panel) | `InvoiceTracker.tsx` inbound dialog; `receiving/router.js` `includeUnitPrices` |
| Purchasing's items-added-later routes are guarded by the Invoices area flag, not the Receiving one | `modules/purchasing/receiving/router.js` |
| The reasons for a difference are saved on the line, but nothing lists or follows them up | `invoiceTrackerInboundRows.mismatchReason` |
| Receiving in the Invoice Tracker needs `invoiceTracker.edit`; only the admin role has it by default, others get it per person | `config/role-permissions.json`, Users page |

## Decisions for the owner (one at a time)

| ID | Question | Status |
| --- | --- | --- |
| R5-1 | After Release 5, can staff still receive in the Invoice Tracker (both screens, same rules), or only in Purchasing? | **Decided Dec 8 by the owner: A.** Both screens. The Invoice Tracker's Start Inbound, Verify, Verify All, Inbound and Reopen buttons keep working and save through the same ReceivingService as Purchasing's receiving page. Nobody has to switch on deploy day. The Invoice Tracker becomes read-only later (Release 6) |
| R5-2 | Who may receive in Purchasing at launch: admins only, or everyone who receives in the Invoice Tracker today? | **Decided Dec 8 by the owner: A.** Admins only at first, as with credits (R3-3) and invoice entry (R4-2). A new permission "Receiving: receive invoices in Purchasing" exists but is given to nobody; admins pass. Staff keep receiving in the Invoice Tracker (R5-1). Later the owner ticks the permission per person on the Users page and sets the Receiving area's audience to "permitted" in Purchasing Settings, with no release |
| R5-3 | Who sees unit prices on Purchasing's receiving page: only people allowed to see costs, or everyone who receives (as in the Invoice Tracker)? | **Decided Dec 8 by the owner: A.** Only people with "Costs: see unit costs" (admins have it) see prices; the server leaves them out for everyone else. When one SKU is on two lines with different prices (for example 10 at $4.00 and 5 at $3.50), the lines are labelled "line 1 of 2" and "line 2 of 2" with their quantities, so they can still be counted apart. The Invoice Tracker keeps showing prices as today until Release 6 |
| R5-4 | "Verify All" on lines already counted with a difference: keep their counts, or overwrite them as today? | **Decided Dec 8 by the owner: A.** "Verify All" fills only the lines not counted yet, at the invoiced quantity. A line already verified keeps its count and reason. Example: ABC counted 8 of 10 "short shipped", then Verify All: DEF and GHI are verified at 6 and 4, ABC stays 8 and is received as 8. Same in both screens, from the opening on |
| R5-5 | Items added later to a partly received invoice: record-only for the added items only, or for the whole invoice as today? | **Decided Dec 8 by the owner: A.** Only the items added later are received record-only (with "Add to stock" afterwards, as today); the invoice's own lines keep the choice made when receiving started. Example: INV-2002 started "add to stock", ABC received, DEF waiting, XYZ added later: DEF is still received into stock, XYZ record-only. Both screens, from the opening on. Any past case (an invoice's own line received record-only only because items were added later) is listed in the rehearsal on the latest backup; fixing its stock would be a separate repair the owner approves |
| R5-6 | A list of differences found while receiving (short, damaged, backordered...) in the Receiving area now, or later? | **Decided Dec 8 by the owner: A.** Purchasing's Receiving area gets a read-only "Differences" list: every received line whose count differs from the invoice, with vendor, invoice, SKU, invoiced and received quantities, the reason and the date; the dollar value only for people who may see costs (R5-3). Filter by vendor and reason. No claims and no automatic credits |

## What was built (Dec 8)

| Part | Where |
| --- | --- |
| Characterization tests, written against 52cad14 and passing unchanged after the refactor: start, count, Verify All (before R5-4), reopen, items added later (before R5-5), their messages | `backend/test/invoiceTracker/receiving-before-r5.test.js` (10) |
| ReceivingService: `startReceiving`, `countLine`, `verifyAllLines`, `reopen`, `addItemsLater`, `isOpen`, beside the receipt it already had; each step one transaction, invoice locked first, then its lines; after the opening each is in the audit trail with its screen (`source`: `invoice_tracker` or `purchasing`) | `backend/modules/purchasing/receiving/ReceivingService.js`, `public.js` |
| The Invoice Tracker's five receiving routes call the service; their answers and messages are unchanged | `backend/routes/InvoiceTracker.js` |
| Migration 100: the permission "Receiving: receive invoices in Purchasing" (`receiving.receive`, given to nobody) and `invoiceTrackerInboundRows.stockOnReceipt` (whether a line's receipt added stock, written from the opening on; NULL before). Its `down` refuses once anything is recorded or the permission is granted | `backend/migrations/20261208_purchasing_100_receiving.js` |
| Purchasing's receiving API: status, the four lists with counts, one invoice's receiving page, start, count, verify all, receive, items found later, differences | `backend/modules/purchasing/receiving/router.js`, `queries.js` |
| The opening step (dry run, apply with approval and reason, verify; forward only). The dry run also shows what is being received now and lists the invoices the old "items added later" rule may have kept out of stock (R5-5), for the owner to check; it changes none of them | `backend/modules/purchasing/receiving/opening.js`, `backend/scripts/purchasing/open-receiving.js` |
| Purchasing screens: the Receiving tab (Ready to receive, Partly received, Not ready yet, Received; search by invoice number, vendor or SKU), the receiving page per invoice (stock choice, count, verify all, receive counted or one line, items found later, receipts), Differences; a Receiving button on the invoice page; "In stock when received" in the items-added-later panel | `frontend/inventory-helper/src/purchasing/receiving/`, `PurchasingSection.tsx`, `access.ts`, `ledger/InvoiceDetail.tsx`, `ledger/TotalChange.tsx` |
| The Invoice Tracker's receiving dialog says, on an invoice adding stock that has retroactive SKUs, that those are received without stock | `frontend/inventory-helper/src/pages/InvoiceTracker.tsx` |
| Tests after the opening: the Invoice Tracker (R5-4, R5-5, the audit trail, add-stock per line), Purchasing's API before and after the opening (flags, permission, prices, labels, request keys, differences, the script), the browser, the screen kit | `backend/test/invoiceTracker/receiving-after-r5.test.js` (6), `backend/test/purchasing/receiving/release5.test.js` (10), `e2e/release5.e2e.test.js` (5), `frontend/inventory-helper/test/purchasing/receiving.test.ts` (5) |

## Rules chosen while building

These follow from the decisions; none changes what the owner decided.

1. **Before the opening** Purchasing's receiving pages show what is being received, and every receiving write from
   them is refused: "Invoices are still received in the Invoice Tracker. Purchasing takes over once receiving is
   opened." The Invoice Tracker works exactly as today.
2. **Items found later in Purchasing** need the receiving permission and "Invoices: edit" (they add invoice lines), and
   reopen the invoice in the same step. While nothing is received they are refused: the invoice's lines are changed
   with Edit invoice then. The Invoice Tracker keeps its two steps (Reopen, then Add Missing SKUs).
3. **Request keys:** Purchasing's Receive and Add items send one; a double click or a retry answers with the first
   result instead of doing it twice. Counting and Verify All need none (doing them twice gives the same result).
4. **The stock choice** in Purchasing can change until the first line is received; then a different choice is refused
   with the reason. In the Invoice Tracker the dialog's checkbox stays as today (ignored once a line is received).
5. **Each line records whether its receipt added stock** (`stockOnReceipt`), because after the opening the invoice's
   choice alone no longer says (R5-5). "Add to stock" for an item added later goes by it; for lines received before
   the opening it goes by the invoice, as before, and a line whose receipt added stock is refused ("The stock for X
   was added when it was received."), never counted twice.
6. **"Started"** means the receiving lines exist. Every edit of an invoice makes them (Release 4), so most invoices
   ready to receive already have them; "Start receiving" is offered only when they don't.
7. **The items-added-later panel and its "Add to stock"** stay in the Invoices area, on the invoice page, with the
   permission employees receive with (decision R2-5). The new routes are in the Receiving area.
8. **Viewing** a fully received invoice in the Invoice Tracker still stamps its completion time again (kept as it is,
   pinned by the characterization tests). Purchasing's pages only read.
9. **Differences** filter dates on the stored time of the receipt (the app's -04:00 clock). In winter a receipt between
   11 PM and midnight New York time falls on the next day. The list is read only, so this was left as it is.
10. **Messages** a person sees in Purchasing are plain: "Enter the quantity that arrived: a whole number, 0 or more.",
    "The count differs from the invoice: choose a reason." The Invoice Tracker keeps its own wording.

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 8 | Full suite on 48c484b before any change (fresh worktree, packages installed in it) | Backend 409 of 409, browser 91 of 91, screen kit 9 of 9, type check unchanged (93 old errors, none in Purchasing). The same as Release 4's final run. Nothing skipped |
| Dec 8 | Plan written from the code on 48c484b; decisions asked one at a time | This file |
| Dec 8 | Characterization tests written against 52cad14, then the build (see "What was built") | The 10 characterization tests pass unchanged after the Invoice Tracker's routes moved to ReceivingService |
| Dec 8 | Full suite on the build (not committed yet) | Backend 435 of 435, browser 96 of 96, screen kit 14 of 14, type check unchanged (93 old errors, none in Purchasing). Nothing skipped |
| Dec 8 | Rehearsal tried on a made-up copy shaped like the Dec 8 backup (Release 3 code, before the credits opening and Release 4; invoices in every receiving state) | 5 of 5 steps pass: Release 4 brought up first, migration 100 the only one pending; 0 Invoice Tracker or stock rows changed by the opening; every invoice reads the same with 52cad14 and Release 5, before and after; 13 of 13 checks; the exercise passes in both screens. Fixed in the rehearsal: the exercise now picks the most recent vendor with at least three active products. Found: the R5-5 list also counts a line received in the same second as the items added later (only possible with made-up data; it lists, never misses) |
| Dec 8 | Rehearsal on the Dec 8 nightly backup (`inventory-20261208-081505Z`), database only, on this computer (scripts in the handover folder `release5-rehearsal`) | **All 5 steps pass.** 100 tables and 1,177,365 rows loaded, equal to the file. The backup predates the credits opening and Release 4, so the rehearsal did both first, as production did on Dec 8 (447 old files accepted as not copied, for the rehearsal only); then migration 100 was the only one pending; the permission exists and nobody has it. Before the opening: 423 invoices (20 archived) read the same through the Invoice Tracker with 52cad14 and with Release 5; Purchasing's lists: 11 ready to receive, 1 partly received, 29 not ready yet, 362 received; 1 difference (short shipped); all 403 receiving pages open; every receiving write refused (`receiving_not_open`); 0 rows changed. The opening: dry run "Nothing blocks the opening" (being received now: 1 partly received, 1 record-only not finished, 0 counted with a difference); **no past R5-5 invoices to check** (131 lines were added later, none left an invoice's own line received without stock); refused without approval; apply; a second apply changes nothing; verify ok; 2 audit rows, 1 event. After it: 0 Invoice Tracker or stock rows changed; still owed $669,639.06 before and after; 13 of 13 checks; every invoice reads the same. Exercise with invented values on a real vendor and real products: labels "line 1 of 2"; Verify All kept a short count (R5-4); a receipt added stock once and a repeat with the same key did nothing; an item found later received without stock, then added once; Differences lists the short count; in the Invoice Tracker R5-4 and R5-5 hold and every step is in the audit trail; no unexpected change; owed went up by exactly the two invented invoices; 13 of 13 checks. Found: the Receiving area is already on for admins in Settings, so admins see the read-only Receiving tab from Part A (guide updated). Afterwards `r5rehearsal_test` was dropped, the grant revoked and the work files deleted |
| Dec 8 | Full suite on `fc16325` (the build, committed and pushed by the owner) | Backend 435 of 435, browser 96 of 96, screen kit 14 of 14, type check unchanged (93 old errors, none in Purchasing). Nothing skipped. Deployment guide written: `DEPLOYMENT-RELEASE-5.md` |
| Dec 8 | The owner's try on a local copy | Skipped (owner) |
| Dec 8 | Part A by the owner: snapshot, `purchasing/release5` pushed to `production` (`52cad14..897823a`), migration 100, restart, frontend, smoke check | Done as the guide expects; admins see the Receiving tab, read only, until the opening |
| Dec 8 | Part B by the owner: snapshot, then `open-receiving.js` | Dry run the same as the rehearsal: 1 partly received, 0 counted but not received, 1 record-only not finished, 0 counted with a difference; invoices to check (R5-5): none; 13 of 13 checks; "Nothing blocks the opening." Apply (approval `owner-2026-12-08`) and verify ok. Screen checks (Settings: Receiving read and write for admins only; the read-only note gone, counts on the tabs; an invoice matching the Invoice Tracker; Differences; 13 of 13 integrity checks): all as expected. **Receiving is open in Purchasing (admins only)** |
