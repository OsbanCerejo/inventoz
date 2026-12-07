# Release 2 deployment: the payment move (Dec 7 2026)

**Done Dec 7 2026 by the owner: Part A and Part B, both checks clean** (details in `RELEASE-2.md`, Progress). Still to
do: step B5 (first real payment, the nightly check every morning, two weeks) and step B6 (delete both snapshots about
Jan 6, 2027).

Nothing here runs without the owner's explicit authorization. The owner runs every production step; Claude never
connects to production.

The release goes out in two parts, on different days:

- **Part A, deploy (dormant).** New code and 3 database changes. Nothing changes for anyone: the Invoice Tracker
  keeps recording payments exactly as today. Easy to undo (put the previous version back).
- **Part B, the move.** One command moves payment recording to Purchasing. From then on the Invoice Tracker's
  payment buttons save through Purchasing and its payment fields are locked. **There is no undo command.** The
  only way back is restoring the database snapshot taken right before it, which loses everything entered after.

Wait at least one working day between A and B, so Part A is proven on its own first.

## 1. Before Part A (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 7** on the merge of `production` (`112b637`) into Release 2 (`df552c2`), code tree `99bd3a93`: backend 369 of 369, browser 82 of 82, screen kit 5 of 5, none skipped; type check unchanged (93 old errors, none in Purchasing); the screens build. Rerun if any code is committed before deploying (documents don't count) |
| The release rehearsed on the latest backup | Claude | **Done Dec 7** on the Dec 7 nightly backup: 0 blocked, 0 Invoice Tracker fields changed, 343 legacy settlements for $4,541,605.69, all 13 checks, still owed equal in both ($669,639.06), reminders identical over 32 days (`RELEASE-2.md`, Progress) |
| The owner tried it on a local copy of that backup | Owner | **Done Dec 7**: "everything looks good" |
| Decisions R2-1 to R2-5 made | Owner | **Done Dec 4 to Dec 7** (`RELEASE-2.md`) |
| Nightly encrypted database backup running; uploads volume backed up | Owner | **Done Dec 4**; Dec 7 backup decrypted and restored |
| Release 1 running in production | Owner | **Done Dec 4**: `production` is `112b637`, six Purchasing migrations applied, smoke-checked |
| Named RDS snapshot right before each part | Owner | Snapshot names (steps A1 and B1) |
| Old database dumps encrypted (I-3) | Owner | Still open; it didn't block Release 1 and doesn't block this one |

The merge only adds what `production` already has (the database permission check, step A4) to Release 2; no file
changed on both sides.

## 2. Part A: deploy, dormant (owner, about 40 minutes, at a quiet time)

Never create test data in production: no test invoices, payments, receipts or vendors.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is receiving stock or editing invoices for the next hour.
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\purchasing-release2"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `112b637 Pre-migration database permission check…`.
     Anything else means someone changed `production`: stop and ask.
   - `git status --short` must print nothing.
   - `git log --oneline -2` must show `Release 2 deployment guide…` and, under it, `Merge production into Release 2…`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release2-<date>`, for example `inventoz-before-release2-2026-12-08`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/release2:production`
2. Expected: one line like `112b637..xxxxxxx  purchasing/release2 -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 3 pending migration(s): 20261205_purchasing_060_payment_move.js,
     20261205_purchasing_070_total_review_and_late_stock.js, 20261207_purchasing_080_nightly_checks.js`.
     **The number must be 3.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

Everything keeps working as before; `/purchasing` says it is being updated until step A5.

### Step A4. Apply the database changes (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `node scripts/verify/db-privileges.js`. It only reads. Expected last line:
   `ok: this user can run the Purchasing migrations (tables, foreign keys and triggers)`. Anything else: stop and ask.
3. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly three `down`:
   `20261205_purchasing_060_payment_move.js`, `20261205_purchasing_070_total_review_and_late_stock.js`,
   `20261207_purchasing_080_nightly_checks.js`. Any other `down`: stop and ask.
