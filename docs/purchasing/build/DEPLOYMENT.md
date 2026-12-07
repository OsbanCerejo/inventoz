# Production deployment checklist (draft, Dec 4 2026)

Nothing here runs without the owner's explicit authorization. Purchasing is deployed **hidden**: every area off,
nobody granted anything, so employees see no change except the receiving fix.

## 1. Before deployment (all must be true)

| Check | Who | Evidence needed |
| --- | --- | --- |
| Full automated suite green on the exact commit: backend, screen-kit, browser tests | Claude | **Done Dec 4** on the code committed as `a315f7d`: backend 287/287, browser 43/43, UI 5/5, none skipped. Rerun if anything else is committed before deploying |
| The exact commit rehearsed on a restored copy of the latest backup: restore, migrate, boot, smoke, data checks | Claude | **Done Dec 4** on the same code with the Nov 30 backup: 15 of 15 steps (`ops/restore/out/rehearsal-report.json`, kept locally) |
| RDS automated backups on, retention ≥ 14 days, latest restorable time current, deletion protection on | Owner | **Done Dec 4**: checked and adjusted by the owner |
| Named RDS snapshot taken right before deploying | Owner | Snapshot name |
| Uploads volume mounted and backed up to S3 (done Dec 4) | Owner | Confirmed |
| Phase 0 branch reviewed and committed by the owner | Owner | **Committed and pushed Dec 4**: `a315f7d` on `purchasing/phase0` (plus guide-only commits after it) |
| Deployed version before this release recorded, for rollback | Owner | **Recorded Dec 4**: Easypanel image ids backend `5873b3a6f7d7`, frontend `47a5e636633a`. GitHub branch `production` is at `92fc2b5` (Nov 29), the commit this work is built on; confirm in Easypanel that the backend deploys from `production` |
| Deployment environment variables saved in the password manager | Owner | **Done Dec 4** |
| Old database dumps encrypted (I-3); migrations and repairs approved by the owner only (I-4) | Owner | I-4 **decided Dec 4**: owner only. I-3 acknowledged Dec 4 |
| Nightly encrypted database backup to S3 running (I-2, `ops/db-backup/README.md`) | Owner sets up, Claude built and tested | **Done Dec 4**: Easypanel service `inventoz-db-backup` running, nightly at 03:15 New York; `--check` and `--once` succeeded for `inventory` and `listing_mgmt`; `status/latest.json` ok; a backup decrypted with the owner's key. The database password and AWS key were replaced after a build log showed them |
| Owner approves the **receiving change** (R1.2): receiving becomes all or nothing; a failure shows an error instead of a false success | Owner | **Approved Dec 4** |

## 2. Steps (owner, about 45 minutes, at a quiet time)

Never create test data in production during these steps: no test receipts, vendors or invoices.

### Step 0. Get ready (10 minutes)

1. Pick a time when nobody is receiving stock or editing invoices for the next hour, and tell the staff.
2. In Easypanel, open the **backend** service. Under **Source**, check that **Branch** is `production`. Do the same
   for the **frontend** service.
3. Optional: find out whether **Auto Deploy** is on. It isn't a tab: it is one of the small icon buttons next to
   **Deploy** at the top of the service page. Hover over each icon:
   - **Enable Auto Deploy** means it is off.
   - **Disable Auto Deploy** means it is on.
   Don't change it. If you can't find it, that's fine: step 3 tells you how to see what happened.
4. In S3, open `inventoz-db/status/latest.json`. It should say `"ok": true` with a recent time.
5. In PowerShell:
   - `cd "C:\Inventoz\inventoz\.claude\worktrees\purchasing-phase0"`
   - `git fetch origin`
   - `git log --oneline -1 origin/production` must show `92fc2b5 Remove the old Listing Management module …`.
     Anything else means someone changed `production`: stop and ask.
   - `git status --short` must print nothing. If it lists files, commit and push them first.

### Step 1. Take the database snapshot (10 to 20 minutes, mostly waiting)

This is the undo button for the database changes.

1. AWS console → **RDS** → **Databases** → click the Inventoz database.
2. **Actions** → **Take snapshot**.
3. Name: `inventoz-before-purchasing-<date>`, for example `inventoz-before-purchasing-2026-12-05`.
4. Click **Take snapshot**.
5. Open **Snapshots** (left menu) and wait until its **Status** is **Available**. Don't go on before that.

### Step 2. Put the code on the production branch (1 minute)

1. In the same PowerShell window: `git push origin purchasing/phase0:production`
2. Expected: one line like `92fc2b5..xxxxxxx  purchasing/phase0 -> production`.
3. If it says `rejected` or `non-fast-forward`, `production` changed in the meantime: stop and ask. Nothing
   was changed.

This only moves the `production` branch forward. The live site changes when Easypanel rebuilds (step 3).

### Step 3. Deploy the backend (5 to 10 minutes)

1. Start the deployment. Open the backend service and wait one minute after the push.
   - **A new deployment appears and starts on its own:** Auto Deploy is on. The frontend's deployment has started
     too. Watch the backend's newest deployment.
   - **Nothing new appears:** Auto Deploy is off. Click **Deploy** on the backend service.
2. Wait until the deployment is done. If the build fails, the old version keeps running. Send only the lines above
   `Command failed` (the last line holds your settings).
3. Open the backend's **Logs**. Expected:
   - `Connection to Database has been established successfully.`
   - `Schema guard: schema NOT current: 6 pending migration(s): 20261204_purchasing_001_flags_and_authority…`
     and the other five, ending with `…_050_uploads_access…`. **The number must be 6.** If it isn't, stop and ask.
   - No line starting with `[side-effects]`.
   - If someone receives stock now, a `[receiving] Purchasing migrations not applied …` warning is expected:
     receiving already works the new all-or-nothing way.

Now everything works as before, and `/purchasing` says it is being updated.

### Step 4. Apply the database changes (2 minutes)

1. Backend service → **Console** (the `>_` icon).
2. Check that you are in the backend folder: `ls` should list `package.json`, `index.js` and `migrations`.
   If not, `cd backend` (or into the folder that has them).
3. Check that the database user may make the changes: `node scripts/verify/db-privileges.js`. It only reads.
   - Expected last line: `ok: this user can run the Purchasing migrations (tables, foreign keys and triggers)`.
   - `NOT READY: binary logging is on and log_bin_trust_function_creators is 0`: stop here; nothing was
     changed. The migrations create database triggers, which RDS refuses without that setting. It is set in the
     RDS parameter group (LM needed the same for its triggers, so it is probably on already). Ask before
     changing it.
   - `NOT READY: this user lacks: …`: stop and ask.
4. List the database changes: `npx sequelize-cli db:migrate:status`.
   - Every line should say `up`, except six lines that say `down`. Those six must all start with
     `20261204_purchasing_`.
   - If any other line says `down`, stop and ask.
5. Apply them: `npm run migrate`.
   - Each of the six prints `== 20261204_purchasing_0…: migrating =======`, then `== …: migrated (0.0xxs)`.
   - All six together take a second or two; on the Nov 30 copy, about 1 second.
6. Check: `npx sequelize-cli db:migrate:status`. Every line now says `up`.

If an error appears, **don't run it again**. The site keeps working and Purchasing stays "being updated". Copy the
error lines (they contain no passwords), then see the rollback table in section 4.

### Step 5. Restart the backend (1 minute)

1. Backend service → **Restart** (the circular arrow).
2. In **Logs**, look for `Schema guard: schema current (…)`. The number in brackets doesn't matter;
   `schema current` does.
3. There should still be no `[side-effects]` line.

### Step 6. Deploy the frontend (5 minutes)

1. Deploy it:
   - **Auto Deploy on:** it was deployed in step 3. Check its newest deployment is done.
   - **Auto Deploy off:** frontend service → **Deploy**, and wait until it's done.
2. In your browser, reload the site with **Ctrl+F5**. If a "new version available" banner shows, click it.

### Step 7. Smoke check (10 minutes): look, don't change anything

