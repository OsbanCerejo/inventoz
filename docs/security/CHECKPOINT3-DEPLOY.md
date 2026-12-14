# Security checkpoint 3: the switch, and how to deploy

Branch `security/checkpoint3`, built on `77c32dc` (production `c29a72e`, checkpoint 2 live, plus documentation). One
database change: migration `20261214_security_040_access_enforcement.js`. Plan: `docs/security/CHECKPOINT3-PLAN.md`
(approved Dec 14, 2026, with the answers to its questions 1 to 3). Design: `docs/permissions/PERMISSIONS-DESIGN.md`.

**Deploying it changes nothing for anyone's access.** The switch starts **Off**: today's checks (ticks on the Users
page, admins-only pages, the Purchasing and Operating Expenses lists) keep deciding every request, as now. Nobody is
switched over until you do it on the Access review page, one person at a time. **Switching anyone over is the
activation of the new system, so do it only after you approve checkpoint 3 separately.**

One thing does change at deploy, for everyone, as agreed (question 2): **only the owner makes someone an
Administrator.** Other Administrators can no longer create an Administrator account or give the Administrator setting
(on the Users page and on the older "create user" route).

## What it adds

- **The switch** (Access review page, top): **Off** / **Some people** / **Everyone**.
  - **Switch over** one person, from their page, once their review is done (every gain approved, every loss
    decided, nothing outdated, no conflicts). The server checks this again when you press it and says what's missing.
    The first person moves the switch from Off to Some people.
  - **Switch back** one person, from their page or the list at the top. When the last one goes back, the switch
    returns to Off by itself.
  - **Switch everyone**: only when every active person's review is done (the page names who isn't ready). The owner
    holds everything either way.
  - **Switch everyone back** (Off): ends every person's switch at once. Roles, exceptions and decisions stay.
  - Every switch asks for a reason and goes into the security history. The panel shows the last 24 hours: requests
    let in and refused by the new rules, checks that couldn't be made, and the last errors.
- **What decides for a switched person.** Each route's rule (all of, any of, conditions read from the request)
  replaces today's ticks and today's admins-only gates (`adminAuth`, and the admins-only routers of Logs, Operations
  Cost and SKU merge) for that person. A route with no rule is refused (there are none: 470 rules, and the server says
  so in its log at start-up). If the check itself can't be made (for example the database doesn't answer), the request
  is refused with "Your access couldn't be checked just now. Try again in a moment." (503), never let through.
- **What still checks on top** (until later checkpoints): checks inside actions (see "Known limitations"), Purchasing's
  area switches and named audiences, and the Operating Expenses list. Purchasing's own tick checks and every other
  "does this person have this tick" check inside the code answer from the new access for switched people, through a
  map from each tick to its new permissions (`backend/core/access/legacyMap.js`).
- **Today's screens keep working.** The menu and the pages read the same answer as today (`/auth/permissions`), built
  from the new access for switched people. The screens reload it after the server refuses something and when the
  window gets focus, so a switched person's menu changes on their next click or when they come back to the window.
- **Changes reach every request at once.** Each person has an access number (`Users.accessVersion`) raised in the same
  database transaction as any change to their access (a role given or taken back, an exception, a role's contents, the
  switch, turning them off). Each server process keeps a person's access in memory against that number, so the next
  request uses the new access. Temporary roles and exceptions end at their exact time, kept in memory or not.
- **Users page:**
  - an **Access roles** column (roles, exceptions, "New rules" when switched over) and a key button per person that
    opens **Access**: whether the new rules decide for them, their roles (with dates, reason and who gave them), their
    exceptions, **what they can do** by module in plain words, and **give or take back a role with a preview first**
    ("after this change Maria gains …, loses …");
  - **ticks are read-only** for a switched person (and for everyone once the switch is on Everyone): kept for
    reference, they decide again only if the person is switched back. Today's tick editor works as before for
    everyone else (question 3). People switched over don't give ticks; they give roles;
  - **people managing others** (decision 6): you give anyone any role. Someone else gives only the roles you list for
    them (**grant authority**, on their Access review page; none at the start), and only to people whose whole access
    is within that list. When they are switched over, the same rule covers editing, new password, turning off,
    deleting and ending sessions: not themselves, not you, not an Administrator, nobody with a role outside their
    list, an "also allow" exception, ticks that still decide for them, the Operating Expenses list or a named
    Purchasing audience. The check and the change run in one database transaction holding that person's row.
- **Access review page, one person:** the switch for them, **grant authority** (roles they may give), a preview before
  every role or exception change, and their switch history.
- **Roles tab:** a **preview of who gains and who loses** before a role change is saved, rename and describe,
  **retire** (only when nobody has it; ends grant authority for it) and **restore**, and each role's history. Roles that
  manage access or hold something only you give are marked and can't be in anyone's grant authority.
- **Security history page** (`/security-history`, owner, linked from the account menu and the Access review page):
  everything recorded since checkpoint 1, newest first, with filters by person, kind and date, and the **chain check**
  that shows whether any row was changed or removed outside the app.
- **Shadow mode carries on both ways:** for people not switched, as now; for switched people the new rules decide and
  today's checks are compared ("switched over" in the difference).
- **`ACCESS_ENFORCE=off`** in the backend environment forces everyone back to today's checks, whatever the page says
  (needs a restart).

## What it costs (measured)

Measured on the test computer (the browser tests were running at the same time, so these are on the high side):

- **Switch Off** (after the deploy): about 1 microsecond per request (a setting kept in memory, read again every 2
  seconds). 1,000 microseconds = 1 millisecond.
- **Switch on Some people or Everyone:** about 0.2 milliseconds per signed-in request, for everyone (one small
  database read: the person's access number and whether they are switched). For a switched person whose access is
  already in memory, nothing more.
- **The first request of a switched person after a change, or once a minute:** about 1.2 milliseconds (their roles
  and exceptions read again).
- Once a minute, when anyone switched made a request, each server process adds its counts (let in, refused, failed)
  to one row per hour. Rows older than 30 days are removed.

A typical Inventoz page request takes tens of milliseconds.

## Test results (run on Dec 14, 2026, on this branch)

All run on this branch, on this computer, against throwaway test databases (never production).

| What | Result |
| --- | --- |
| Whole backend suite (`npm test` in `backend`) | **706 of 706 passed**: the 682 that were there before, plus 24 new |
| New: the switch (`accessEnforcement.test.js`): Off after the deploy; nobody switched before their review is done; for a switched person the roles decide (ticks and admins-only gates step aside, a switched Administrator gets only their roles); switching back; Everyone and Off; `ACCESS_ENFORCE=off`; a route without a rule refused and a broken check answering 503; **every route refused for a switched person with no access**; every permission on its own; the next request sees a change in a second server process; a temporary exception ending on time; `/auth/permissions` and the tick checks inside actions; shadow mode the other way round; the tick map covers every tick and menu item | 13 of 13 |
| New: the Users page (`accessUsersPage.test.js`): only the owner makes Administrators (both routes); ticks read-only; grant authority given and taken back, with preview, outside authority, self; the "people managing others" rule on edit, turn off, end sessions and delete; roles that can't be in grant authority; the access list | 6 of 6 |
| New: roles and history (`accessRolesHistory.test.js`): owner only; role preview raising the access numbers; retire (refused while held, ends grant authority) and restore; security history filters, paging and chain check; the database change undone and redone, with the Access review and Users pages working in between | 5 of 5 |
| All browser suites (`e2e`, real server and built app in Chrome) | **157 of 157 passed**: the 153 that were there before, plus 4 new |
| New browser test (`access-switch.e2e.test.js`): switching a packer over changes their menu at once and the server refuses what the roles don't give; switching back restores it; Users page column, Access panel, giving a role with a preview, read-only ticks; Roles tab preview and history; Security history chain check and the switch events | 4 of 4 |
| The browser tests that use the Users page (`access-switch`, `mfa`, `mfa-optional`), run again after the last change to the Users page server code | 13 of 13 |
| Frontend type check (`tsc --noEmit`) | 88 errors, the same 88 as before this branch; none in the new or changed files |
| Frontend lint on the new files | clean (the changed older files keep only their older warnings) |
| Restore-kit steps on this session's test database (owner and two staff accounts) | checkpoint 2 step 13 of 13 ok; **checkpoint 3 step 12 of 12 ok** (313 routes compared for one switched person: no difference between the review and the switch) |
| **Restored-production rehearsal** on the nightly backup of Dec 14, 08:15 UTC (see below) | **the checkpoint 3 step: 12 of 12 ok** (313 routes, no difference for a real person switched over); checkpoint 2 step 13 of 13; both database changes applied, schema guard current, no errors |

## Known limitations

1. **Checks inside actions keep running for switched people.** For someone who isn't an Administrator they can only
   refuse more. **For a switched Administrator a few of them still give more than their roles**, because they ask
   "is this person an Administrator": editing any customer service ticket and seeing its activity, reopening tickets,
   updating brand counters, seeing the vendor and invoice number on an inbound, and sending the daily checklist more
   than once a day. To stop that for a person, take the Administrator setting off them on the Users page (only you can
   give it back). These checks become permissions in checkpoint 4.
2. **Purchasing Corrections stay Administrators only** (its own check inside Purchasing), and Purchasing's area
   switches and named audiences and the Operating Expenses list keep their own checks, until checkpoint 6.
3. **Two review decisions turn outdated at deploy.** Five new Users page routes join "See people and their access" and
   "Add people, edit them, turn them off". Anyone whose review decided those two shows them as outdated; decide them
   again before switching that person (the page won't switch them until you do).
4. **Exceptions are changed on the Access review page only.** The Users page shows them.
5. **The switch setting reaches other server processes within 2 seconds** (the process that changed it at once).
   Changes to one person (roles, exceptions, their own switch) reach every process on the next request.
6. **Ticks count for the "people managing others" rule only while that person isn't switched over** (after that they
   decide nothing).
7. **Today's screens show pages from the ticks map.** A page shows if any of the new permissions behind its tick is
   held. The server decides every request either way.

## The database change

`20261214_security_040_access_enforcement.js`, all additive:

| What | Why |
| --- | --- |
| `Users.accessVersion` (number, starts at 0) | The access number each server process keeps a person's access against |
| `accessEnforcement` | Who is switched over (one open row per person), with reason, who and when, and how it ended |
| `accessGrantAuthority` | Which roles a person may give (one open row per person and role) |
| `accessEnforcementHealth` | Per hour and process: requests let in, refused, checks that failed, last error (kept 30 days) |
| `accessRoles.retiredAt`, `retiredBy` | Retired roles |
| `accessSettings` row `enforceMode` = `off` | The switch |

Undo (`down`) removes exactly these, with switch rows present. Between the deploy and the database change, everything
works as before and the switch panel says it needs the database change. Tested: up, down and up again on the test
database; the Access review and Users pages with the change undone; and up, down and up again on a restored copy of
production (see below).

## Restored-production rehearsal

The restore kit has a new step, `ops/restore/proof/access-switch.js`, run after the checkpoint 2 step: the switch is
Off after the change; nobody switched and every access number 0; one real person gets the suggested role, every
difference decided, switched over; **their access under the new rules equals what the review showed, route by route**;
today's screens answer from the new access; switching back hands them to today's checks and the switch returns to Off;
undo and redo with a switch row present; today's access (ticks, old roles, active) unchanged. The checkpoint 2 step
now undoes this change before its own.

### Run on the production backup (Dec 14, 2026)

Run with `node ops/restore/restore.js --dump` on the nightly backup `inventory-20261214-081502Z` (dump completed
Dec 14, 08:16 UTC; 119 tables, 1,233,888 rows; the same backup as the checkpoint 2 rehearsal), restored into the kit's
isolated Docker network, with jobs, email and outbound connections off. The restored copy and the decrypted backup
were deleted afterwards.

| Step | Result |
| --- | --- |
| Row counts equal the backup file | ok |
| Nothing outside the restore network reachable (before and with the app running) | ok |
| This build boots against production data | ok: no errors; schema guard "2 pending migration(s): 20261213_security_030_access_review.js, 20261214_security_040_access_enforcement.js" (the backup was taken before checkpoint 2's database change ran in production; in production only the checkpoint 3 one will be pending) |
| `sequelize-cli db:migrate` | applied `20261213_security_030` (0.2 s) and `20261214_security_040` (0.08 s) |
| Restart | ok: schema guard "schema current" |
| Checkpoint 2 (`proof/access.js`), now undoing checkpoint 3's change first | 13 of 13 ok: all 15 people compared in 95 ms; today's access identical throughout |
| **Checkpoint 3 (`proof/access-switch.js`)** | **12 of 12 ok**: the switch Off, nobody switched, every access number 0; one real person given their suggested role, every difference decided (7 gains, 8 losses), switched over in 9 ms; **313 routes compared under the new rules: exactly what the review showed, no difference**; today's screens answered from the new access (12 areas); switched back and the switch Off again; undo removed the 3 tables and left every person; redo Off with nobody switched; today's access (352 ticks, roles, active) identical at the start and the end |
| Restore start to serving requests | 0.5 minutes |

The same four older kit steps failed as on Dec 14, for the same reasons, none of them this checkpoint (see the
checkpoint 2 guide): business totals need a source copy that no longer exists; the smoke tests expect a 404 for the
five invoice attachments, which now answer 410 "The stored file is missing" (the uploads folder is not in the backup);
the "migrated data" step expects Purchasing empty and off, as before Purchasing went live.

This backup is from before your Dec 14 changes on the Roles tab (decision 5) and before shadow mode was on, so the
rehearsal used the roles as seeded. That doesn't change what it proves: the switch gives a person exactly what their
review shows, whatever the roles hold.

Also tried on this session's test database with an owner and two staff accounts: checkpoint 2 step 13 of 13 ok,
checkpoint 3 step 12 of 12 ok.

## Before you deploy

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-security-cp3-<date>`), and wait
   until it is Available.

## Deploy (owner, about 15 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261214_security_040_access_enforcement.js`.
   Everything works as before until step 3.
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current` and
   `Access rules: every route has a rule. Switch: as set on the Access review page.`
5. **Frontend**: deploy, then reload the site with Ctrl+F5.

## After the deploy

1. **Check the tables** (read only):

   ```sql
   USE inventory;
   SELECT name, value FROM inventory.accessSettings ORDER BY name;
   SELECT COUNT(*) AS switched FROM inventory.accessEnforcement;
   SELECT MAX(accessVersion) AS highest FROM inventory.Users;
   ```

   Expected: `enforceMode` = off (with `configVersion` and `shadowMode` as before); `switched` = 0; `highest` = 0.
2. **Access review page**: the blue box still says "Draft, not in effect."; the switch panel says **Off**. People
   whose review was done show "Ready" in the New rules column (unless point 3 of the limitations applies).
3. **Users page**: the Access roles column and the key button; the tick editor works as before.
4. **Security history** (account menu): the chain check says all rows are intact.
5. **Stop here** until you approve checkpoint 3. Then switch one person over (someone whose day you can check with
   them), watch the switch panel and the Shadow mode tab for a day, and go on person by person.

## Settings (backend environment, all optional)

| Setting | Default | What it does |
| --- | --- | --- |
| `ACCESS_ENFORCE` | (unset) | `off` forces everyone back to today's checks whatever the page says (restart needed) |

The shadow mode settings from checkpoint 2 are unchanged.

## If something goes wrong

- **One person can't work:** their page → **Switch back** (instant). Everyone: **Switch everyone back** (instant).
- **The page won't open:** set `ACCESS_ENFORCE=off` in the backend environment and restart.
- **Anything else:** redeploy the previous version (`c29a72e`) from Easypanel's deployment history for the backend
  and the frontend. The new tables and the `accessVersion` column can stay: the previous version never reads them.
- **Only if you want the change gone:** backend Console →
  `npx sequelize-cli db:migrate:undo --name 20261214_security_040_access_enforcement.js`. This deletes the switch
  rows, grant authority and retired marks (the security history keeps the record of each). Roles, exceptions,
  decisions and today's access are not affected.
