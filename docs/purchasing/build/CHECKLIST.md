# Purchasing build checklist (Dec 4 2026)

Local only, branch `purchasing/phase0`, uncommitted. Updated as work packages land.

## Done and tested

| Item | Evidence |
| --- | --- |
| Phase 0 foundation: harness, safety rails, schema guard, flags, write authority, document checks, restore kit, UI kit | 63 backend tests, 5 UI-kit tests, restore rehearsal 14/14 |
| Database schema for vendor master, ledger, notifications, permissions (migrations 010–040) | Applied by every test run on a fresh database; down steps refuse to drop data |
| Shared toolkit: money in cents, idempotent commands, deadlock retry, append-only audit, flag+permission guard | 8 tests, including two identical submissions racing and the audit trail refusing edits and deletes |
| Permission catalog in the test baseline (111 production permissions, no grants) | Baseline regenerated from the Nov 30 copy |
| Browser test harness: real backend + production frontend build + headless Chrome, side effects off | 6 browser tests: login, Invoice Tracker as today, Purchasing hidden until enabled, gallery absent from production, tablet width, no page errors |
| Gallery gated on the build mode, not NODE_ENV | Found by the browser tests: a build with an unexpected NODE_ENV included it |
| `/uploads` access counts (R1.1 14-day check): daily counts by folder, referring site, client and status in `uploadsAccessDaily` (migration 050); no IPs or user ids | 7 tests: files served byte-for-byte as before, exact counts across writes, missing table and half-failed writes lose nothing and double-count nothing, bounded memory, odd input never breaks a request. Runbook `runbooks/uploads-access.md` |
| Nightly encrypted database backup (I-2) in `ops/db-backup`: mysqldump 8.4.8 → gzip → OpenPGP to the owner's public key → S3 (write-only IAM user) | 14 unit tests, plus request signing checked against AWS's own test suite (11 cases). 8 Docker end-to-end tests on MySQL 8.4.8 with lower_case_table_names=1, the production schema and 100,000 awkward rows, plus a `listing_mgmt` database built like LM's (guard trigger, stored procedure, view reading `inventory`), logged in with only the runbook's grants: backup of both databases, LM's procedure, trigger and view restored and working, decrypted with the private key, restore-kit row counts equal the source, restored copy identical by CHECKSUM TABLE on all 70 tables, plus trigger, view and generated column; wrong password, wrong key, S3 500 (retried) and 403 (not retried), unknown host, incomplete settings. Finding: without `SHOW_ROUTINE`, mysqldump silently drops stored procedures and still exits 0; the job now refuses to run without that grant (tested). No secret in any log or status file; scratch folder empty afterwards. Restore kit now reads `.sql.gz` (test added) |

## In progress (parallel packages)

| Package | Scope | Status |
| --- | --- | --- |
| V Vendor Master | Vendors, aliases, duplicates, merge, contacts, addresses, agreements, credit confirmations, tax id, banking (encrypted, maker-checker, flagged off), documents, notes, activity | **done, verified by the lead**. 73 package tests; 91 rerun independently, all passing. Encrypted at rest (raw columns hold ciphertext). Requester can't approve their own bank change (the database refuses too). Full numbers never in logs, SQL log, events, audit, exports or responses except the audited reveal. Document access follows sensitivity. Express's static serving shown to expose dot-folders: fixed in `index.js` with `dotfiles: 'ignore'` and by file naming |
| U Purchasing screens | Menu entries; Vendors (list, general, contacts, addresses, terms, banking, documents, notes, financial); Invoices, invoice detail, Payments and credits, payment detail and forms, Overview, Reports; **Settings** (areas on/off with a required reason and a review step, who records what, encryption key yes/no) | **done, verified by the lead**. 43 browser tests on a real backend and production build (smoke 6, vendors 15, ledger 14, settings 8), rerun by the lead after the backend additions below. Type check and lint clean, 5 UI tests. Checked at 1366 and 1024 wide. Non-admins get 404/403 from the server, not just hidden buttons. Lead additions, each with backend tests: `/features` tells users who can see Purchasing which money writes are still in the Invoice Tracker, so forms say so before anyone types; Settings shows each area's last change with its reason and whether the encryption key is set; payment detail carries the vendor name; bank details name who entered and approved them; the 409 refusal names the write type; browser-test uploads go to a temporary folder, not the project. Not built (backlog): vendor-merge screen, invoice-terms override screen; Purchasing's Receiving area stays a placeholder (receiving is done on the Inbound page, package O) |
| L Ledger | Terms snapshot, obligations, payments, allocations, advances, credits, refunds, reversals, holds, balances, dashboard, aging, controls, exports, legacy dry-run | **done, verified by the lead**. 61 package tests; the full backend suite (279) rerun independently on a fresh database, all passing, none skipped. Every figure is checked after each step of a random 300-step sequence against the reference model; a 10,000-step run (seed 20261204) passed every check through step 9,000, then hit its time limit (see the final checks below). Money writes refuse with "still recorded in the Invoice Tracker" until write authority moves (§24 B1). Never writes Invoice Tracker tables. Dynamic SQL built from fixed strings and bound values only; CSV cells that could run as formulas are neutralised. 5,000 invoices: dashboard ≈0.1 s, controls ≈0.4 s. Lead fix: a released line-level hold no longer blocks an Invoice Tracker vendor correction (hold → installment link by invoice, single cascade path), test updated. Not built (backlog): Mark Paid shortcut, reallocate, refund reversal, legacy-settlement reversal |
| O Receiving + notifications | Atomic receiving (R1.2), cost service v0, Inbound page, channel-independent notifications core | **done, verified by the lead**. 98 package tests; 146 rerun independently on a separate database, all passing. Rows written match the old code field for field. Failure injected at all 10 steps rolls back fully. Parallel submits change stock once. 300-line receipt in 0.56–0.89 s. Average equals the old formula to the cent on 300 random SKUs. The worker is wired in `index.js` behind `NOTIFICATIONS_WORKER=on`; `Idempotency-Key` is allowed by CORS; the old non-atomic code is removed |

## Final checks of the whole build (Dec 4, by the lead, on the final code)

| Check | Result |
| --- | --- |
| Backend suite on a fresh test database | 287 tests, 287 pass, 0 skipped (the long random ledger run is separate, below) |
| Browser tests: real backend, production frontend build, headless Chrome | 43 tests, 43 pass, 0 skipped (smoke 6, vendors 15, ledger 14, settings 8) |
| Frontend type check, lint, UI tests | no errors in the Purchasing code; lint clean; 5 of 5 |
| Coverage of the new backend code (Purchasing modules, `core`, the two changed routes) | 90.8% of lines, 84.1% of branches, 91.6% of functions. The two old route files (`Inbound.js` 53%, `InvoiceTracker.js` 63%) are mostly older code with no tests; receiving itself (`ReceivingService.js`) is 100% of lines |
| Restore rehearsal of the Nov 30 backup with this build (restore kit, isolated Docker network) | 15 of 15 steps: row counts and business totals equal the backup; Purchasing answers 503 before migrating; all six migrations apply in about 1 s; schema current after restart; every vendor and invoice kept, nothing granted, every area off; Invoice Tracker and products work; nothing outside reachable. Restored copy deleted afterwards |
| Backup job (`ops/db-backup`) | 14 unit, 12 signing and 8 Docker end-to-end tests pass |
| Long random ledger run (10,000 steps, seed 20261204, every figure checked after every step) | 9,000 steps passed every check (last progress line 22:55Z); the run then hit its 200-minute time limit before step 10,000, so it is recorded as not completed, not as passed. No check failed. The time limit in `property.test.js` was raised afterwards (600 minutes for 10,000 steps); a full rerun takes about 4 to 5 hours |
| Production deployment checklist | `DEPLOYMENT.md` |

## Blockers and owner decisions

| Item | Blocks |
| --- | --- |
| Phase 0 gate. Done Dec 4 by the owner: RDS backup checks and adjustments; deployed version recorded (Easypanel image ids; `production` branch at `92fc2b5`); environment variables saved; I-4 decided (owner approves migrations and repairs); I-2 decided (S3 bucket + nightly job). Also done Dec 4: the nightly backup set up and its first run verified (both databases, decrypted with the owner's key); branch committed and pushed (`a315f7d` on `purchasing/phase0`). Receiving change (R1.2) approved by the owner Dec 4. Still open: old dumps encrypted (I-3, acknowledged); the named RDS snapshot at deploy time; the owner's go-ahead | any production deployment |
| `PURCHASING_ENCRYPTION_KEY` created and stored in Easypanel's environment and your password manager (never in the database or git) | turning on tax-id and banking features in production |
| Permission grants per person (P1-2) | non-admin users seeing Purchasing |
| Decisions P1-1 to P1-8 (Phase 1 review doc) | the releases they name |
| 14 days of `/uploads` access counts after deployment (counting is built; `docs/purchasing/runbooks/uploads-access.md`) | closing the public uploads folder (R1.1) |
