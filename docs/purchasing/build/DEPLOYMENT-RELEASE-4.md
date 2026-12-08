# Release 4 deployment: entering and editing invoices in Purchasing (Dec 8 2026)

**Done Dec 8 2026 by the owner: Part A and Part B** (details in `RELEASE-4.md`, Progress). The copy found 449 old
files, not 447 (two were uploaded after the backup): 443 copied, 6 accepted as not copyable (5 missing from disk
since April, and invoice 414's file, which isn't really a PNG). The owner decided not to put invoice 414's file
back (an old invoice). Still to do: step B8 (the first real invoice, the nightly check every morning) and step B9 (delete
both snapshots about Jan 7, 2027). Nothing here runs without the owner's explicit authorization. The owner runs every production step;
Claude never connects to production. What Release 4 does and the rehearsal results are in `RELEASE-4.md`.

The release goes out in two parts, the same day (owner, Dec 8: no overnight waits):

- **Part A, deploy.** New code and one small database change (three new permissions, given to nobody). Invoice entry
  stays where it is: the Invoice Tracker works exactly as today (the rehearsal compared all 423 invoices), and
  Purchasing's "New invoice" isn't there yet. Easy to undo: put the previous version back.
- **Part B, the files and the opening.** First a script copies the Invoice Tracker's old invoice files and payment
  proofs into private storage (the originals stay where they are). Then one command switches invoice entry on in
  Purchasing, for admins only (decision R4-2). From then on both screens use Release 4's rules. **There is no command
  to switch it off again**; the snapshot taken right before Part B is the undo.

