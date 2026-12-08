# Release 5.1: "Show old data" (a blank slate in Purchasing from Dec 8, 2026)

Status: **built, tested and rehearsed on Dec 8; ready to deploy, not deployed** (`DEPLOYMENT-RELEASE-5.1.md`). Branch `purchasing/old-data`, from
`purchasing/release5` 849d69a; production's screen-text fixes (`b9e0904`, pushed Dec 8 4:42 PM) merged in before deploying. Nothing in production
changes until the owner approves the deployment.

## What it does, in plain words

From Dec 9 nobody enters invoices in the Invoice Tracker (it stays switched on; making it read-only is Release 6).
Purchasing then starts as a blank slate: one switch in Purchasing Settings, **Show old data**, hides everything that
came from the Invoice Tracker before Dec 8, 2026. The records are kept; switching it back on shows them again. Nothing
is deleted or changed by the switch, and the Invoice Tracker itself keeps showing everything.

Example: invoice HSS-1002 was entered on Nov 20 and still owes $2,000. With the switch off it is not in Purchasing's
invoice list, not in what is owed on Overview, not in the vendor's balance, aging or exports; accounting pays it from
the Invoice Tracker. Invoice HSS-2001, entered on Dec 10, shows everywhere as usual.

## Decisions (owner, Dec 8, one question at a time)

