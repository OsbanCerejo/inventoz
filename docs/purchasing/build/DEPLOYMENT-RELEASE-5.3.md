# Release 5.3 deployment: Corrections, for a line entered under the wrong SKU (Dec 9 2026)

**LIVE Dec 9 2026.** The owner deployed it (`production` = `93f687c`) and turned Corrections on (read and write,
admins only) the same day, and reported "It's live and on". The rehearsal on the latest backup was **skipped by the
owner's choice** (see section 1). The owner runs every production step; Claude never connects to production. What
Release 5.3 does, the decisions (SC-1 to SC-6) and the rules chosen while building are in `RELEASE-5.3.md`.

Two parts:

- **Part A, deploy.** New code and one tiny database change: a switch row for the new area, **off**. Nobody sees
  anything new until Part B.
- **Part B, turn it on.** Purchasing → Settings → Corrections → Read and write. It is always for admins only; Settings
  offers no other choice and the server refuses one.

Once on, admins get a **Corrections** tab in Purchasing: find an invoice, open its lines, and **Correct SKU** on a line
entered under the wrong product. The invoice lines, the receiving line, the stock-in record, the price history, the
stock and both products' average cost move to the right SKU. The invoice's total, payments and credits never change.
Every correction needs a reason and is listed with who made it; a wrong one is undone by correcting the line back.

Easy to undo: turn the area off in Settings, or put the previous version back (section 5).

## 1. Before the deploy (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit that goes to `production` | Claude | **Done Dec 9** on the files committed as Release 5.3 (only documents changed after the run): backend 483 of 483 (corrections 16 of 16), browser 117 of 117 (corrections 6 of 6, Settings 8 of 8 with the new row), screen kit 25 of 25 (corrections 6 of 6), Price List screen tests 13 of 13, type check unchanged (93 old errors, none in Purchasing), Purchasing lint unchanged (2 old warnings). Nothing skipped |
| The release rehearsed on the latest backup | Claude | **Skipped, the owner's choice (Dec 9).** The kit (`Downloads\inventoz-claude-handover\release5.3-rehearsal`) passed 7 of 7 on a made-up copy only. Not checked on real data before go-live: how many real lines Corrections refuses (two lines alike, lines that don't add up, old lines whose stock can't be told), and a real correction undone record by record. The deploy itself only adds a switch row (off); real data changes only when an admin confirms a correction, so the first real correction's preview was to be checked against both product pages |
| The owner tried it on a local copy | Owner | Optional |
| Decisions SC-1 to SC-6 made | Owner | **Done Dec 9** (`RELEASE-5.3.md`) |
| Release 5.2 deployed | Owner | **Done Dec 9**: `production` is `324a1e2` (Release 5.2 `585cb3e` plus a demo clip that changes no app code) |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before the deploy | Owner | Step A1, suggested name `inventoz-before-release5-3-2026-12-09`; delete it about 30 days after the deploy if all is well |

## 2. Part A: deploy (owner, about 30 minutes)

Never create test data in production: no test invoices, payments, vendors or products.

### Step A0. Get ready (5 minutes)

1. Pick a time when nobody is entering invoices for the next half hour (the backend restarts).
2. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with last night's time.
3. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\purchasing-sku-corrections"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `324a1e2 Demo clips: add a clip for checking an invoice whose
     items do not add up to the bill`. Anything else means someone changed `production`: stop and ask.
   - `git status --short` may list only `backend/node_modules/.package-lock.json` and `e2e/.build/`.
   - `git log --oneline -1` must show `Release 5.3: Corrections, for a line entered under the wrong SKU`.

### Step A1. Take the database snapshot (10 to 20 minutes, mostly waiting)

1. AWS console → **RDS** → **Databases** → the Inventoz database → **Actions** → **Take snapshot**.
2. Name: `inventoz-before-release5-3-<date>`, for example `inventoz-before-release5-3-2026-12-10`.
3. Wait in **Snapshots** until its **Status** is **Available**.

### Step A2. Put the code on the production branch (1 minute)

1. `git push origin purchasing/sku-corrections:production`
2. Expected: one line like `324a1e2..xxxxxxx  purchasing/sku-corrections -> production`.
3. `rejected` or `non-fast-forward` means `production` changed meanwhile: stop and ask. Nothing was changed.

Easypanel may start deploying by itself as soon as `production` changes (Auto Deploy). That is expected.

### Step A3. Deploy the backend (5 to 10 minutes)

1. Open the backend service and wait one minute. A new deployment that starts by itself means Auto Deploy is on
   (the frontend started too). If nothing appears, click **Deploy** on the backend.
2. If the build fails, the old version keeps running. Send only the lines above `Command failed` (the last line
   holds your settings).
3. Backend **Logs**, expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 1 pending migration(s): 20261209_purchasing_130_corrections.js`.
     **The number must be 1.** Anything else: stop and ask.
   - No line starting with `[side-effects]`.