## 1. Before Part A (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 8** on `4270fbe` (the guide commit adds only this file): backend 409 of 409, browser 91 of 91. Screen kit 9 of 9 and type check unchanged (93 old errors, none new; no frontend change since `1d206bc`). Nothing skipped |
| The release rehearsed on the latest backup | Claude | **Done Dec 8** on the Dec 8 nightly backup, database only (owner's choice): all 6 steps pass; 0 Invoice Tracker rows changed; still owed $669,639.06 before and after; 13 of 13 checks (`RELEASE-4.md`, Progress) |
| The owner tried it on a local copy | Owner | **Skipped** (owner, Dec 8) |
| Decisions R4-1 to R4-5 made | Owner | **Done Dec 8** (`RELEASE-4.md`) |
| Release 3 deployed and credits opened | Owner | **Done Dec 8**: `production` is `99dbacc` |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before each part | Owner | Snapshot names (steps A1 and B1) |

## 2. Part A: deploy (owner, about 30 minutes)

Never create test data in production: no test invoices, files, vendors or payments.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is editing invoices for the next hour (the backend restarts; Part B follows).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\purchasing-release4"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `99dbacc Release 3: …`. Anything else means someone changed
     `production`: stop and ask.
   - `git status --short` may list only `backend/node_modules/.package-lock.json` and `e2e/.build/`.
   - `git log --oneline -1` must show `Release 4 deployment guide`.
4. In Easypanel, backend service → **Environment**: check whether a line starts with `PURCHASING_DOCUMENT_ROOT=`.
   It shouldn't (the copies then go to `uploads/.purchasing-private`, on the uploads volume). If it is there, stop and
   tell Claude what comes after the `=` (it is a folder name, not a password).

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release4-<date>`, for example `inventoz-before-release4-2026-12-08`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/release4:production`
2. Expected: one line like `99dbacc..xxxxxxx  purchasing/release4 -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 1 pending migration(s): 20261208_purchasing_090_invoice_entry.js`.
     **The number must be 1.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

The Invoice Tracker keeps working; `/purchasing` says it is being updated until step A5.

### Step A4. Apply the database change (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly one `down`:
   `20261208_purchasing_090_invoice_entry.js`. Any other `down`: stop and ask.
3. `npm run migrate`. It prints `migrating` then `migrated` for that one file.
4. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What it does: adds three permissions to the list on the Users page ("Invoices: add / edit / archive and restore
invoices in Purchasing"). Nobody gets them; admins don't need them. The old code ignores them.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current (1 applied migration(s) not shipped with this build)`. No
   `[side-effects]` line.

### Step A6. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (10 minutes): look, don't change anything

1. **Invoice Tracker**: the list loads. Open 3 invoices that have files; each file opens.
2. Open an invoice whose receiving has started and click edit: the fields are greyed out as before, with the same
   notice as today. Close without saving.
3. **Purchasing → Invoices**: the list loads; there is **no** "New invoice" button yet; the description says invoices
   are entered in the Invoice Tracker.
4. **Purchasing → Overview** loads, with last night's nightly check line.
5. Backend **Logs**: no new errors since the restart.

## 3. Part B: the files and the opening (owner, about 45 minutes, mostly waiting for the snapshot)

Do it right after Part A, at a quiet time: a file uploaded in the Invoice Tracker between B3 and B6 is simply copied
by running B3 again.

### Step B0. Get ready

Tell the admins what is new (section 4), and that invoices shouldn't be edited for the next 30 minutes.

### Step B1. Take the database snapshot (10 to 20 minutes)

Name: `inventoz-before-invoice-entry-<date>`. Wait until **Available**. **This is the only undo for the opening.**

### Step B2. The old files: dry run (1 minute). Only reads

Backend **Console** (in the folder that lists `package.json`):

1. `ls uploads` must list `invoice-tracker-attachments` and `invoice-payment-proofs` (the uploads volume).
2. `node scripts/purchasing/copy-invoice-files.js --dry-run`

Expected (the Dec 8 backup had 447 old files; a few more if files were uploaded today):

- `Old files: 447 (228 invoice file(s), 219 payment proof(s))`
- `Already copied: 0`
- `Would be copied now: 447`
- `Not found on disk: 0`
- `Refused by private storage: 0`

If any file is **not found** or **refused**, stop and send Claude the lines (they list file names and invoice
numbers, no passwords). Don't use `--accept-not-copied` without Claude: first we look for the files.

### Step B3. Copy the old files (1 to 5 minutes)

`node scripts/purchasing/copy-invoice-files.js --apply`

Expected: `Copied: 447; already copied before: 0; retired copies: 0` and
`Every old file now has its copy. Next: --verify.` The originals are not touched; the Invoice Tracker still shows
them as before. Then `ls -a uploads` lists `.purchasing-private` too.

### Step B4. Check the copies (1 minute). Only reads

`node scripts/purchasing/copy-invoice-files.js --verify`

Expected: `ok: all 447 old file(s) checked; each has its copy and the bytes match`. Anything else: stop and send the
lines.

### Step B5. The opening: dry run (1 minute). Only reads

`node scripts/purchasing/open-invoice-entry.js --dry-run`

Expected (as on the rehearsal):

- `Opening invoice entry in Purchasing: dry run. Nothing was written.`
- five lines `invoice.header_lines: legacy_route (S0)`, … `documents.proofs_attachments: legacy_route (S0)`
- `Payment move done: yes`
- `Old files without a copy in private storage: none`
- `Control checks: all 13 pass`
- `Invoice Tracker fields that would change: none`
- `Nothing blocks the opening.`

Go on only if the last line says **Nothing blocks the opening.** If it says some old files have no copy (a file was
uploaded meanwhile), run B3 and B4 again, then this step. Otherwise stop and send Claude the lines.

### Step B6. The opening (under a minute)

`node scripts/purchasing/open-invoice-entry.js --apply --approval "owner-<date>" --reason "Release 4 opening"`

Expected:

- `Invoice entry is now open in Purchasing (admins only until a permission is granted).`
- `Approval owner-<date>; stage S5; every check passed. The Invoice Tracker keeps working with the same rules.`

`Refused: …` means **nothing was changed** (it is all one transaction). Don't retry; send Claude the lines.
Running it a second time after it succeeded prints `Invoice entry was already open. Nothing was changed.`

### Step B7. Check (10 minutes): look, don't change anything

1. `node scripts/purchasing/open-invoice-entry.js --verify`. Expected:
   `ok: invoice entry is open in Purchasing, every old file has its copy, and the checks pass`.
2. Wait 10 seconds, then reload the site with **Ctrl+F5**.
3. **Invoice Tracker**: open the same 3 invoices with files as in A7; each file opens (now from private storage).
   Open an invoice whose receiving has started and click edit: a blue note starts "Receiving has started for this
   invoice, so its vendor, item lines, shipment status and item check can't change." The number, dates, amounts,
   tracking and notes are no longer greyed out. Close without saving.
4. **Purchasing → Invoices**: the "New invoice" button is there. Open an invoice: "Edit invoice", "Archive" and a
   **Files** panel listing the same files as the Invoice Tracker. Open one file. Don't save anything.
5. **Purchasing → Reports → Integrity checks**: all 13 pass.
6. Don't add a test invoice. Wait for the first real one.

### Step B8. First days

- **First real invoice added in Purchasing** (or in the Invoice Tracker): it shows the same in both screens, with
  the same total and due date.
- **Every morning**: `Nightly check <date>: all 13 checks passed.` on Overview.
- Anything odd: send Claude what you see (no passwords).

### Step B9. About 30 days later

If all is fine, delete both snapshots (RDS → **Snapshots** → select → **Actions** → **Delete snapshot**). The old
files in `uploads/invoice-tracker-attachments` and `uploads/invoice-payment-proofs` stay until `/uploads` is closed
(R1.1), a separate step.

## 4. What changes after the opening (tell the admins in step B0)

- **Admins** can add invoices in Purchasing (**New invoice** on the invoice list), edit them (**Edit invoice**),
  archive and restore them, and add, open and remove files on the invoice page. The Invoice Tracker keeps working
  too; both use the same rules.
- **In both screens:**
  - An invoice with a payment, credit or hold on it can't be archived; the message says how much and what to do.
  - Once receiving has started, the vendor, item lines, shipment status and item check can't change. The number,
    dates, shipping, other charges, tracking and notes can.
  - A new vendor name close to an existing one asks "Is this a different vendor?" first.
  - In Purchasing too, if two people edit the same invoice, the second save is refused with a message instead of
    overwriting (the Invoice Tracker already does this).
- **Files**: the same buttons in the Invoice Tracker; the files are now kept privately. Removing a file keeps it, with
  the reason, instead of deleting it.
- **Everyone else**: nothing changes. To let someone add, edit or archive invoices in Purchasing later, tick
  `invoices.create`, `invoices.edit` or `invoices.archive` for them on the Users page. No release needed.

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem in Part A | Put the previous version back: `git push --force-with-lease origin 99dbacc:production`, then deploy the backend and the frontend. Don't undo the migration | The three permissions stay; the old code ignores them |
| Migration failure (A4) | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The Invoice Tracker keeps working; Purchasing stays "being updated" |
| Files not found or refused (B2) | Don't copy or open. Send the lines | Nothing was written |
| Copy or verify problem (B3, B4) | Don't open. Send the lines. The copies can stay: nothing reads them before the opening | Originals untouched |
| Opening dry run blocked (B5) | Don't run the opening. Send the lines | Nothing was written |
| Opening refused (B6) | Don't retry. Send the lines | Nothing was written |
| Problem after the opening | Tell Claude; fix forward. Avoid putting `99dbacc` back: the Invoice Tracker would go back to its old file folder (files added after the opening would not show) and the old rules | Nothing lost |
| Something seriously wrong after the opening | Restore snapshot B1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |
