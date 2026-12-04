# Purchasing build, Dec 4 2026: work packages

Owner instruction (Dec 4): build as much of the approved Purchasing scope as can be done reliably today, **local
only**, with thorough automated tests. No production access, deployment, migration, repair or change of write
ownership. The approved baseline is the Design Specification plus Design Addendum rev 2.1
(`docs/purchasing/parallel-operation.md`, ADRs in `docs/purchasing/adr/`).

## Rules for every package (non-negotiable)

- **Folder:** `C:\Inventoz\inventoz\.claude\worktrees\purchasing-phase0` (branch `purchasing/phase0`, uncommitted).
  - Never commit, push, stash, checkout, reset or clean.
  - Never touch `C:\Inventoz\inventoz` itself (the owner's checkout).
- **Running backend code:** prefix commands with `NODE_PATH=C:/Inventoz/inventoz/backend/node_modules` (the worktree's
  tracked node_modules is incomplete).
- **Your test database only:** `TEST_DATABASE_URL=$(cat C:/Users/11ame/AppData/Local/Temp/claude/90820b4c9c0e76e9/3111f619-f05d-47cb-ae69-0cc45c8e1f51/scratchpad/phase0/test-db-url-<pkg>.txt)`
  where `<pkg>` is `vendor`, `ledger`, `ops` or `ui`.
  - Never use another package's database or any other database.
  - Never print the URL (it holds a local test password).
  - The harness (`backend/test/support/env.js`) refuses anything that isn't local and named `*_test`. It also blocks outbound network, email and scheduled jobs.
- **No production, no secrets:**
  - Never read `.local/production*`, any `.env`, or OneDrive backups.
  - Never start `backend/index.js` outside a test harness.
  - Never contact any external service.
  - All fixtures are fictional, including bank details (use obviously fake numbers such as `000123456789`, routing `011000015`).
- **No new npm dependencies.** Everything you need is installed: express, sequelize, mysql2, multer, node:test, node:crypto. If you truly need one, stop and say so in your report.
- **File ownership is exclusive.**
  - Edit only the files listed for your package.
  - Shared files are owned by the lead (`backend/migrations/*`, `backend/modules/purchasing/{shared,http,flags}/*`, `modules/purchasing/index.js`, `constants.js`, `backend/test/support/*`, `backend/index.js`, `package.json` files). Do not edit them.
  - If you need a schema or shared change, put the exact change (SQL or code) in your final report and work around it in the meantime (for example, skip only that test, with a clear `todo` reason).
- **Schema** (already migrated, read the files):
  - `20261204_purchasing_010_vendor_master.js`: vendor master, contacts, addresses, agreements, banking, documents, events.
  - `..._020_ledger.js`: requests, terms, obligations, transactions, applications, holds, externalRefs.
  - `..._030_notifications.js`: messages, deliveries.
  - `..._040_permissions_and_flags.js`: the permission catalog, plus the `vendor_banking` capability flag.
- **Use the shared toolkit** (`backend/modules/purchasing/shared/`):
  - `money.js`: integer cents in JavaScript, DECIMAL in SQL (`toCents`, `toDecimal`, `splitCents`).
  - `db.js`:
    - `withTransaction`: READ COMMITTED, retries deadlocks;
    - `runCommand`: idempotent command; the request id comes from the `Idempotency-Key` header or `body.requestId`;
    - `recordEvent`: append-only audit; masked values only;
    - `httpError(status, message, code)`.
  - `access.js`: `guard(featureFlags, { area, need, resource, action })` on every route: flag plus permission, on the server.
- **Conventions:**
  - Services are factories `createXService({ sequelize, ... })` using SQL with replacements (no models in `backend/models/`).
  - Lock order: vendor → invoice → obligations (id ascending) → transactions (id ascending) → products (SKU ascending).
  - API money fields are integers named `...Cents`.
  - Error JSON is `{ error, code }` (the router's handler formats it). Raise `httpError`.
  - Write a `recordEvent` for every change, inside its transaction.
  - Nothing outside `backend/modules/purchasing` may require module internals; export through your package's `public.js`.
- **Tests:**
  - Use `node:test` against real MySQL.
  - Start each file with `require('../../support/env')` (adjust the depth). Then use `prepareDatabase()`, `reset()` (`beforeEach`), `loadModels()` and `startApp` from `test/support`.
  - Cover failures and edge cases, not only the happy path.
  - Run your package's tests, then the full `npm test` (from `backend`) with **your** database, before finishing.
  - Never skip, weaken or delete a test to get green. A known defect that you fix gets its characterization test updated, with the reason written next to it.
- **Final report** (your last message), short:
  - files created or changed;
  - exact test commands and their pass, fail and skip counts;
  - what is not done and why;
  - any shared change you need, with exact code.

## Package V: Vendor Master

**Owns:** `backend/modules/purchasing/vendors/**`, `backend/modules/purchasing/documents/**`, `backend/core/crypto/**`,
`backend/core/contact/**` (phone normalization), `backend/test/purchasing/vendors/**`, `backend/test/purchasing/documents/**`.
Routes mount at `/api/purchasing/vendors` and `/api/purchasing/documents` (router stubs exist). Flag area `vendors`
(banking: capability `vendor_banking`, which must be in write mode for any banking change).
Permissions: `vendors.view/create/edit/merge`, `vendorTax.view`, `vendorBanking.view/edit/approve`, `purchasingDocuments.view/financial/upload`.

Requirements:

1. **The vendor is a first-class entity.** `invoiceTrackerVendors` is the one canonical table (same ids; never create another vendor table).
   - Create needs only a name. Everything else is optional. Status is `prospective` or `active` (default `active`).
   - Normalize names exactly as the Invoice Tracker does (`routes/InvoiceTracker.js` `normalizeVendorName`: trim, collapse spaces, lower case), so an invoice typed with that name finds the same vendor.
   - **Vendor code** in the API = `vendorCode ?? 'V' + id padded to 5 digits`. Vendors created by the Invoice Tracker have no `vendorCode`; that is fine. A custom code must be unique and may not look like another vendor's derived code.
2. **Duplicate control:**
   - an exact `normalizedName` match, or an alias match, → 409 with the existing vendor;
   - "similar" names (letters and digits only, compared) → `possibleDuplicates` in a 409 `possible_duplicate`, unless `confirmNotDuplicate: true` is sent.
   - Aliases are unique across vendors and may not equal another vendor's `normalizedName`.
3. **Search and filter:** text over name, legal name, code, aliases and contact emails; status; category; paging; sort.
4. **Update** with optimistic concurrency (`expectedUpdatedAt`). Deactivate and reactivate keep all history; deactivation needs a reason. Purchasing must refuse new invoices for inactive vendors (expose `assertVendorUsable(vendorId)` in `public.js`). The Invoice Tracker is not changed.
5. **Merge** (permission `vendors.merge`, reason required). A dry-run endpoint lists what would move.
   - Lock both vendors in id order.
   - Repoint `invoiceTrackerInvoices.vendorId` and set their `vendorName` to the target's name.
   - Move contacts, addresses, notes, documents and aliases. The source's name becomes an alias of the target. The source gets `status='merged'` and `mergedIntoVendorId`.
   - Source agreements stay as history; source bank accounts move as `inactive` and `unverified` (never trusted automatically).
   - **Refuse (409) if the source has any ledger rows** (`vendorTransactions`, `invoiceObligations`); that case comes later.
   - Every step writes an event.
6. **Contacts:**
   - many per vendor, with several roles (`vendorContactRoles`), active or inactive, and at most one primary per vendor (enforce in the service);
   - email validation, and phone numbers normalized to E.164 (`core/contact/phone.js`; default country US, so `(305) 555-0100` becomes `+13055550100`; refuse invalid numbers);
   - a WhatsApp number is stored, but never assumed to be authorized for messaging;
   - subscriptions (topic × channel, with consent source and time, opt-out) via `vendorContactSubscriptions`. Expose `getRecipients(vendorId, topic, channel)` in `public.js`: active contacts subscribed and not opted out.
7. **Addresses:** many per vendor, typed; one active default per type (the database enforces it; the service unsets the old default in the same transaction).
8. **Purchasing profile:** get and put.
9. **Agreements** (effective-dated, never edited in place):
   - creating a terms or credit agreement supersedes the previous active one of the same kind (`effectiveTo` = the day before the new `effectiveFrom`, status `superseded`);
   - a future-dated agreement can be cancelled;
   - validate `termsJson`: `{schemaVersion:1, type: net|prepaid|due_on_receipt|fixed_date|installments|deposit_balance, netDays, basis: invoice_date|order_date|ship_date|received_date, fixedDate, installments:{count, intervalDays, firstDueDays}, depositPercent}`;
   - expose `getEffectiveTerms(vendorId, onDate, {transaction})` and `getCreditFacility(vendorId, onDate, {transaction})` in `public.js` for the ledger;
   - credit confirmations: add and list (the latest is the "last vendor-confirmed available credit", shown with its age).
10. **Tax id:** stored encrypted. Responses show only the last 4. The full value needs `vendorTax.view` and a reason, and is audited (a `recordEvent` without the value).
11. **Banking** (`core/crypto`): AES-256-GCM with a random 12-byte IV per value and the key version stored.
    - **Key:** `PURCHASING_ENCRYPTION_KEY` (base64, 32 bytes) from the environment, never from the database. With no key, every banking and tax-id endpoint answers 503 `encryption_unavailable`.
    - **Masking:** account, routing and IBAN show last 4 by default.
    - **Change request:** creates `pending_approval` (`vendorBanking.edit`).
    - **Approve** needs `vendorBanking.approve` from a *different* user (the database CHECK enforces it too). Approving a replacement supersedes the previous active default.
    - **Other actions:** reject (reason), verify (method, date, by) and deactivate.
    - **Reveal full details:** a separate endpoint (`vendorBanking.view`, reason required), with a row in `vendorBankingAudit` for every reveal and every change.
    - **Never** put full values in responses (except reveal), events, logs, errors or exports. Add a test that captures `console.*` output and audit rows during banking operations and asserts the fictional full numbers never appear.
    - Everything in banking requires capability `vendor_banking` (read to view masked, write to change).
12. **Documents** (`modules/purchasing/documents`, a `DocumentService` any package can use through `public.js`):
    - **Upload** (multer, memory or temp) to `PURCHASING_DOCUMENT_ROOT` (default `backend/uploads/.purchasing-private/<yyyy>/<mm>/<random>`), with sha256 and size recorded.
    - **Limits:** a 20 MB limit and a mime allowlist (pdf, png, jpeg, webp, xls, xlsx, csv, doc, docx, txt).
    - **Sensitivity by kind:** `w9`, `tax` → tax; `banking_instructions` → banking; `credit_application`, `credit_agreement`, `statement`, `vendor_invoice`, `payment_proof`, `credit_memo`, `remittance` → financial; others → normal.
    - **Download** streams the file after the permission check for its sensitivity (banking: `vendorBanking.view` and the capability on). Sensitive reads are audited.
    - Soft delete with a reason; list by owner.
    - **Test proof:** mount `express.static(<uploads>)` exactly as `backend/index.js:171` does today and prove `/uploads/.purchasing-private/...` returns 404 (express ignores dot-directories), so these files are never public even before R1.1 closes `/uploads`.
13. **Notes and activity:** notes (add, soft delete); activity = `purchasingEvents` for the vendor, newest first, paged, masked.
14. **Invoice Tracker compatibility tests:**
    - a vendor created here is found by the Invoice Tracker's create route when an invoice is typed with its name (same id);
    - a vendor auto-created by the Invoice Tracker appears in the vendor list with its derived code;
    - deactivating or merging never breaks opening existing invoices.
15. **Required tests:** owner list §15. Create without an invoice; invoices for existing vendors; duplicates; aliases; deactivation; merge; multiple contacts, addresses and bank records; changing default terms; preserved invoice terms (the ledger's snapshot: test that a new agreement doesn't change an older agreement's row); historical agreements; credit limits; document access restrictions; banking encryption at rest (read the raw column: ciphertext, not plain text); unauthorized banking access; approval controls; no exposure in logs or exports; existing vendor ids and relationships preserved.

## Package L: Ledger, balances and reports

**Owns:** `backend/modules/purchasing/ledger/**`, `backend/test/purchasing/ledger/**`, `backend/scripts/purchasing/**`.
Routes mount at `/api/purchasing/` (stub `ledger/router.js`); don't use `/vendors/...` paths (Package V owns them): use
`/balances/vendors/:id`, `/statements/vendors/:id`. Areas: `invoices`, `payments`, `overview`, `reports`.
Permissions: `payments.view/record/reverse`, `credits.record`, `holds.manage`, `costs.view`.
Reference model: the approved Finance Prototype engine, `C:/Users/11ame/AppData/Local/Temp/claude/90820b4c9c0e76e9/3111f619-f05d-47cb-ae69-0cc45c8e1f51/scratchpad/fin/engine.js` and `seed.js` (a browser-style script exposing `FinEngine` and `FinSeed`). Copy them into `backend/test/purchasing/ledger/reference/` and load them in tests.

Requirements:

1. **Terms snapshot and schedule** (`invoiceTerms`, `invoiceObligations`):
   - **Capture:** `captureTerms(invoiceId, {override?})` uses the vendor's effective terms on the invoice's `orderDate` (call Package V's `public.js` `getEffectiveTerms`). Until that exists, read `vendorAgreements` directly with the same rules: latest active `kind='terms'` with `effectiveFrom <= date` and `(effectiveTo IS NULL OR effectiveTo >= date)`.
   - **Basis dates:** `invoice_date` and `order_date` both use `orderDate` (the Invoice Tracker has no separate invoice date; document it). `received_date` uses `receivedDate`; while it is null, the due date is null with reason "waiting for received date". `ship_date` has no data today, so it is treated as null.
   - **Amount:** the invoice total in cents = Σ items (unitPrice × qty) + shipping + misc, computed exactly as `computeInvoiceGrandTotal`.
   - **Types:** net; prepaid (due on order date); due_on_receipt; fixed_date; installments (split with `splitCents`); deposit_balance.
   - **Reschedule:** paid rows untouched; a partly paid row is split into a paid part and an open part; unpaid rows superseded; new rows carry exactly the open remainder; applications are never moved.
   - **`syncInvoiceTotal(invoiceId)`** when the invoice total changes: a reduction below the applied amount is refused with 409 `below_applied`.
   - The Invoice Tracker is **not** wired to this today (write authority stays with the legacy route). Purchasing calls it.
2. **LedgerService commands.** All go through `runCommand`, take the vendor row lock first, validate from sums of rows, recalculate the maintained totals by SUM after writing, and write events.
   - `recordPayment`:
     - fields: vendor, amount, date, method, reference;
     - allocations by obligation, or by invoice with the oldest due date first, skipping held amounts;
     - any remainder stays unapplied as an advance;
     - allocations can't exceed the open amount or the payment's unapplied amount, and can't cross vendors.
   - `allocate` (an existing payment, credit or advance).
   - `unallocate` (an application, with mode and reason).
   - `recordCredit`: category, memo number unique per vendor, links, optional allocations.
   - `recordRefund`: of a credit or advance, up to its unapplied and unrefunded amount.
   - `reversePayment`: mode `failed` or `reversed`; reverses its active applications; the reason is kept.
   - `reverseCredit`.
   - `placeHold` and `releaseHold`. Holds never change what is owed; they withhold from the earliest-due amount, or from one obligation.
   - `recordLegacySettlement` (migration use, fully applied).
3. **Reads** (`public.js` exposes them as the PurchasingQuery facade):
   - **`invoiceSummary`:** total, applied by type, open, held, payable now. It also returns the **legacy status projection** (paid, partial, credit, unpaid, per addendum §24.5) as a computed value only. **Never write the Invoice Tracker's payment columns.**
   - **`vendorBalance(vendorId, {asOf})`:**
     - outstanding and overdue;
     - buckets: overdue, today, 1–7, 8–30, more than 30, no due date;
     - held amounts, unapplied credits and advances;
     - net exposure, with the vendor's exposure basis;
     - credit limit utilization (credit facility from Package V, or read `vendorAgreements`);
     - the last confirmed available credit and its age.
   - **`dashboard({today, paidDays})`.**
   - **`aging({asOf})`:** a replay by dates. Applications count from their `appliedOn`; reversals count only from the date they happened.
   - **`statement(vendorId, from, to)`.**
   - **`controls()`:** the 10 invariants of the reference engine. Every maintained total equals its SUM; no obligation is over-applied; no transaction is over-applied; applications and obligations belong to the same vendor; and so on.
4. **Routes:**
   - `GET /invoices`: list from the Invoice Tracker tables with financial columns and filters;
   - `GET /invoices/:id`;
   - `POST /invoices/:id/terms`;
   - `GET|POST /payments`, `POST /payments/:id/allocations`, `POST /payments/:id/reverse`, `POST /applications/:id/reverse`;
   - `POST /credits`, `POST /refunds`;
   - `POST /holds`, `POST /holds/:id/release`;
   - `GET /balances/vendors/:id`, `GET /statements/vendors/:id`;
   - `GET /dashboard`, `GET /reports/aging`, `GET /reports/controls`;
   - CSV exports `GET /exports/{payments,open-obligations,aging}`, with the control total in the last row.
5. **Legacy settlements dry-run:** `backend/scripts/purchasing/legacy-settlements.js --dry-run` reads the Invoice Tracker's payment fields and partial-payment rows from the configured database, and prints a reconciliation report:
   - original status, derived status, proposed legacy settlements and differences;
   - a flag on invoices created as partial whose first payment is dated with the due date (a known legacy issue).
   - It writes nothing. Test it against fixtures.
6. **Required tests:** owner list §16, plus:
   - every scenario in the reference seed;
   - a property test with random command sequences applied to both the reference engine and the database services, comparing balances and controls after every step (default 300 steps, `LEDGER_PROPERTY_STEPS` for more);
   - concurrency with real parallel connections: two payments to one obligation, payment and credit to one obligation, allocation during a reversal, double submit;
   - failure injection (an error mid-command rolls everything back);
   - performance: dashboard under 500 ms with 5,000 invoices (bulk-insert fixtures with SQL);
   - legacy Invoice Tracker edits after payments: total reduced below applied → `syncInvoiceTotal` refuses.

## Package O: Atomic receiving, cost service v0, notifications core

**Owns:** `backend/modules/purchasing/receiving/**`, `backend/core/cost/**`, `backend/core/notifications/**`,
`backend/test/purchasing/receiving/**`, `backend/test/core/**`. It is also the **only** package allowed to edit these legacy files:
- the `inbound-submit` handler in `backend/routes/InvoiceTracker.js`;
- `backend/routes/Inbound.js`;
- `backend/test/invoiceTracker/receiving.test.js`;
- the inbound submit call in `frontend/inventory-helper/src/pages/InvoiceTracker.tsx`.

1. **R1.2 atomic receiving** (addendum §15, Phase 1 review doc). `ReceivingService.submitInboundRows({invoiceId, rowIds, actor, requestId})` does the whole receipt in one transaction:
   - **Order of work:** lock the invoice, then its rows, then the products (SKU ascending); create the batch; Inbound records (findOrCreate on the existing `INVTRACK-<invoice>-<row>` key); the quantity update exactly as today (respecting `skipQuantityOnInbound`); row status; the vendor price record and average; the activity log row; recompute the invoice's inbound status.
   - **Cost:** the vendor price record and the average go through `core/cost` `CostService.recordAcquisition(transaction, {...})`, reproducing `PricingService.createPrice` and `recomputeAndPersistAveragePrice` exactly (same fields, same weighted-average formula, same rounding) but inside the transaction, with the product lock held.
   - **Idempotency:** `runCommand` when a request id is given (the `Idempotency-Key` header). Without one, still atomic.
   - **Legacy handler:** the Invoice Tracker handler becomes a thin client through `modules/purchasing/index.js` (`receiving` → your `public.js`), with the same response shape as today.
   - **Frontend:** the Invoice Tracker page sends an `Idempotency-Key` that is generated per submit and reused on a retry.
   - **Inbound page:** apply the same treatment to the Inbound page route if it writes stock and price (read it first). Keep its responses unchanged.
2. **Tests:**
   - rewrite the pinned defect test (a pricing failure now rolls everything back, the employee gets an error, and stock, Inbound and log are unchanged), with the reason in a comment;
   - all other characterization tests stay green unchanged;
   - new: an Idempotency-Key replay; two parallel submits of the same rows (stock changes once); another connection holding the product row lock (`SELECT … FOR UPDATE`) while a receipt runs, so the receipt waits and then succeeds; failure injection at each step (Inbound, quantity, price, log) with full rollback;
   - a 300-line receipt commits in under 2 s; the average equals the old `PricingService` formula to the cent on randomized data; the Inbound page's behaviour stays the same.
3. **Notifications core** (`backend/core/notifications`, channel-independent, owner requirement §10–§13):
   - **`enqueue(transaction, {...})`:** fields `topic`, `dedupeKey`, `entityType`, `entityId`, `vendorId`, `templateKey`, `payload` and `recipients: [{channel, recipientType, recipientId, address}]`, written in the caller's transaction (rolls back with it).
     - A duplicate `dedupeKey` is a no-op.
     - The payload is checked: keys or values that look like bank, account, routing, IBAN, password or token data are refused.
   - **`processDue({limit, now})`:** a worker using `FOR UPDATE SKIP LOCKED`, retries with backoff and a max attempts value, then `failed`.
     - Channel adapters live in a registry: `email` wraps `Services/EmailService.sendEmail`; `in_app` marks it delivered.
     - `whatsapp` and `sms` have no adapter today, so their deliveries are marked `suppressed` with "channel not configured". Adding a provider later is one adapter.
   - **`startWorker()`:** an interval, started only when called. The lead wires it in `index.js` later behind `INVENTOZ_JOBS` and `NOTIFICATIONS_WORKER=on`.
   - Existing email reminders are **not** changed.
   - **Tests:** rollback with the business transaction; dedupe; two workers in parallel send each delivery once; retry then failure; suppressed channels; payload redaction; email through the side-effect guard (the guard drops it and the delivery is recorded as sent).

## Package U (second wave): Purchasing screens and end-to-end tests

**Owns:**
- `frontend/inventory-helper/src/purchasing/**` (except `ui/`: extend the kit only by adding new files);
- `frontend/inventory-helper/src/components/NavBar.tsx` (only to add the Purchasing and Vendors entries);
- `e2e/*.e2e.test.js` (new files; don't edit `e2e/smoke.e2e.test.js` or `e2e/support/*` except to add helpers in a new file).

Uses the APIs built by V (`/api/purchasing/vendors`, `/api/purchasing/documents`) and L (`/api/purchasing/invoices`,
`/payments`, `/credits`, `/holds`, `/balances/vendors/:id`, `/dashboard`, `/reports/*`, `/exports/*`). Read their routers and
tests first; never change backend code (report needed backend changes instead).

1. **Menu.** "Purchasing", and "Vendors" as a shortcut into Purchasing → Vendors, appear in the main navigation only when
   `/api/purchasing/features` says an area is readable for this user. Checked once after login and on focus; failure = hidden.
2. **Screens.** Use the UI kit (`src/purchasing/ui`): DataTable, FilterBar, SideDrawer with its unsaved-changes guard, KpiTile,
   StatusChip, PageHeader, and money in cents formatted by `formatCents`. Every money figure comes from the API, never added up in
   the browser. Each screen shows loading, empty and error states.
   - **Vendors:** list (search, status and category filters, saved views); create drawer (name only required; duplicate
     and possible-duplicate responses shown with a link to the existing vendor; "create anyway" for a possible duplicate);
     detail with tabs:
     - General: edit, deactivate or reactivate, aliases, code;
     - Contacts: roles, E.164 phone shown formatted, subscriptions;
     - Addresses: defaults per type;
     - Terms and credit: agreement history and new agreement; credit confirmations with age; utilization from `/balances`;
     - Banking: masked; reveal with a reason; request change; approve or reject for a second user; hidden when the
       `vendor_banking` capability is off;
     - Documents: upload, list, open, with the sensitivity shown;
     - Notes and activity;
     - Financial summary: outstanding, overdue, credits and advances, drill-down to invoices.
   - **Invoices:** list with financial columns (total, paid, credits, open, held, next due, status chips for shipment,
     receiving and payment, plus the legacy status beside the derived one) and filters; detail with the schedule, applications
     (including reversed ones), holds, terms snapshot, documents, activity, and a link "Edit in Invoice Tracker" (invoice entry
     stays there, §24).
   - **Payments:** list. "Record payment" drawer:
     - vendor, amount, date, method, reference;
     - suggested allocation oldest-due first, skipping held amounts, with manual edits;
     - the remainder shown as an advance;
     - a client-generated `Idempotency-Key` per drawer, reused on retry;
     - the unsaved-changes guard.

     Also: reverse or fail (with permission and reason).
   - **Credits:** record a credit (category, memo number, links) and apply it to invoices; refunds.
   - **Overview:** the six due buckets, held, unapplied credits and advances, paid in the last 30 days, a by-vendor table;
     every figure opens the rows behind it.
   - **Reports:** aging as of a date, controls (reconciliation), CSV exports.
3. **Browser tests** (headless Chrome, `e2e/support`: `start({seed})`, `login`, `launch`). Owner list §18:
   - login; Invoice Tracker access; Purchasing navigation;
   - vendor creation and editing; vendor search;
   - invoice filtering;
   - partial payment; multi-invoice payment allocation; credit application;
   - outstanding balance drill-down;
   - document upload and authorized access;
   - permission-based visibility (a clerk without permissions sees nothing; a user with `payments.view` but not `record`
     sees no Record button and gets 403 if the request is forced);
   - error handling (the API refuses an over-allocation and the screen shows the message);
   - unsaved-changes protection;
   - desktop 1366 and tablet 1024 (no sideways scroll).

   Each money test checks that the figures on screen equal the API's figures, by calling the API in the test.