| ID | Question | Decision |
| --- | --- | --- |
| OD-1 | Which invoices are old? | Entered into the system (its created time) before **Dec 8, 2026**, New York time. An invoice entered on Dec 8 or later is new, whatever date is printed on it |
| OD-2 | An old invoice that isn't finished (still owes money, or still has items to receive)? | **Hidden too**, and left out of every total. Accounting pays old invoices from the Invoice Tracker |
| OD-3 | A payment recorded after Dec 8 on an old invoice? | **Hidden with its invoice.** A payment or credit that also covers a new invoice still shows |
| OD-4 | Vendors? | **All stay** (the address book, and New invoice's vendor picker). Their pages, balances and statements count only new invoices |
| OD-5 | Receiving? | Old invoices are **hidden** from Receiving's lists and Differences too; the warehouse receives them in the Invoice Tracker |
| OD-6 | Per person or for everyone? | **One system-wide switch** in Purchasing Settings, changed by an admin with a reason (in the audit trail like the area switches); not per user |
| OD-7 | When deployed? | **On** (old data shown): deploying changes nothing anyone sees; the owner switches it off when ready |
| OD-8 | Reports? | Aging, vendor statements and the CSV exports **follow the switch** and say so. The integrity checks and the nightly check always cover everything |
| OD-9 | Searching an old invoice number with the switch off? | No rows, and a line: "1 invoice from before Dec 8 matches; old data is hidden (Purchasing Settings)" |
| OD-10 | Opening an old invoice from a saved link? | It **opens**, with a note "Entered before Dec 8. Old data is hidden in lists." |
| OD-11 | With the switch on? | Old items carry a small grey **"Before Dec 8"** tag in lists |

## What is covered

| Place | With the switch off |
| --- | --- |
| Overview | What is owed, due, held, credits, paid in the last 30 days, by vendor: new invoices and their payments only |
| Invoices list, search, archived list | New invoices only; a search that matches old invoices says how many are hidden |
| Invoice page (by link) | Opens; tagged "Before Dec 8" with the note |
| Payments list, payment page | A payment, credit, refund or legacy settlement shows if it touches a new invoice, or was recorded from Dec 8 on and touches no old invoice (or still has money left to use). Old ones open by link, tagged |
| Vendor page | All vendors; balance, open invoices, statement and payments count new invoices only |
| Receiving lists, receiving page, Differences | New invoices only; an old invoice's receiving page opens by link, tagged |
| Reports | Aging, vendor statements and the three exports count new data only and say so; the integrity checks don't change |
| Never filtered | Integrity checks, the nightly check, duplicate-invoice and vendor-name checks, the Invoice Tracker, every write |

## Rules chosen while building

Small choices the decisions didn't spell out. Each follows one of them; none changes what the owner decided.

| Rule | Why |
| --- | --- |
| The cut-off is **midnight Dec 8 in New York** (05:00 UTC), compared with each invoice's `createdAt` and each payment's `postedAt` as the app stores them | OD-1. Written once in `flags/oldDataSetting.js` (`nyDayStart`); the SQL is in `shared/oldData.js`, so every screen, total and export agrees |
| The setting is one row, `old_data` in a new table `purchasingSettings` (migration 110); a change writes a `setting` row in `purchasingSettingsAudit` in the same transaction, with the reason (5 to 500 characters). Only admins change it (`PUT /api/purchasing/settings/old-data`) | OD-6. Same audit trail as the area switches. The migration's down step refuses once the setting has been changed |
| A payment shows while old data is hidden when it is applied to a new invoice, or was recorded from Dec 8 on and is applied to no old invoice, or still has money left to use. Otherwise it hides with its old invoices | OD-3. Example: $70 split $30 on an old invoice and $40 on a new one shows; the vendor statement keeps its full $70 and adds back the $30 as "Part applied to old invoices (hidden)", so it still ends at what is owed (the same way archived invoices work, R2-3) |
| A vendor's invoice count (vendor list, vendor page, vendor CSV) counts new invoices only while hidden; the list column says "Invoices since Dec 8" | OD-4. The vendor's activity log and documents are not filtered: they are the vendor's history, not invoices |
| The switch **hides, it never blocks**: an old invoice opened by link can still be paid, edited or received in Purchasing | OD-10. Accounting pays old invoices in the Invoice Tracker; blocking would be a new rule nobody asked for |
| Exports end with "CONTROL TOTAL excluding old data entered before 2026-12-08" while hidden (no comma, so the cell stays one cell in a spreadsheet) | OD-8 ("say so") |
| The archived-invoices list (the API behind Restore) follows the switch like the invoice list | OD-2 |
| A screen learns the setting from each answer (`oldData: { hidden, before }`) and from `/features` (for the page-wide notes on Reports and the vendor counts). A change reaches every server within 5 seconds (the same cache as the area switches) | Display only; every read decides on the server |
| Never filtered: the integrity checks (`/reports/controls`), the nightly check, duplicate checks, every write, and the Invoice Tracker | OD-8 |

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 8 | Decisions OD-1 to OD-11 asked one at a time; plan written | This file |
| Dec 8 | Built: the setting and migration 110, every Purchasing read (ledger, receiving, archived list, vendor counts), the exports, and the screens (Settings → Old data, the notes, the "Before Dec 8" tags, the search line, the old-record note) | Backend purchasing suite 313/313 before the new test; new `test/purchasing/ledger/old-data.test.js` 7/7; frontend unit tests 15/15; no type errors in Purchasing; lint unchanged (2 old warnings) |
| Dec 8 | Full automated suite | Backend 442/442 (old data 7/7), browser 102/102 (old data 6/6), screen kit 15/15, type check unchanged (93 old errors, none in Purchasing), lint unchanged. Nothing skipped |
| Dec 8 | Rehearsal, first on a made-up copy (9 invoices, 6 moved to Nov 20), then on the Dec 8 nightly backup | All 6 steps pass on both. The backup: 423 invoices, all entered before Dec 8; shown reads the same as Release 5 (still owed $669,639.06); hidden leaves nothing in lists and totals, every invoice still opens, 13 of 13 checks; the Release 5 code (the rollback) reads as before; 0 Invoice Tracker, stock or ledger rows changed. Decrypted copy deleted afterwards |
| Dec 8 | Deployment guide written | `DEPLOYMENT-RELEASE-5.1.md` |
| Dec 8 | `production` had moved to `b9e0904` (screen-text fixes, 4:42 PM): merged into Release 5.1, no conflicts | Browser 103/103, screen kit 15/15, type check and lint unchanged; backend unchanged by the merge (442/442 stands); the guide now expects `b9e0904` |
