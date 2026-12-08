# Release 3 deployment: credits, refunds and holds (Dec 8 2026)

**Done Dec 8 2026 by the owner: Part A and Part B** (details in `RELEASE-3.md`, Progress). Still to do: step B5
(the first real credit and hold, the nightly check every morning) and step B6 (delete both snapshots about Jan 7,
2027). Nothing here runs without the owner's explicit authorization. The owner runs every production
step; Claude never connects to production. What Release 3 does and the rehearsal results are in `RELEASE-3.md`.

The release goes out in two parts:

- **Part A, deploy.** New code, **no database changes**. Credits, refunds and holds stay locked, as today. Two
  things read Purchasing from now on: the Invoice Tracker's invoice window (to say how much of what is paid is a
  vendor credit) and the reminder emails (to leave out money on hold). There are no credits or holds yet, so
  nobody sees a difference. Easy to undo: put the previous version back.
- **Part B, the opening.** One command switches credits, refunds and holds on in Purchasing, for admins only
  (decision R3-3). It changes one setting and nothing in the Invoice Tracker. **There is no command to switch it
  off again** (forward only, like the payment move); the snapshot taken right before it is the undo.

Do Part B the morning after Part A, once that morning's reminder emails and the 3:45 AM nightly check have run
with the new code.

## 1. Before Part A (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 7** on `99dbacc`: backend 380 of 380, browser 86 of 86, screen kit 5 of 5, type check unchanged (93 old errors, none new). Nothing skipped |
| The release rehearsed on the latest backup | Claude | **Done Dec 7** on the Dec 7 nightly backup: every step passes; reminders identical (205 emails) before and after; 0 Invoice Tracker fields changed; still owed $669,639.06 before and after; 13 of 13 checks (`RELEASE-3.md`, Progress) |
| The owner tried it on a local copy of that backup | Owner | **Done Dec 7**: credit recorded and applied, refund recorded and undone, hold placed and released; 13 of 13 checks after |
| Decisions R3-1 to R3-5 made | Owner | **Done Dec 7** (`RELEASE-3.md`) |
| Release 2 deployed and the payment move run | Owner | **Done Dec 7** |
| Release 2.1 on `production` | Owner | `production` is `c09be52`. If it was never deployed, Part A deploys it along with Release 3. Set `PURCHASING_ALERT_EMAILS` on the backend (the nightly-check failure email) when convenient; it doesn't block this release |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before each part | Owner | Snapshot names (steps A1 and B1) |

## 2. Part A: deploy (owner, about 30 minutes)

Never create test data in production: no test credits, refunds, holds, invoices or payments.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is editing invoices for the next 30 minutes (the backend restarts).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\purchasing-release2"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `c09be52 Release 2.1: …`. Anything else means someone
     changed `production`: stop and ask.
   - `git status --short` must print nothing.
   - `git log --oneline -1` must show `Release 3: credits, refunds and holds…`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release3-<date>`, for example `inventoz-before-release3-2026-12-08`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/release3:production`
2. Expected: one line like `c09be52..xxxxxxx  purchasing/release3 -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema current (1 applied migration(s) not shipped with this build)`. The 1 is an old 2024
     migration whose file left the code long ago; it was the same on the rehearsal copy. **"schema NOT current"**
     means something is wrong: stop and ask.
   - No line starting with `[side-effects]`.

There is no migration step and no restart: Release 3 adds no database change.

### Step A4. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A5. Smoke check (10 minutes): look, don't change anything

1. **Invoice Tracker**: the list loads. Open an invoice with a partial payment: the payment log looks as before
   (no "vendor credit" line, because there are no credits yet).
2. **Purchasing → Payments → Record credit**: the form should say "Credits, refunds and holds aren't open in
   Purchasing yet". Close it without saving.
3. **Purchasing → Overview** loads, with last night's nightly check line under the figures.
4. Backend **Logs**: no new errors since the deploy, and no line containing `the ledger could not be read`.

### Step A6. Watch until the next morning

- The morning's reminder emails arrive as usual (the same invoices you would expect).
- Backend **Logs**: no `the ledger could not be read`, no `Purchasing route error`.
- Purchasing → Overview: `Nightly check <date>: all 13 checks passed.`

## 3. Part B: the opening (owner, about 30 minutes, mostly waiting for the snapshot)

### Step B0. Get ready

1. Any time of day works: nobody can record a credit, refund or hold before it.
2. Tell the admins what is new (section 4).