4. `npm run migrate`. Each of the three prints `migrating` then `migrated`. On the Dec 7 copy, 0.3 seconds in all.
5. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What the three changes do: 060 adds the guard that will protect the payment fields **after** the move (it does
nothing before) and stores the invoice's last-changed time to the millisecond; 070 adds the table for kept total
differences and four optional columns on received items; 080 adds the table for the nightly check results.
All three only add; the old code keeps working with them.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current (…)`. No `[side-effects]` line.

### Step A6. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (10 minutes): look, don't change anything

1. **Invoice Tracker**: the list loads. Open an invoice with a balance: the payment fields are **not** locked,
   **Add Payment** is there and the trash icon is there, as before the release. That is correct: nothing moves
   until Part B.
2. Open 3 invoices with documents; each document opens.
3. **Purchasing → Overview** loads. There is no "Nightly check" line under the figures yet: correct, the check
   starts the night after the move.
4. Backend **Logs**: no new errors since the restart.
5. Ask one employee to check their usual screens. They should see no change.

### Step A8. Watch until Part B (at least one working day)

- Check the backend **Logs** a few times for `Purchasing route error`, `Deadlock`, `Lock wait timeout`,
  `Payment fields are recorded in Purchasing` (must **not** appear before the move).
- Staff record payments in the Invoice Tracker as usual. Open one afterwards: it looks as it always did.
- Next morning `status/latest.json` shows the 03:15 backup with `"ok": true`.

## 3. Part B: the move (owner, about 30 minutes, at a quiet time)

### Step B0. Get ready

1. Pick a time when nobody records payments or creates or edits invoices for 30 minutes. Tell the staff.
2. Tell the staff what changes after it (section 4).
3. Check no admin has entered vendor terms since Dec 7. If someone has, the dry run may ask for due-date choices
   (step B2); that is expected and handled there.

### Step B1. Take the database snapshot (10 to 20 minutes)

Name: `inventoz-before-payment-move-<date>`. Wait until **Available**. **This is the only undo for the move.**

### Step B2. Dry run (2 minutes). Only reads

Backend **Console**:

`node scripts/purchasing/payment-move.js --dry-run --changes-only`

Read the lines at the top. Expected (numbers a little higher than on Dec 7, because of invoices and payments
entered since):

- `Payments are recorded in the Invoice Tracker today.`
- `Invoices: about 425; schedules to create: …`
- `Legacy settlements to record: about 345, total about $4.55M`
- `Invoices whose Invoice Tracker payment fields would change: 0`
- `Invoices blocking the move: 0`

Go on only if the last two lines both say **0**. Otherwise stop and send Claude the top lines and the invoice
lines under the table. Each blocked invoice line says why (`BLOCKS: …`). Typical fixes: a payment dated in the
future (correct the date in the Invoice Tracker); a typed due date that disagrees with the vendor's terms (open
the invoice in Purchasing → **Set up schedule** → choose which date). Then run the dry run again.

### Step B3. The move (under a minute)

`node scripts/purchasing/payment-move.js --apply --approval "owner-<date>" --reason "Release 2 payment move"`

Expected:

- `Payment move done. Payments are now recorded in Purchasing.`
- `Invoices: …; schedules created: …; legacy settlements: … ($…)` with the same numbers as the dry run.
- `Invoice Tracker payment fields changed on 0 invoice(s); every check passed.`

`Refused: …` means **nothing was changed** (it is all one transaction). Don't retry; send Claude the lines.
Running it a second time after it succeeded changes nothing.

### Step B4. Check (5 minutes)

1. `node scripts/purchasing/payment-move.js --verify`. Expected: `ok: the payment move's checks pass`.
2. Wait 10 seconds, then reload the site with **Ctrl+F5**.
3. **Invoice Tracker**: open an invoice with a balance. Payment fields locked ("Changed in Purchasing"),
   **Add Payment** and **Mark Paid** buttons, trash icon replaced by a "Cancel in Purchasing" link.
4. **Purchasing → Overview**: Outstanding equals the total still owed in the Invoice Tracker (on Dec 7 both were
   $669,639.06).
5. **Purchasing → Reports → Integrity checks**: all 13 pass.
6. Don't record a test payment. Wait for the first real one.

### Step B5. Daily comparisons (first two weeks)

- **First real payment**: after a staff member records one in the Invoice Tracker, open the invoice in both
  screens. Same amount, same status.
- **Every morning**: under the figures on Purchasing → Overview, the line from the 3:45 AM New York check must
  read `Nightly check <date>: all 13 checks passed.` "Checks failing", "could not run" or "hasn't run since":
  send Claude the details shown on Reports → Nightly checks (they hold no passwords).
- **Every morning, first week**: Overview's Outstanding equals the Invoice Tracker's.
- Reminder emails keep arriving as before (same invoices, same days).

### Step B6. About 30 days later

If all is fine, delete both snapshots (RDS → **Snapshots** → select → **Actions** → **Delete snapshot**).

## 4. What changes for the staff after the move (tell them in step B0)

- Payments are still recorded in the Invoice Tracker with **Add Payment**, and a new **Mark Paid** button.
- Payment status, due date and payment date can no longer be typed on the invoice. They change by recording a
  payment.
- A payment can no longer be deleted from the Invoice Tracker. The trash icon became a "Cancel in Purchasing"
  link, and only people with the payments-reverse permission (admins) can cancel one, with a reason.
- When the typed due date and the vendor's terms in Purchasing disagree, the Invoice Tracker asks which to use
  (decision R2-4). Nothing picks one by itself.

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem in Part A (before the move) | Put the previous version back: `git push --force-with-lease origin 112b637:production`, then deploy the backend and the frontend. Don't undo the migrations | The 3 changes stay; the old code ignores them (all only add; the guard does nothing before the move) |
| Migration failure in step A4 | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The site keeps working; Purchasing stays "being updated" |
| Dry run blocked or not 0 changes (B2) | Don't run the move. Fix what it names, or ask | Nothing was written |
| Move refused (B3) | Don't retry. Send the lines | Nothing was written |
| Problem after the move | Tell Claude; fix forward. **Don't** put the old code back: its payment buttons would be refused by the guard | Nothing lost |
| Something seriously wrong after the move | Restore snapshot B1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |
