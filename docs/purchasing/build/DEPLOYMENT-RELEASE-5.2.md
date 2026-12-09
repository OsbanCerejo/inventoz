# Release 5.2 deployment: the bill's total on every new invoice (Dec 9 2026)

**Live Dec 9.** The owner pushed `585cb3e` (`Release 5.2: type the bill's total on new invoices`) to `production`,
applied migration 120, restarted the backend, deployed the frontend, and confirmed it works as expected. The owner runs
every production step; Claude never connects to production. What Release 5.2 does, the decisions (TT-1 to TT-8) and the rules chosen
while building are in `RELEASE-5.2.md`.

One part: deploy. New code and one small database change (two new, empty tables). It is on as soon as it is deployed:

- **New invoice** in Purchasing asks for **Invoice total (from the bill)** and won't save without it. That total is
  what the invoice is for; items can be added later.
- The invoice page shows a **Bill total** panel. Once the shipment is received and checked, a difference between the
  bill and the items opens a yellow **The totals don't match** note with a **Checked…** button.
- **Overview** shows "N invoices need their totals checked" when there are any, and **Invoices** has a **Totals to
  check** tab and tag.
- Every invoice already in the system has no bill total: it reads exactly as today and never gets that note.

Easy to undo: put the previous version back (section 5).

## 1. Before the deploy (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 9** on the files committed as Release 5.2 (only documents changed after the run): backend 467 of 467 (bill total 7 of 7), browser 111 of 111 (typed total 3 of 3), screen kit 19 of 19, Price List screen tests 13 of 13, type check unchanged (93 old errors, none in Purchasing), lint unchanged (2 old warnings). Nothing skipped |
| The release rehearsed on the latest backup | Claude | **Done Dec 9 on the Dec 8 nightly backup (08:15 UTC)**, the owner's choice; database only: all 5 steps pass. The copy was brought to production's state (Releases 4, 5, 5.1 and the Price List changes), leaving migration 120 the only one pending; it applied in under a second. All 423 invoices, 343 payments, 63 vendors and every report and export read the same with Release 5.2 as with the code in production (still owed $669,639.06; 13 of 13 checks pass); no invoice has a bill total, so nothing is to check. The code in production (the rollback) reads the same with migration 120 applied; 0 Invoice Tracker, stock or ledger rows changed. Exercise with invented values on a real vendor: refused without the bill's total; a $1,000 bill with $600 of items is owed $1,000 and paid in full; items, shipping, received and checked open the note (Overview 1, list 1); Checked closes it; a $1,050 total with a reason opens it again and owes $50 more; below what is paid is refused; checks pass. Under the rollback, what is owed reads the same, the old checks pass, and only that invoice shows "Total changed" (-$60.00). Migration 120's undo refuses; no other row changed. The copy, its access and the decrypted file were deleted afterwards |
| The owner tried it on a local copy | Owner | Optional |
| Decisions TT-1 to TT-8 made | Owner | **Done Dec 9** (`RELEASE-5.2.md`) |
| Release 5.1 deployed | Owner | **Done Dec 9**: `production` is `436f1db` (Release 5.1 and the Price List work); Settings → Old data is there |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before the deploy | Owner | Snapshot name (step A1) |

## 2. Deploy (owner, about 30 minutes)

Never create test data in production: no test invoices, payments, vendors or products.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is entering invoices for the next half hour (the backend restarts).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. Write down **Purchasing → Overview → Outstanding** (to compare in A7).
4. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\inspiring-sammet-6262f3"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `436f1db Price List search cards: white cards with a coloured
     top edge`. Anything else means someone changed `production`: stop and ask.
   - `git status --short` may list only `backend/node_modules/.package-lock.json` and `e2e/.build/`.
   - `git log --oneline -1` must show `Release 5.2: type the bill's total on new invoices`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release5-2-<date>`, for example `inventoz-before-release5-2-2026-12-09`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/typed-total:production`
2. Expected: one line like `436f1db..xxxxxxx  purchasing/typed-total -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 1 pending migration(s): 20261209_purchasing_120_bill_total.js`.
     **The number must be 1.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

The Invoice Tracker keeps working (it doesn't need the new tables); `/purchasing` says it is being updated until A5.

### Step A4. Apply the database change (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly one `down`:
   `20261209_purchasing_120_bill_total.js`. Any other `down`: stop and ask.
3. `npm run migrate`. It prints `migrating` then `migrated` for that one file.
4. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What it does: two new, empty tables. `invoiceBillTotals` holds the bill's total typed for an invoice (one row per
invoice); `invoiceTotalChecks` holds each "Checked" with its reason. Nothing existing changes; the old code ignores both.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current` (followed, as after Release 5, by `(1 applied migration(s) not shipped with
   this build)`). No `[side-effects]` line.

### Step A6. Deploy the frontend right away (5 minutes)

Until the new screens are deployed, **New invoice** in the old screen is refused with "Type the bill's total (what the
vendor's invoice says)." (the old screen has no such field), so do this step straight after A5.

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (10 minutes): look, don't change anything

1. **Purchasing → Overview**: Outstanding is the same as in A0, and no "totals checked" line shows.
2. **Purchasing → Invoices**: the list loads; the tabs end with **Totals to check**, which is empty.
3. Open any invoice: it reads as before (no Bill total panel, since it has no bill total).
4. **Invoices → New invoice**: the form has **Invoice total (from the bill)** under Notes. **Close it without saving.**
5. **Invoice Tracker**: the list loads as before (it never changes with this release).
6. Backend **Logs**: no new errors since the restart.

The first real invoice entered afterwards is the live check: its page shows the Bill total panel, and its schedule is
the bill's total.

## 3. What changes for people

- **Whoever enters invoices**: type the bill's total from the vendor's invoice on every new invoice. Items that can't
  be added yet (no product yet) are added later as normal lines; the form says "Items still to add: $X".
- **Whoever reviews invoices** (anyone who can edit them): watch Overview's "invoices need their totals checked" and the
  **Totals to check** tab. On the invoice, either correct the items, shipping or other charges with **Edit invoice**,
  or click **Checked…** with a reason when the difference is right. A corrected bill is typed in **Edit invoice** with a
  reason; it can't go below what is already paid.
- **Accounting**: what is owed on a new invoice is the bill's total, so a prepaid bill is paid in full even before every
  item is in. The Invoice Tracker still shows what the items add up to; its payment reminder emails show the bill's
  total.

## 4. Smoke check of the first real invoice (optional, the next day)

Open the first invoice entered after the deploy: **Bill total** panel with the amount typed, the schedule's amount is
the same, and **Where it stands** says "The items add up to the bill's total." or "Items still to add: $X".

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem after the deploy | Put the previous version back: `git push --force-with-lease origin 436f1db:production`, then deploy the backend and the frontend. Don't undo the migration | The two tables stay; the old code ignores them. What is owed doesn't change (checked in the rehearsal). Invoices that got a bill total show **Total changed** in the old screens: **don't** click "Add to what is owed" or "Keep the difference" on them; deploy Release 5.2 again when fixed |
| Migration failure (A4) | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The Invoice Tracker keeps working; Purchasing stays "being updated" |
| Something seriously wrong | Restore snapshot A1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |

About 30 days after the deploy, if all is well: delete snapshot A1.