### Step B1. Take the database snapshot (10 to 20 minutes)

Name: `inventoz-before-credits-opening-<date>`. Wait until **Available**. **This is the only undo for the opening.**

### Step B2. Dry run (1 minute). Only reads

Backend **Console** (`>_`; `ls` should list `package.json`, `index.js` and `migrations`, else `cd backend`):

`node scripts/purchasing/open-credits.js --dry-run`

Expected (as on the Dec 7 rehearsal):

- `Opening credits, refunds and holds: dry run. Nothing was written.`
- `Today credits.refunds_holds is owned by "none" (S0). After: "service" (S4).`
- `Payment move done: yes`
- `Already recorded: 0 credit(s), 0 refund(s), 0 hold(s)`
- `Control checks: all 13 pass`
- `Invoice Tracker fields that would change: none`
- `Nothing blocks the opening.`

Go on only if the last line says **Nothing blocks the opening.** Otherwise stop and send Claude the lines (each
`BLOCKS: …` line says why).

### Step B3. The opening (under a minute)

`node scripts/purchasing/open-credits.js --apply --approval "owner-<date>" --reason "Release 3 opening"`

Expected:

- `Credits, refunds and holds are now open in Purchasing (admins only until a permission is granted).`
- `Approval owner-<date>; stage S4; every check passed. Nothing in the Invoice Tracker changed.`

`Refused: …` means **nothing was changed** (it is all one transaction). Don't retry; send Claude the lines.
Running it a second time after it succeeded prints `…were already open. Nothing was changed.`

### Step B4. Check (5 minutes)

1. `node scripts/purchasing/open-credits.js --verify`. Expected:
   `ok: credits, refunds and holds are open in Purchasing and the checks pass`.
2. Wait 10 seconds, then reload the site with **Ctrl+F5**.
3. **Purchasing → Payments → Record credit**: the "aren't open yet" notice is gone. Close it without saving.
4. **Purchasing → Reports → Integrity checks**: all 13 pass.
5. **Invoice Tracker**: unchanged.
6. Don't record a test credit. Wait for the first real one.

### Step B5. First weeks

- **First real credit**: when a vendor sends a credit memo, an admin records it in Purchasing (the invoice's page →
  **Record credit**) and applies it. Then open the invoice in the Invoice Tracker: the payment log says
  "Includes a $… vendor credit. See Purchasing." and the amount still owed is the same in both screens.
- **First hold**: the next reminder for that invoice says "On hold: … Pay now: …", or doesn't come at all while
  everything still owed is on hold. After the hold is released, reminders come again.
- **Every morning**: `Nightly check <date>: all 13 checks passed.` on Overview. Anything else: send Claude what
  Reports → Nightly checks shows (no passwords in it).

### Step B6. About 30 days later

If all is fine, delete both snapshots (RDS → **Snapshots** → select → **Actions** → **Delete snapshot**).

## 4. What changes after the opening (tell the admins in step B0)

- **Admins** can record a vendor's credit and apply it to invoices, record a refund the vendor sent, undo a refund
  recorded in error (with a reason; it stays in the history as "Undone"), and place and release holds.
- **Everyone else**: nothing changes. To let someone record credits and refunds later, tick `credits.record` for
  them on the Users page; for holds, `holds.manage`. No release needed.
- **Invoice Tracker**: a credit applied to an invoice counts toward the paid amount, so what is owed stays right,
  and the invoice window says how much of it is credit.
- **Reminder emails**: no automatic reminder while everything still owed is on hold; with part on hold the email
  adds "On hold: $… (reason). Pay now: $…". A reminder sent by hand still goes. The hold's notes never appear in
  the email.
- A credit not applied yet stays on the vendor's balance until someone applies it (decision R3-4).

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem in Part A (before the opening) | Put the previous version back: `git push --force-with-lease origin c09be52:production`, then deploy the backend and the frontend | No database change to undo |
| Dry run blocked (B2) | Don't run the opening. Send the lines | Nothing was written |
| Opening refused (B3) | Don't retry. Send the lines | Nothing was written |
| Problem after the opening | Tell Claude; fix forward. Avoid putting `c09be52` back: admins could still record credits with it, but the Invoice Tracker would no longer say a payment is a credit, and reminders would ignore holds. If it must go back, first ask the admins to stop recording credits and holds | Nothing lost |
| Something seriously wrong after the opening | Restore snapshot B1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |
