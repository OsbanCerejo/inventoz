# Running Purchasing beside the Invoice Tracker

Status: accepted requirement (owner, Dec 4 2026). Reviewed snapshot: Purchasing Design Addendum, section 24.
This file is the living copy; change it in the same pull request as the code it describes.

## The rule

A record type is owned by a **service**, not by a screen. Until a record type moves, Purchasing only reads it.
When it moves, the Invoice Tracker's route for it becomes a thin client of the same service, or refuses with
409 and a message saying where to do it. No second piece of code writes the same rows by its own rules.

## 1. Stages

| Stage | Releases | Employees see | Purchasing |
|---|---|---|---|
| S0 Today | – | Invoice Tracker only | not built |
| S1 Hardening | Phase 0, Phase 1, C1–C2 | the same Invoice Tracker; receiving becomes one transaction; files private; void and correction appear | built, hidden (all flags off) |
| S2 Read-only preview | R2.1 | no change | owner and named testers; reads everything; writes only vendor profiles and terms; due dates shown as "proposed" |
| S3 Payment cutover | R2.2 | payment fields read-only, showing ledger figures; "Add payment" and "Mark paid" post through the ledger | payments for approved users |
| S4 Finance in full | R2.3, R2.4, Phase 3 | derived status includes held and credited amounts | credits, holds, dashboard, aging, exports, planning |
| S5 Receiving and entry | Phase 4 | both screens call the same services | Receiving Center, claims, entry grid |
| S6 Read-only, then retirement | owner decision | Invoice Tracker read-only (server-enforced); retirement needs separate approval | sole interface |

## 2. Shared data

- `invoiceTrackerInvoices` is the invoice table; `invoiceTrackerVendors` the vendor master. New tables reference
  their ids with `RESTRICT` foreign keys. Existing tables only gain columns.
- Receiving keeps `invoiceTrackerInboundRows`, `invoiceTrackerInboundBatches`, `Inbounds`, `Products`.
- **Item ids are not stable**: every Invoice Tracker save deletes and re-creates item rows (pinned in
  `backend/test/invoiceTracker/invoices.test.js`). New tables never reference them (ADR 017).

## 3. Write ownership

`backend/modules/purchasing/constants.js` (`WRITE_TYPES`) lists the write types; `purchasingAuthority` records the
current owner of each. IT = Invoice Tracker screen.

| Write type | S0 | S1 | S2 | S3 | S4–S5 | S6 |
|---|---|---|---|---|---|---|
| Invoice header and lines | IT direct | IT; duplicates and void via InvoiceService | IT + schedule hook | IT, no payment fields | both → InvoiceService | Purchasing |
| Shipment, tracking, item check | IT | IT | IT | IT | both → InvoiceService | Purchasing |
| Receiving (stock, Inbound, batches, log) | IT; log after commit | IT and Inbound page → ReceivingService | same | same | both → ReceivingService | Purchasing |
| Acquisition cost (vendor price, average) | PricingService after commit | CostService in the receiving transaction | same | same | same | same |
| Vendor master | IT | IT | both → VendorService | same | same | Purchasing |
| Vendor profile, terms, facility | – | – | Purchasing → VendorService | same | same | same |
| Due dates | IT `paymentDueBy` | IT | IT; obligations in shadow | ScheduleService; `paymentDueBy` projected | same | same |
| Payments | IT partial rows + status | IT | IT | both → LedgerService | same | Purchasing |
| Legacy payment fields | IT | IT | IT | projection by LedgerService only (DB guard) | same | same |
| Credits, refunds, advances, holds | – | – | – | advances: Purchasing | Purchasing → LedgerService | same |
| Proofs and attachments | IT, public folder | both → DocumentService | same | proofs attach to payments | same | same |
| Archive and restore | IT | IT | IT | IT | IT | Purchasing |
| Payment reminders | IT daily sweep | same job, capped digest | same | same job reads obligations | NotificationService replaces it in one release | same |

## 4. Unavoidable changes to shared code

1. Startup `sync()` → schema guard (R0.4). **Done in this branch.**
2. Environment switches for jobs, email, outbound network in non-production (R0.3). **Done in this branch.**
3. Close `/uploads` (R1.1).
4. IT receiving route and the Inbound page call ReceivingService (R1.2).
5. Duplicate index, void, correction, permissions (R1.3).
6. IT create and edit call ScheduleService in the same transaction (R2.1).
7. IT payment routes become ledger clients; payment fields ignored when unchanged, refused when changed (R2.2).
8. Foreign keys from new tables (R2.1); write guard trigger on legacy payment columns (R2.2).
9. `PricingService.recomputeAndPersistAveragePrice` becomes CostService (C1).

