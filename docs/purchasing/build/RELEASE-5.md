# Release 5: receiving in Purchasing (stage S5)

Status: **plan; all decisions answered by the owner on Dec 8 (R5-1 to R5-6, all A); not built.** Branch `purchasing/release5`, from `purchasing/release4` 48c484b (production runs
`52cad14`; the two later commits are documents only). Nothing is built until the owner says so, and nothing in
production changes until the owner approves the deployment. The Invoice Tracker becoming read-only is Release 6 and
is not part of this release.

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

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 8 | Full suite on 48c484b before any change (fresh worktree, packages installed in it) | Backend 409 of 409, browser 91 of 91, screen kit 9 of 9, type check unchanged (93 old errors, none in Purchasing). The same as Release 4's final run. Nothing skipped |
| Dec 8 | Plan written from the code on 48c484b; decisions asked one at a time | This file |