The Invoice Tracker keeps working; `/purchasing` says it is being updated until A5.

### Step A4. Apply the database change (2 minutes)

1. Backend service → **Console** (`>_`). `ls` should list `package.json`, `index.js` and `migrations`
   (else `cd backend`).
2. `npx sequelize-cli db:migrate:status`. Every line says `up` except exactly one `down`:
   `20261209_purchasing_130_corrections.js`. Any other `down`: stop and ask.
3. `npm run migrate`. It prints `migrating` then `migrated` for that one file.
4. `npx sequelize-cli db:migrate:status`: every line now says `up`.

If an error appears, **don't run it again**. Copy the error lines (no passwords in them) and see Rollback.

What it does: adds one row to the Purchasing area switches, `corrections`, **off**, for admins. No table is created
and nothing existing changes. Corrections later change existing rows only, and record each one in the activity log
and in Purchasing's history.

### Step A5. Restart the backend (1 minute)

1. Backend service → **Restart**.
2. **Logs**: `Schema guard: schema current` (followed, as after earlier releases, by `(1 applied migration(s) not
   shipped with this build)`). No `[side-effects]` line.

### Step A6. Deploy the frontend (5 minutes)

1. Auto Deploy on: check the frontend's newest deployment is done. Off: frontend service → **Deploy**.
2. Reload the site with **Ctrl+F5**; if a "new version available" banner shows, click it.

### Step A7. Smoke check (5 minutes): look, don't change anything

1. **Purchasing → Overview**, **Invoices**, **Receiving**: they load as before.
2. **Purchasing → Settings**: the Areas table has a **Corrections** row, **Off**, "When on: admins only".
3. There is no **Corrections** tab yet.
4. **Invoice Tracker**: the list loads as before.
5. Backend **Logs**: no new errors since the restart.

## 3. Part B: turn Corrections on (owner, 5 minutes, the same day)

1. **Purchasing → Settings** → **Change** on the **Corrections** row.
2. **State**: **Read and write**. **Who sees it** shows **Admins only** and can't be changed.
3. **Reason**, for example: `Release 5.3: fix lines entered under the wrong SKU`.
4. **Review change** → it says "Corrections will be read and write for admins only." → **Confirm change**.
5. A **Corrections** tab appears next to Reports. Open it: "Find the invoice" and an empty **Recent corrections** list.
6. Type an invoice number you know and click **Find**, open it and look at its lines. **Don't correct anything** unless a
   line really is under the wrong SKU.

Turning it off again is the same, with **State: Off** and a reason. Nothing is lost.

## 4. What changes for people

- **Admins only.** Nobody else sees the tab, and the server refuses anyone else even if they type the address.
- **When to use it:** an invoice line was entered under the wrong SKU and the invoice's lines are already locked
  (something on it was received). Before anything is received, keep using **Edit invoice** instead; Corrections says so.
- **How:** Corrections → type the invoice number → **Find** → open the invoice → **Correct SKU** on the line → type the
  right SKU → **Check** (shows what moves: the stock of both products, before and after, and their average cost;
  nothing is saved yet) → type why → **Correct to …**.
- **If the wrong product has already sold some of that stock**, it would go below zero: a yellow warning says by how
  much, and **Correct** waits until **I understand, go ahead** is ticked. Count that product afterwards.
- **A line not received yet** on a locked invoice: only its SKU changes; receive it afterwards as usual and its stock
  goes to the right product.
- **A line received without adding stock** (record only, or an item added later without its stock): the records move,
  the stock doesn't.
- **A mistake** is undone by correcting the line back, with a reason. Both corrections stay in the list.
- **Lines it refuses**, with the reason on the line: two lines of the invoice that can't be told apart (same SKU,
  price and kind), lines whose quantities don't agree with the invoice's items, or an old Invoice Tracker line where
  it can't be told whether its stock was added. Those need a fix in the database; ask.
- **What never changes:** the invoice's total, its payments, credits and due dates, and who received what and when.

## 5. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Something looks wrong with Corrections | Settings → Corrections → **Off** with a reason | Nothing is lost; corrections already made stay, and each one can be corrected back |
| Problem after the deploy | Put the previous version back: `git push --force-with-lease origin 324a1e2:production`, then deploy the backend and the frontend. Don't undo the migration | The switch row stays; the old code doesn't know the area and ignores it. Corrections already made stay (they are ordinary changes to existing rows) |
| Migration failure (A4) | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask | The Invoice Tracker keeps working; Purchasing stays "being updated" |
| Something seriously wrong | Restore snapshot A1 as a new database and point the backend to it. Owner decision; loses every change made after the snapshot | Changes after the snapshot are lost |

About 30 days after the deploy, if all is well: delete snapshot A1.