Each change is preceded by characterization tests (`backend/test/invoiceTracker/`) that record today's behaviour.

## 5. Coordinated cutovers

- **B1 Payments (R2.2, one release):** legacy settlements; migration of partial-payment rows and statuses;
  obligations authoritative; LedgerService for both screens; IT routes as clients; projection; DB guard;
  reminder job reads obligations.
- **B2 Receiving and cost (R1.2 with C1):** one transaction from either screen; no switch back, only a redeploy.
- **B3 Invoice entry (P4c):** IT create and edit move to InvoiceService in the same release as Purchasing's form.

## 6. Flags and authority (implemented, R0.6)

- `purchasingFeatureFlags`: one row per area (`overview, invoices, receiving, payments, vendors, reports,
  settings`), `mode` off/read/write, `audience` admins/named/permitted. Default: all off.
- Checked on the server by `featureFlags.requireArea(area, need)`; `/api/purchasing/features` only draws the menu.
- Admins don't bypass flags. `PURCHASING_ENABLED=false` and `PURCHASING_WRITES=false` win over the table.
- Changes: `PUT /api/purchasing/settings/flags/:area` (admin, reason required, audited in `purchasingSettingsAudit`).
- `purchasingAuthority.transfer()` needs an approval reference, supports a dry run, is audited and forward only.
  `legacyWriteGuard(writeType, message)` is the 409 refusal for legacy routes that can't be adapted.

allowed = environment switch ∧ schema guard OK ∧ flag(area) ≥ needed ∧ user in audience ∧ permission ∧
(for writes) authority(write type) = service

## 7. Rollback after new records exist

| Action | Effect | Allowed |
|---|---|---|
| Area flag off | nothing removed; IT shows projected status; IT payment buttons still post through the ledger | any time |
| `PURCHASING_WRITES=false` | new money writes refused from both screens; nothing diverges | any time |
| Redeploy previous release | older builds read; DB guard blocks their payment writes after S3 | any time |
| Return payments to old direct writes | never automatic; reverse-cutover procedure with owner approval | exceptional |
| Restore pre-release snapshot | loses later transactions | last resort, owner approval |

## 8. Known legacy behaviours found by the characterization tests

| Behaviour | Where | Consequence for validation |
|---|---|---|
| Item rows re-created on every save | PUT `/invoice-tracker/:id` | no references to item ids |
| Missing `paymentStatus` in an edit → "unpaid", due date cleared | PUT `/invoice-tracker/:id` | stops mattering at S3 |
| First payment of an invoice created as "partial" is dated with the **due** date | POST `/invoice-tracker` | payment dates of such rows are not payment dates |
| "paid" has no payment record; the detail shows the full amount as remaining | serializer | legacy settlements, not payments |
| Archived invoices can be re-entered with the same number | duplicate check | R1.3 |
| Optimistic lock has one-second resolution | `assertOptimisticLock` | ledger writes in the same second as an edit are not detected; R2.2 widens `updatedAt` |
| Vendor price, average and log written after commit | `inbound-submit` | invoice-288 class; R1.2 |
| `Inbounds.date` stored as 20:00 the previous day (UTC midnight in the fixed −04:00 session) | `createInvoiceInboundRecord` | all 5,162 IT receipts in the Nov 30 copy; compare in the app's reading, not raw SQL |
| Overdue reminders repeat every day with no end | reminder service | R1.3 digest |
| SKU merge moves vendor price rows but doesn't recalculate the stored average; the product page computes a different, live one | `routes/SkuMerge.js` | two "current costs"; in the Nov 30 copy 2 products differ and 3 have none (the "5 averages" of R1.5); CostService recomputes on merge (C1) |
| SKU merge rewrites Invoice Tracker item and inbound-row SKUs | `routes/SkuMerge.js` | an invoice can show a SKU it was never issued with; parallel validation compares by inbound row, not SKU text |
| SKU columns use two collations (6 tables `utf8mb4_0900_ai_ci`, 15 `utf8mb4_unicode_ci`) | schema | joins on SKU need an explicit `COLLATE`; new tables use `utf8mb4_unicode_ci` |
| Product edit writes stock only with the quantity the page last saw (409 when stale, 428 without it) | `PUT /products` | already safe; the average cost can't be edited there |
| Reminder job scheduled when its file loads | `index.js:10` | local and restore environments need `INVENTOZ_JOBS=off` |
