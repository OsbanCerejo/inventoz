# Release 5 deployment: receiving in Purchasing (Dec 8 2026)

**Done Dec 8 2026 by the owner: Part A and Part B** (details in `RELEASE-5.md`, Progress). The opening's dry run was
the same as the rehearsal's; no past R5-5 invoices to check. Still to do: step B7 (the first real receipt, the nightly
check every morning) and step B8 (delete both snapshots about Jan 7, 2027). Nothing here runs without the owner's
explicit authorization. The owner runs every production step; Claude never connects to production. What Release 5 does and the rehearsal results are in `RELEASE-5.md`.

The release goes out in two parts, the same day (owner: no overnight waits):

- **Part A, deploy.** New code and one small database change (a permission given to nobody, and one empty column on
  the receiving lines). Receiving stays where it is: the Invoice Tracker receives exactly as today (the rehearsal
  compared all 423 invoices), and Purchasing's receiving pages only show progress until Part B. The Receiving area
  is already on for admins in Settings, so admins see the Receiving tab right away, read only, with a note. Easy to
  undo: put the previous version back.
- **Part B, the opening.** One command switches receiving on in Purchasing, for admins only (decision R5-2). From
  then on both screens receive with Release 5's rules (R5-4: Verify All keeps
  lines already counted; R5-5: only items added later are received without stock). **There is no command to switch
  it off again**; the snapshot taken right before Part B is the undo.

## 1. Before Part A (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 8** on `fc16325` (the later commit adds only documents): backend 435 of 435, browser 96 of 96, screen kit 14 of 14, type check unchanged (93 old errors, none in Purchasing). Nothing skipped |
| The release rehearsed on the latest backup | Claude | **Done Dec 8** on the Dec 8 nightly backup, database only: all 5 steps pass; 0 Invoice Tracker or stock rows changed; all 423 invoices read the same; still owed $669,639.06 before and after; 13 of 13 checks; no past R5-5 invoices to check (`RELEASE-5.md`, Progress) |
| The owner tried it on a local copy | Owner | **Skipped** (owner, Dec 8) |
| Decisions R5-1 to R5-6 made | Owner | **Done Dec 8** (`RELEASE-5.md`) |
| Release 4 deployed and invoice entry opened | Owner | **Done Dec 8**: `production` is `52cad14` |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before each part | Owner | Snapshot names (steps A1 and B1) |

## 2. Part A: deploy (owner, about 30 minutes)

Never create test data in production: no test invoices, receipts, vendors or products.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is receiving for the next hour (the backend restarts; Part B follows).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\inspiring-sammet-6262f3"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `52cad14 Release 4 deployment guide`. Anything else means
     someone changed `production`: stop and ask.
   - `git status --short` may list only `backend/node_modules/.package-lock.json` and `e2e/.build/`.
   - `git log --oneline -1` must show `Release 5 deployment guide`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release5-<date>`, for example `inventoz-before-release5-2026-12-09`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/release5:production`
2. Expected: one line like `52cad14..xxxxxxx  purchasing/release5 -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 1 pending migration(s): 20261208_purchasing_100_receiving.js`.
     **The number must be 1.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

The Invoice Tracker keeps working; `/purchasing` says it is being updated until step A5.

### Step A4. Apply the database change (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly one `down`:
   `20261208_purchasing_100_receiving.js`. Any other `down`: stop and ask.
3. `npm run migrate`. It prints `migrating` then `migrated` for that one file.
4. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What it does: adds the permission "Receiving: receive invoices in Purchasing" to the list on the Users page (nobody
gets it; admins don't need it), and an empty column on the receiving lines that records, from the opening on, whether
a line's receipt added stock. The old code ignores both.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current (1 applied migration(s) not shipped with this build)`. No
   `[side-effects]` line.

### Step A6. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (10 minutes): look, don't change anything

1. **Invoice Tracker**: the list loads. Open an invoice that is being received (the backup had one partly received;
   otherwise any received one) and open its receiving dialog: the lines, counts and buttons are as before. Close it
   without pressing anything.
2. **Purchasing → Invoices**: the list loads. Open an invoice that has been received: the page loads as before, with
   a new **Receiving** button.
3. **Purchasing → Receiving** (new tab): a blue note says "Read only for now: invoices are received in the Invoice
   Tracker." The tabs Ready to receive, Partly received, Not ready yet and Received show counts. Open one invoice:
   its page shows the lines and receipts, and no Count or Receive buttons.
4. **Purchasing → Overview** loads, with last night's nightly check line.
5. Backend **Logs**: no new errors since the restart.

## 3. Part B: the opening (owner, about 40 minutes, mostly waiting for the snapshot)

Do it right after Part A, at a quiet time.

### Step B0. Get ready

Tell the admins what is new (section 4), and that nobody should receive for the next 30 minutes.

### Step B1. Take the database snapshot (10 to 20 minutes)

Name: `inventoz-before-receiving-<date>`. Wait until **Available**. **This is the only undo for the opening.**

### Step B2. The opening: dry run (1 minute). Only reads

Backend **Console** (in the folder that lists `package.json`):

`node scripts/purchasing/open-receiving.js --dry-run`

Expected (as on the rehearsal; the numbers on the "Being received now" line may differ by today's receiving):

- `Opening receiving in Purchasing: dry run. Nothing was written.`
- `After: every write type below owned by "service" (S5).`
- `  receiving.stock_inbound: legacy_route (S0)`
- `  cost.acquisition: legacy_route (S0)`
- `Invoice entry open in Purchasing (Release 4): yes`
- `Migration 20261208_purchasing_100_receiving applied: yes`
- `Being received now: 1 partly received, 0 counted but nothing received yet, 1 record-only not finished; 0 line(s)
  counted with a difference, not received (…)`
- `Invoices to check (items added later made the whole invoice record-only): none`
- `Control checks: all 13 pass`
- `Invoice Tracker rows that would change: none (…)`
- `Nothing blocks the opening.`

If "Invoices to check" shows a number instead of `none` (an invoice received today in the Invoice Tracker after items
were added later), it doesn't block the opening: go on, and send Claude those lines afterwards so they are recorded
(they show invoice numbers and vendor names). They are the past cases of decision R5-5; the opening doesn't change them.

Go on only if the last line says **Nothing blocks the opening.** Otherwise stop and send Claude the lines (no
passwords in them).

### Step B3. The opening (under a minute)

`node scripts/purchasing/open-receiving.js --apply --approval "owner-<date>" --reason "Release 5 opening"`

Expected:

- `Receiving is now open in Purchasing (admins only until the permission is granted).`
- `Approval owner-<date>; stage S5; every check passed. The Invoice Tracker keeps receiving, with Release 5's rules.`

`Refused: …` means **nothing was changed** (it is all one transaction). Don't retry; send Claude the lines.
Running it a second time after it succeeded prints `Receiving was already open. Nothing was changed.`

### Step B4. Check the opening (1 minute). Only reads

`node scripts/purchasing/open-receiving.js --verify`

Expected: `ok: receiving is open in Purchasing and the checks pass`. Anything else: stop and send the lines.

### Step B5. The Receiving area in Settings (1 minute)

1. Wait 10 seconds, then reload the site with **Ctrl+F5**.
2. **Purchasing → Settings**: the **Receiving** row says `Read and write`, `Admins only` (it did on the backup).
   Leave it. If it says anything else: **Change** → **State** `Read and write`, **Who sees it** `Admins only`,
   reason `Release 5: receiving opened` → **Review change** → **Confirm change**.

### Step B6. Check (10 minutes): look, don't change anything

1. **Purchasing → Receiving**: the "Read only for now" note is gone. The tabs show counts. Search for an invoice
   number you know.
2. Open the invoice you looked at in A7: its lines, counts and receipts match what the Invoice Tracker shows for it.
   If it still has lines to receive, the Count and Receive buttons are there now: don't press them.
3. **Receiving → Differences**: the lines received short or over are listed with their reasons (the backup had one,
   short shipped).
4. **Invoice Tracker**: the same invoice's receiving dialog still opens as before. Close it without pressing anything.
5. **Purchasing → Reports → Integrity checks**: all 13 pass.
6. Don't receive a test invoice. Wait for the first real one.

### Step B7. First days

- **First real invoice received** in Purchasing (or in the Invoice Tracker): stock goes up by what was received, once;
  the invoice shows the same in both screens.
- **Every morning**: `Nightly check <date>: all 13 checks passed.` on Overview.
- Anything odd: send Claude what you see (no passwords).

### Step B8. About 30 days later

If all is fine, delete both snapshots (RDS → **Snapshots** → select → **Actions** → **Delete snapshot**).

## 4. What changes after the opening (tell the admins in step B0)

- **Admins** can receive in Purchasing: **Purchasing → Receiving** lists the invoices ready to receive, partly
  received, not ready yet (with the reason) and received. An invoice's receiving page starts receiving (add to stock or
  record only), counts each line (a different quantity needs a reason), verifies all lines not counted yet, receives
  the counted lines, and adds items found later. The invoice page has a **Receiving** button.
- **In both screens:**
  - **Verify All** fills only the lines not counted yet. A line already counted keeps its count and reason (R5-4).
  - **Items added later** are received without adding stock (then "Add to stock" on the invoice page, as today), and
    only them: the invoice's own lines keep the choice made when receiving started (R5-5).
- **Unit prices** on Purchasing's receiving page only for people who may see costs. When one SKU is on two lines, the
  lines say "line 1 of 2" and "line 2 of 2".
- **Differences**: a read-only list of every line received short or over, with its reason; filter by vendor, reason
  and date.
- **Everyone else**: nothing changes; staff keep receiving in the Invoice Tracker. To let someone receive in Purchasing
  later, tick `receiving.receive` for them on the Users page and set the Receiving area to "Everyone with the
  permission" in Settings. No release needed.

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem in Part A | Put the previous version back: `git push --force-with-lease origin 52cad14:production`, then deploy the backend and the frontend. Don't undo the migration | The permission and the empty column stay; the old code ignores them |
| Migration failure (A4) | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The Invoice Tracker keeps working; Purchasing stays "being updated" |
| Opening dry run blocked (B2) | Don't run the opening. Send the lines | Nothing was written |
| Opening refused (B3) | Don't retry. Send the lines | Nothing was written |
| Problem after the opening | Tell Claude; fix forward. The Receiving area can be turned off in Settings at any time (staff keep receiving in the Invoice Tracker, with Release 5's rules). Avoid putting `52cad14` back: the Invoice Tracker would go back to the old rules, and lines received meanwhile would not record whether their receipt added stock | Nothing lost |
| Something seriously wrong after the opening | Restore snapshot B1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |
