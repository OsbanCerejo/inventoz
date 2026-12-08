# Release 4: entering and editing invoices in Purchasing (cutover B3, stage S5)

Status: **live in production since Dec 8 2026**: deployed (`production` = `52cad14`) and invoice entry opened in Purchasing by the owner the same day (guide: `DEPLOYMENT-RELEASE-4.md`). Still to do: put invoice 414's file back in Purchasing, watch the first real invoice and the nightly checks, delete both snapshots about Jan 7, 2027. Built on the owner's new computer only (branch `purchasing/release4`, from
`purchasing/release3` 90d353f). Nothing in production changes until the owner approves the deployment.

## What it does, in plain words

Today invoices are typed in the Invoice Tracker. Purchasing shows them, and since Releases 2 and 3 it records every
payment, credit, refund and hold, but it can't create or change an invoice. Release 4 moves invoice entry:

- **New invoice** and **Edit invoice** in Purchasing: vendor, invoice number, order date, due date, shipment and
  received date, tracking, notes, shipping and miscellaneous, and the item lines (SKU, quantity, price).
- **The invoice file and payment proofs** are attached in Purchasing and kept private (only signed-in people with
  the right permission can open them).
- **Fixing an invoice after receiving has started** (R4-4): number, dates, shipping, miscellaneous, tracking and notes.
- **A new vendor** can be added from the invoice form, with the Vendor Master's duplicate-name check.
- **Archive and restore** an invoice from Purchasing.

Both screens save through one set of rules (`InvoiceService`), so an invoice entered in either one is the same
invoice with the same checks. This is cutover B3 in `docs/purchasing/parallel-operation.md`.

## What already exists

- The Invoice Tracker's create and edit already call Purchasing's ledger in the same transaction (terms and the
  "Which due date?" choice, the invoice total, the received date). Receiving already goes through ReceivingService.
- DocumentService (private files, type checked by content, SHA-256) exists and is used by the vendor Documents tab.
- VendorService creates vendors with aliases and a possible-duplicate check.
- Write types `invoice.header_lines`, `invoice.shipment_tracking`, `invoice.archive`, `documents.proofs_attachments`
  and `vendor.master` exist and are still owned by the Invoice Tracker (`legacy_route`).

## What Release 4 adds

| # | Part |
| --- | --- |
| 1 | Characterization tests first: what the Invoice Tracker does today on create, edit, archive, restore, files and vendor creation, including its odd rules (blank SKU lines skipped, edits after receiving silently ignored, archive with money on it allowed) |
| 2 | `InvoiceService` (create, edit header and lines, archive, restore) with today's rules unless a decision below changes one; one transaction with the ledger hooks and the receiving-row sync |
| 3 | The Invoice Tracker's create, edit, archive and restore routes become thin clients of `InvoiceService` |
| 4 | Purchasing screens: New invoice, Edit invoice, Archive/Restore, Files panel (invoice file and proofs) |
| 5 | Files through DocumentService from both screens |
| 6 | Vendor creation through VendorService from both screens |
| 7 | Archive refuses an invoice with a payment, credit or hold on it (R4-3); after receiving has started only lines and vendor are locked (R4-4) |
| 8 | New permissions to add, edit and archive invoices in Purchasing, given to nobody; admins pass (R4-2) |
| 9 | The old-files copy script into private storage, with dry run, apply and SHA-256 verify (R4-5) |
| 10 | The opening step: a script moves the five write types above to the service (dry run, apply with approval, verify; forward only), as `open-credits.js` did |

## Found while mapping the code (Dec 8)

| Finding | Where |
| --- | --- |
| Archiving doesn't look at the ledger: an invoice with payments, credits or holds can be archived, which takes it out of balances and aging (R2-3) | `routes/InvoiceTracker.js` DELETE `/:id` |
| Archive needs the `delete` permission, restore only `edit` | same file |
| Once receiving has started, the screen greys out everything except payment fields (with a message), and the server ignores any other field sent to it without an error | PUT `/:id`, `isPaymentOnlyEdit`; `InvoiceTracker.tsx` `disableNonPaymentEdits` |
| The duplicate-number check is in the app only; there is no unique key in the database | `findDuplicateInvoice` |
| Invoice files and payment proofs are stored with their full server path, and are reachable without signing in under `/uploads` (R1.1 not done yet) | `backend/index.js` |
| Shipping and miscellaneous can't be negative, so a discount can't be entered | `validateHeaderFields` |
| A line with a blank SKU is dropped without a message | `buildItems` |

## Decisions for the owner (one at a time)

| ID | Question | Status |
| --- | --- | --- |
| R4-1 | After Release 4, can staff still enter and edit invoices in the Invoice Tracker (both screens, same rules), or only in Purchasing? | **Decided Dec 8 by the owner: A.** Both screens. The Invoice Tracker's add, edit, archive and restore keep working and save through the same `InvoiceService` as Purchasing, so an invoice entered in either is the same invoice with the same checks. Nobody has to switch on deploy day. The Invoice Tracker becomes read-only later (Release 6), after receiving has moved (Release 5) |
| R4-2 | Who may enter and edit invoices in Purchasing: everyone who may do it in the Invoice Tracker today, or admins only at first? | **Decided Dec 8 by the owner: A.** Admins only at launch, as with credits in Release 3. New permissions for adding, editing and archiving invoices in Purchasing exist but are given to nobody; the owner ticks them per person on the Users page later, with no release. Staff keep entering invoices in the Invoice Tracker (R4-1) |
| R4-3 | Archiving an invoice that has a payment, credit or hold on it: refuse until the money is moved or undone, or allow it? | **Decided Dec 8 by the owner: A.** Refuse, from both screens, with a message naming the money, for example "This invoice has a $1,000.00 payment. Move or undo it first." The same for credits and holds. Invoices whose only money is a legacy settlement (marked paid in the Invoice Tracker before the Dec 7 payment move) archive as today. An invoice with no money on it archives as today |
| R4-4 | Editing an invoice after receiving has started: what may still change? Today the Invoice Tracker greys out the whole invoice ("Inbound has already started for this invoice. Only payment fields can be edited"), and since the payment move payments are recorded in Purchasing, so nothing can change | **Decided Dec 8 by the owner: A.** In both screens, item lines and the vendor stay locked once receiving has started (stock and cost were recorded against them; missing items still go through "Add items later"). The invoice number, dates, shipping, miscellaneous, tracking and notes can still be fixed. A locked field says why; the server refuses a locked change with a message instead of ignoring it |
| R4-5 | The files already uploaded (about 428: 222 invoice files and 206 payment proofs, Dec 4 counts): copy them into private storage, or leave them where they are and link to them? | **Decided Dec 8 by the owner: A.** A one-time script copies every old invoice file and proof into private storage (DocumentService): dry run, apply, verify each copy by SHA-256. Both screens then show every file from private storage. The originals stay until the owner decides to delete them; closing the public `/uploads` folder (R1.1) can follow |

## Progress

| Date | Step | Result |
| --- | --- | --- |
| Dec 8 | Full suite on 90d353f before any change (new computer: Node 26.14, MySQL 8.0.46 on 127.0.0.1:3417 with lower_case_table_names=1 and no binary log) | Backend 380 of 380, browser 86 of 86, screen kit 5 of 5, type check unchanged (93 old errors, none in Purchasing). The same as on the old computer on Dec 7. Nothing skipped |
| Dec 8 | Characterization tests of today's Invoice Tracker (create, edit, archive, restore, files, Add vendor), then its routes made thin clients of `InvoiceService` | `test/invoiceTracker/entry-before-r4.test.js` passes unchanged before and after the move of the rules; all 48 Invoice Tracker and architecture tests pass |
| Dec 8 | `InvoiceService`, Purchasing's invoice routes, permissions migration `20261208_purchasing_090`, opening script `open-invoice-entry.js` | `test/invoiceTracker/entry-after-r4.test.js` (9), `test/purchasing/invoices/release4.test.js` (6) |
| Dec 8 | Files in private storage from both screens, copy script `copy-invoice-files.js`, Purchasing's documents API refuses invoice files before the opening | `test/purchasing/invoices/files.test.js` (7), `test/purchasing/documents/documents.test.js` updated (the guard) |
| Dec 8 | Screens: New invoice, Edit invoice, Archive, Restore, Files panel in Purchasing; the Invoice Tracker's similar-vendor question and R4-4 lock | Browser test `e2e/release4.e2e.test.js` (5), screen kit `test/purchasing/entry.test.ts` (4) |
| Dec 8 | Full run on the finished build (uncommitted) | Backend 409/409, browser 91/91, screen kit 9/9, type check 93 = the same old errors as before (none in Purchasing). `e2e/due-date-choice.e2e.test.js` now waits for the Invoice Tracker's New Invoice button before clicking it (it lost that race once on a busy machine) |
| Dec 8 | Rehearsal prepared and tried on a made-up copy shaped like production (built with the code in production, 99dbacc: payment move done, credits open, old files moved away and one lost), dumped and loaded the way the nightly backup will be | All 6 steps pass. It found a bug, fixed: a copied file's upload time was written in the computer's time zone instead of the app's -04:00 (one hour off here; four on a server that runs on UTC). `documentService.js` now uses `core/cost/sqlTime.js`; `files.test.js` checks a winter time (it failed before the fix, passes after). The old test used an October date, when New York's offset happens to equal -04:00. Backend 409/409 after the fix. The same mistake in the ledger's save stamp (Release 2) is harmless and recorded as FB-017 |
| Dec 8 | Rehearsal on the Dec 8 nightly backup (`inventory-20261208-081505Z`, database only: the owner chose not to download the old files; scratch copy dropped afterwards) | All 6 steps pass. Loaded in 31 seconds, every table's row count equal to the file (100 tables, 1,177,365 rows). The backup predates the credits opening (Dec 8, about 10:20 AM), so credits were opened first, as production did. (1) Only migration 090 pending; the 3 permissions given to nobody. (2) 423 invoices (20 archived, 364 with receiving started), 63 vendors: every invoice read through the Invoice Tracker with the code in production (99dbacc) and with Release 4 gives identical answers; Purchasing refuses invoice entry and invoice files; 13 of 13 checks. (3) Old files: 447 (228 invoice files, 204 old proof images, 15 payment proofs) on 243 invoices, none on this computer, so none copied here and all accepted for the rehearsal only; in production `copy-invoice-files.js --dry-run` shows which are found. (4) The real opening script: dry run "Nothing blocks the opening", refused without approval, apply in 0.1 seconds, a second apply changes nothing, verify ok, 5 audit rows. (5) 0 Invoice Tracker rows changed; still owed $669,639.06 before and after (as on Dec 7); 13 of 13 checks; every invoice reads the same apart from its file fields, which differ only where a file was not copied here. (6) With invented values on a real vendor and product: added in Purchasing ($29.68, shown the same in the Invoice Tracker, scheduled), duplicate number refused, edit with stale save refused; on a real received invoice lines refused (`locked_after_receiving`) and a note saved with nothing else changed; archive refused with a $1.00 payment; archive and restore; a real invoice paid before the move archived and restored with the amount owed unchanged; a file added, opened (same bytes) and removed; a similar vendor name asks first; no other row changed; 13 of 13 checks |
| Dec 8 | Suite on `4270fbe` (what goes to `production`); deployment guide `DEPLOYMENT-RELEASE-4.md` written. The owner skipped the local try | Backend 409/409, browser 91/91; screen kit 9/9 and type check unchanged since `1d206bc` (no frontend change) |
| Dec 8 | Part A by the owner: snapshot, `purchasing/release4` pushed to `production` (`99dbacc..52cad14`), migration 090, restart, frontend, smoke check | Done as the guide expects |
| Dec 8 | Part B by the owner: snapshot, then `copy-invoice-files.js` | Dry run: 449 old files (229 invoice files, 220 payment proofs; 2 more than in the morning's backup), 443 to copy, 5 not found, 1 refused. The 5 not found are 4 proof images (invoices 94, 99, 101, 103) and invoice 103's invoice file, all uploaded Apr 24 to 28, 2026, and missing from the server's disk (probably lost before the uploads volume existed). The refused one is invoice 414's invoice file (uploaded about Nov 25): its content isn't really a PNG, so the copy refuses it; the owner saved it to put it back through Purchasing's Files panel. The owner accepted those 6 as not copyable (approval `owner-2026-12-08`); then 443 copied, and verify ok |
| Dec 8 | Part B by the owner: `open-invoice-entry.js` | Dry run: payment move done, no old file without a copy, 6 accepted as not copyable, 13 of 13 checks, 0 Invoice Tracker fields would change, "Nothing blocks the opening." Apply (approval `owner-2026-12-08`) and verify ok. Screen checks (old files open in both screens, the receiving-started note, New invoice, Edit, Archive, Files panel, 13 of 13 integrity checks): all as expected. **Invoice entry is open in Purchasing (admins only)** |

## What was built

**Rules (one place, both screens).** `backend/modules/purchasing/invoices/invoiceService.js` holds add, edit, archive
and restore; `rules.js` holds the Invoice Tracker's checks, moved unchanged. The Invoice Tracker's routes call it
(source `invoice_tracker`), Purchasing's routes too (source `purchasing`). Until the opening step has run nothing
changes for anyone: the Invoice Tracker works exactly as before (the characterization tests prove it), and Purchasing's
add, edit and archive answer "still added and edited in the Invoice Tracker".

**After the opening (both screens):**

- R4-3: archive is refused while a payment, credit or hold is on the invoice, with the amount in the message.
- R4-4: once receiving has started, the vendor and item lines are locked. The shipment status and item check are
  locked too: receiving started only because the shipment was marked received and the items verified, and changing
  either afterwards would contradict stock already taken in. Everything else can be fixed. The server refuses a locked
  change with a message (`locked_after_receiving`) instead of ignoring it; the Invoice Tracker greys out only those
  fields and says why.
- A typed new vendor name goes through the Vendor Master: a name or alias of an existing vendor is that vendor; a
  similar name asks "Is this a different vendor?" first (Invoice Tracker's Add Vendor and its invoice form); an
  inactive vendor takes no new invoices.
- Every add, edit, archive and restore is in Purchasing's audit trail (`invoice.created`, `.edited`, `.archived`,
  `.restored`, with the screen it came from).

**Purchasing screens** (Invoices area, admins only until the owner ticks the new permissions):

- "New invoice" on the invoice list; "Edit invoice", "Archive" and "Restore" on the invoice page.
- The form chooses the vendor from Purchasing's vendors, takes lines with SKU, quantity and unit price (a line without
  a SKU is refused, not dropped), shows the total, and sends money in whole cents. An edit sends only what changed,
  with the save stamp it loaded; if someone saved in between, it says so and offers to load what is saved.
- The due date typed on the invoice is asked only when adding; after that due dates belong to the payment schedule.
- A Files panel on the invoice page: the invoice file and payment proofs, add, open (recorded), remove with a reason.

**Files (R4-5).** After the opening, the Invoice Tracker's file buttons keep working, but the files are kept in private
storage through DocumentService: nothing is written to `uploads/` and nothing is deleted from disk (a removal keeps the
file and the reason). Both screens show the same files. The old single "payment proof image" is listed with the
payment proofs. Before the opening, Purchasing refuses invoice files (they are still the Invoice Tracker's).

`scripts/purchasing/copy-invoice-files.js` copies the old files before the opening:

- `--dry-run`: how many old files, how many already copied, what would be copied, what can't be found on disk, what
  private storage refuses (content not matching its type), and copies whose original was replaced since.
- `--apply`: copies what is missing with its original name, upload time and uploader; safe to run again.
- `--verify`: every old file has one copy and the bytes match (SHA-256), against the original too.
- `--accept-not-copied --approval <ref> --reason "<why>"`: added during the build. A file that is gone from disk or
  unreadable would otherwise hold up the opening forever. The owner accepts those files as not copyable (one audit
  event each); it was unreadable before the move too. The opening's dry run shows how many were accepted.
- `--uploads-dir <folder>`: where to look when the stored path is from another server (the database keeps the full
  path the file had when it was uploaded).

## Going live (done Dec 8 2026; see Progress)

In this order, on the production server, in the backend folder:

1. Deploy the code. The migration adds the three permissions (given to nobody). Nothing else changes yet.
2. `node scripts/purchasing/copy-invoice-files.js --dry-run`, then `--apply`, then `--verify`. If the dry run lists
   files that can't be found or are refused, find them first; only if they are really gone, accept them with
   `--accept-not-copied`.
3. `node scripts/purchasing/open-invoice-entry.js --dry-run`: it must say "Nothing blocks the opening."
4. `node scripts/purchasing/open-invoice-entry.js --apply --approval <ref> --reason "<why>"`, then `--verify`.
   Forward only: there is no command to close it again.
5. Admins can then add and edit invoices in Purchasing; the owner ticks "Invoices: add / edit / archive and restore
   invoices in Purchasing" for anyone else on the Users page.