1. Log in.
2. Open the **Invoice Tracker**. The list loads. Open 5 invoices that have documents; each document opens.
3. Open a few **products**: quantities and prices look as before.
4. Type `/purchasing` after the site address. You see "isn't enabled for your account", the line "As an admin you
   can turn areas on in Settings" and an **Open settings** button.
5. Click **Open settings**. Every area says **Off** and "Initial setting". Bank details says the encryption key
   isn't set. That is expected: banking stays off until you decide.
6. The main menu has **no** Purchasing or Vendors entry.
7. Backend **Logs**: no new errors since the restart.
8. Ask one employee to check their usual screens. They should see no change.

### Step 8. Watch for 24 hours

- Check the backend **Logs** a few times. Look for `Purchasing route error`, `Deadlock`,
  `Lock wait timeout` or `[receiving]`.
- **First real receipt.** After the staff receive a shipment, open one of its products. Its quantity should have
  gone up by the amount received, and the inbound entry should be there.
  - Receiving is now all or nothing. If anything fails, they see an error and nothing is added; they can simply
    try again.
- Next morning, check `status/latest.json` in S3 shows the 03:15 run with `"ok": true`.

### Step 9. Day 14 after deployment

Read the `/uploads` counts (`docs/purchasing/runbooks/uploads-access.md`) before deciding how to close `/uploads`
(R1.1).

### Step 10. About 30 days later

If everything is fine, delete the snapshot from step 1 (RDS → **Snapshots** → select it → **Actions** →
**Delete snapshot**). Until then it costs a little storage.

## 3. After deployment, one switch at a time (each an owner decision)

Switches are made on the **Settings** screen: as an admin, type `/purchasing/settings` after the site address. The main menu shows
no Purchasing entry until an area is on, for admins too, so nothing changes for anyone at deployment. Every change needs a reason
of 5 characters or more and is recorded with who made it; the screen shows the last change and its reason per area. Turning an
area off is one step.

| Switch | Effect |
| --- | --- |
| `vendors` area: read, then write, for admins | Vendor master for the owner |
| `invoices`, `overview`, `reports`: read for admins | Read-only preview of invoices and balances (§24 stage S2) |
| Grants per person (decision P1-2) | Named staff see what they need |
| `PURCHASING_ENCRYPTION_KEY` set in Easypanel and saved in the password manager, then `vendor_banking` turned on | Tax ids and bank details. Never before the key exists. The Settings screen says whether the server has the key (yes/no only) |
| `payments` write | The payment cutover (§24 bundle B1). Needs its own plan: legacy settlements, Invoice Tracker payment buttons as ledger clients, write authority moved. **Not part of this release** |
| `NOTIFICATIONS_WORKER=on` | Sends queued notifications. Existing reminder emails are unaffected either way |

## 4. Rollback

| Situation | Action | Data |
| --- | --- | --- |
| Problem before any Purchasing area is enabled | Put the previous version back on `production`: `git push --force-with-lease origin 92fc2b5:production`, then deploy the backend and the frontend (or let Auto Deploy do it). The work stays on `purchasing/phase0`. Don't undo the migrations | The new tables and columns stay. The old code ignores them, and every added column is optional or has a default |
| Problem with receiving | Redeploy the previous backend. Receipts already posted are ordinary rows the old code reads | Nothing lost |
| Problem in a Purchasing area | Turn the area's flag off (no redeploy) or set `PURCHASING_WRITES=false` | Nothing lost |
| Problem with the `/uploads` counting | Set `UPLOADS_ACCESS_COUNTS=off` and restart the backend | Counts so far stay in their table |
| Migration failure | Stop. Don't run it again. Save the error lines and `npx sequelize-cli db:migrate:status`, then ask. The site keeps working; Purchasing stays "being updated". Restoring the snapshot creates a new database from it; that needs the owner's decision and loses every change made after the snapshot | Nothing is lost while you stop |

## 5. Before pushing anything

Pushing to the branch Easypanel deploys may start a deployment by itself if auto-deploy is on. Push this work
to its own branch (`purchasing/phase0`) and merge into the deployed branch only on the day of the release.
The backup service (`ops/db-backup`) doesn't change the app: it can go live earlier, built from any branch
that contains the folder.
