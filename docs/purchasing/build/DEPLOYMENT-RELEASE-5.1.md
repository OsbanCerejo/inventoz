# Release 5.1 deployment: "Show old data" (Dec 8 2026)

**Part A live Dec 9** (it reached `production` with the Price List work, `436f1db`; the owner confirmed Settings → Old
data is there). Old data is still shown; Part B (hide old data) is the owner's step, whenever ready. The owner runs
every production step; Claude never connects to production. What Release 5.1 does, the decisions (OD-1 to OD-11) and the rules chosen
while building are in `RELEASE-5.1.md`.

Two parts, the same day (owner: no overnight waits):

- **Part A, deploy.** New code and one small database change (a settings table with one row, "old data shown", and one
  more kind of row in the settings history). It ships **with old data shown** (OD-7): every list, total and report reads
  as today. The only visible change: invoices, payments and receiving lines entered before Dec 8 carry a small grey
  **Before Dec 8** tag (OD-11), and Settings has a new **Old data** panel. Easy to undo: put the previous version back.
- **Part B, hide old data.** When the owner is ready: Settings → Old data → **Hide old data**, with a reason. Purchasing
  then shows only what was entered from Dec 8 on. **It can be switched back at any time** in the same place, and nothing
  is deleted or changed by it; no snapshot is needed for Part B.

## 1. Before Part A (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 8** on the files committed as Release 5.1 (only documents changed after the run): backend 442 of 442 (old data 7 of 7), browser 102 of 102 (old data 6 of 6), screen kit 15 of 15, type check unchanged (93 old errors, none in Purchasing), lint unchanged. Nothing skipped. **Again Dec 8 on the merge with `b9e0904`** (screens only; the backend is unchanged, so its 442 hold): browser 103 of 103 (the new due-date test included), screen kit 15 of 15, type check and lint unchanged |
| The release rehearsed on the latest backup | Claude | **Done Dec 8** on the Dec 8 nightly backup (08:15 UTC), database only: all 6 steps pass. Shown: all 423 invoices, 343 payments, 63 vendors and every report and export read the same as with Release 5 (still owed $669,639.06), and all 423 carry "Before Dec 8" (the backup holds none entered from Dec 8). Hidden: nothing left in lists and totals, every invoice still opens, 13 of 13 checks, and the Release 5 code (the rollback) still reads everything as before. Shown again: the same as before hiding; 0 Invoice Tracker, stock or ledger rows changed. Exercise with invented values: a new invoice and a payment split over an old and the new one add up, hidden and shown; migration 110's undo refuses once the setting has history. `b9e0904` changes screens only, so this holds for the merge |
| The owner tried it on a local copy | Owner | Optional |
| Decisions OD-1 to OD-11 made | Owner | **Done Dec 8** (`RELEASE-5.1.md`) |
| Release 5 deployed and receiving opened | Owner | **Done Dec 8**. `production` is now `b9e0904`: Release 5 plus the screen-text fixes pushed at 4:42 PM (due date question on New invoice, no Invoice Tracker wording; screens only). Release 5.1 includes them (merge commit) |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before Part A | Owner | Snapshot name (step A1) |

## 2. Part A: deploy (owner, about 30 minutes)

Never create test data in production: no test invoices, payments, vendors or products.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is entering invoices or receiving for the next half hour (the backend restarts).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\inspiring-sammet-6262f3"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `b9e0904 Purchasing: ask which due date on New invoice, drop Invoice
     Tracker wording`. Anything else means
     someone changed `production`: stop and ask.
   - `git status --short` may list only `backend/node_modules/.package-lock.json` and `e2e/.build/`.
   - `git log --oneline -1` must show `Release 5.1: include production's screen-text fixes (b9e0904)`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release5-1-<date>`, for example `inventoz-before-release5-1-2026-12-08`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/old-data:production`
2. Expected: one line like `b9e0904..xxxxxxx  purchasing/old-data -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 1 pending migration(s): 20261208_purchasing_110_old_data.js`.
     **The number must be 1.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

The Invoice Tracker keeps working; `/purchasing` says it is being updated until step A5.

### Step A4. Apply the database change (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly one `down`:
   `20261208_purchasing_110_old_data.js`. Any other `down`: stop and ask.
3. `npm run migrate`. It prints `migrating` then `migrated` for that one file.
4. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What it does: a new table `purchasingSettings` with one row (`old_data`: shown, cut-off Dec 8 2026), and the settings
history accepts a third kind of row (`setting`) besides area switches and authority moves. The old code ignores both.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current` (followed, as after Release 5, by `(1 applied migration(s) not shipped with
   this build)`). No `[side-effects]` line.

### Step A6. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (10 minutes): look, don't change anything

1. **Purchasing → Overview**: the same figures as before the deploy (write down "Outstanding" in A0 to compare), and
   last night's nightly check line.
2. **Purchasing → Invoices**: the list loads; invoices entered before Dec 8 carry a grey **Before Dec 8** tag; any
   entered today don't.
3. **Purchasing → Settings**: a new **Old data** panel says "Old data shown" and "Not changed yet".
4. **Purchasing → Receiving** and **Payments** load as before (old ones tagged).
5. **Invoice Tracker**: the list loads as before (it never changes with this release).
6. Backend **Logs**: no new errors since the restart.

## 3. Part B: hide old data (owner, 5 minutes, whenever ready)

1. **Purchasing → Settings → Old data → Hide old data.** Read the yellow note, type a reason (for example "Clean slate
   in Purchasing from Dec 8"), then **Hide old data**. A green line says "Old data is hidden."
2. Wait 10 seconds, then reload the site with **Ctrl+F5**.
3. Check (look, don't change anything):
   - **Overview**: a blue note says old data is hidden; the figures count only invoices entered from Dec 8 on (on Dec 8
     that may be very little or nothing). "All integrity checks pass." stays, with "The checks always cover old data
     too."
   - **Invoices**: only invoices entered from Dec 8 on. Search an old invoice number: no rows, and the line "1 invoice
     from before Dec 8 matches; old data is hidden (Purchasing Settings)."
   - Open an old invoice from a saved link or from the Invoice Tracker's number: it opens, with "Entered before Dec 8.
     Old data is hidden in lists."
   - **Vendors**: every vendor is still there; the Invoices column is headed "Invoices since Dec 8".
   - **Reports → Integrity checks**: all 13 pass (they always include old data).
   - **Invoice Tracker**: unchanged; accounting keeps paying old invoices there.
4. To show old data again at any time: the same panel → **Show old data**, with a reason.

## 4. What changes for people

- **Accounting**: old invoices (entered before Dec 8) are paid in the Invoice Tracker, as decided (OD-2). While old data
  is hidden, Purchasing's totals, aging, statements and exports count only new invoices, and the exports' last row says
  "CONTROL TOTAL excluding old data entered before 2026-12-08".
- **Warehouse**: old invoices are received in the Invoice Tracker (OD-5); Purchasing's Receiving lists show new ones.
- **Admins**: the switch is in Settings → Old data. Each change needs a reason and is kept in the settings history.

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Something looks wrong after Part B | Settings → Old data → **Show old data** (with a reason). Everything is back at once | Nothing was changed or deleted |
| Problem in Part A | Put the previous version back: `git push --force-with-lease origin b9e0904:production`, then deploy the backend and the frontend. Don't undo the migration | The settings table stays; the old code ignores it and shows everything (checked in the rehearsal) |
| Migration failure (A4) | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The Invoice Tracker keeps working; Purchasing stays "being updated" |
| Something seriously wrong | Restore snapshot A1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |

About 30 days after Part A, if all is well: delete snapshot A1.
