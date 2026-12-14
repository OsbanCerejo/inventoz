# Screens and jobs: the permissions simplified, and how to deploy

Branch `security/screen-jobs`. Builds the three steps of `docs/permissions/SCREENS-AND-PERMISSIONS.md`. Nobody is
switched over in production, so **nothing changes for anyone's day-to-day work**: today's ticks still decide every
request. What changes is what the new rules will give people once you switch them over, and what the Access review
page shows you.

## What it changes

**Step 1: each screen's own permission covers what the screen loads first.** Before this, some screens loaded a list
that needed a different permission, so a person switched over would have seen the screen break:

| Screen | Loaded first | Before | Now |
| --- | --- | --- | --- |
| Packing | the products and the order being packed | See products, See orders | **Pack orders** is enough (products come without their money columns) |
| Marketplace Orders | the products | See products | **See marketplace orders** is enough (no money columns) |
| TikTok / Whatnot Fulfillment | the shows | Run live shows | **Scan shipments** is enough |
| Sorting analytics, Sales analytics | the shows | Run live shows | **See sorting analytics** / **Sales analytics** is enough |
| Inventory checklist (Daily checklist) | the checklist products | See products | **Use the daily checklist** is enough |
| Sales analytics | the brands | See products | **Sales analytics** is enough |
| Purchasing tabs (Invoices, Payments, Receiving, Corrections, Settings) | the vendor list | See vendors | any Purchasing job that shows a vendor |
| Purchasing: Invoices | the invoice list | See payments | **See invoices** or **See payments** |
| Purchasing: Settings | the people list | See people | **Purchasing settings** is enough (the tab itself now opens for someone switched over who has it, not only Administrators) |

Three small fixes found on the way: the eBay screen's price update called an address that doesn't exist (it now calls
the real one); Add Product showed the Inbound switches to people who can't record deliveries (now hidden); the Users
page answered "Admin privileges required" to a switched-over person who can see people (it now opens, and shows who is
signed in only to those allowed).

**Step 2: 40 jobs instead of 77 everyday permissions** (87 in all, from 124). A job is what someone does: "Scan
shipments" instead of six TikTok and Whatnot ticks. Purchasing, Operating Expenses, the money fields and the access
permissions are unchanged. The database change moves every role and open exception to the jobs:

- a role with any part of a job gets the whole job. With your roles as seeded this adds only **See brands** to
  Purchasing Manager, Customer Service and Live Show Host (they already saw brands on the product pages). Nobody loses
  anything;
- an open "also allow" on a part allows the whole job; an open "never allow" on a part denies the whole job;
- exceptions you took back keep their old names (they are history);
- the Security history keeps the old names as recorded and adds the job, e.g.
  `tiktok.shipments.scan (now part of fulfillment.shipments.scan)`.

**Step 3: the Access review page shows screens.**

- Each permission (opened row, and the Change role dialog): **Used on** these screens, and whether it puts the screen
  in the menu or is needed for a part of it.
- Roles tab: **Opens N screens**, and a **Screens** button: every screen the role opens, and the parts that stay
  closed, with what they need.
- A person's page: **Screens after switching**: what they would open with their roles and exceptions.

The screen list is read from the app's code (`backend/scripts/access/screen-map.js` writes
`backend/core/access/screenMap.json`; a test fails if it's out of date). Reading code can't see that a screen hides a
button from someone without the permission, so "some parts closed" means "parts they can't use", not "errors they
will see". The browser check below opens the screens for real.

## What stays the same

- Today's ticks, old roles and the Users page tick editor: untouched. The database change doesn't touch `Users`,
  `Permissions` or `UserPermissions`.
- The switch stays **Off**; shadow mode stays as you set it; nobody is switched.
- MFA stays optional.

## Reviews: some decisions to redo

Review decisions are kept, but a decision about a merged permission no longer matches a row, and the rows whose pages
changed in step 1 show **"Outdated: decide again"**. So people whose review was done will need a few decisions again
before they can be switched. Nobody is switched now, so this changes nothing for anyone today. **Pause reviews and
switching until this is deployed.**

## Test results (run on Dec 14, 2026, on this branch)

| Check | Result |
| --- | --- |
| Backend tests (all) | **700 of 700 pass** (690 before + 10 new: the database change, step 1, the screen map, the Purchasing lists) |
| Browser tests (all) | **158 of 158 pass** (157 before + 1 new) |
| New browser check: each of the 11 starter roles (all but Owner and No Access) given to a test person, every difference decided, switched over; they sign in and open every screen the review page says their role opens | **no refusal (403) and no failed check (503) on any screen**; no screen says "no permission" |
| TypeScript check | 88 errors, all old (the same 88 as before) |
| Lint on the changed screens | nothing new: each changed file has the same count as before (the Access review, Security history and Purchasing files are clean; older problems in Add Product, Marketplace Orders, Packing, Users, eBay and the sign-in code are unchanged) |
| Restore-kit step on the test database | 11 of 11 ok |

## The database change

`20261214_security_050_permission_jobs.js`:

| What | How |
| --- | --- |
| `accessRolePermissions` | each role's old permissions replaced by their jobs (the earliest part's "added by / at" stands for the job) |
| `accessExceptions` | open exceptions on an old permission point at its job |
| `accessRoles.version`, `accessSettings.configVersion` | go up, so open pages reload and every server process recomputes access |
| `accessPermissionJobsMove` (new) | every row moved, and each changed role's full list before, so undo is exact |

Undo (`down`) puts every role row back exactly (permission, who added it, when) and every moved exception's old name,
and drops its table. Role changes you make after the deploy are undone for the roles it moved. Rows are copied inside
MySQL: an earlier draft shifted "added at" by an hour on each undo/redo (time zones), found by the rehearsal step and
fixed; a test now checks the times to the millisecond.

## Restored-production rehearsal

The restore kit has a new step, `ops/restore/proof/access-jobs.js`, run before the checkpoint 2 step (which reseeds
the roles): no role or open exception names a permission that no longer exists; every moved role keeps every part it
had; everyone is compared and gets their screens; undo puts every role row back exactly and every exception's old
name; redo gives the same roles; today's access unchanged. The checkpoint 2 step now undoes and redoes this change
around its own.

On this session's test database: **11 of 11 ok** (10 roles moved; See brands added to the three roles above).

### Run on the production backup (Dec 14, 2026)

Run with `node ops/restore/restore.js --dump` on the nightly backup `inventory-20261214-081502Z` (119 tables,
1,233,888 rows; the same backup as the checkpoint 2 and 3 rehearsals), restored into the kit's isolated Docker
network, with jobs, email and outbound connections off. The restored copy and the decrypted backup were deleted
afterwards.

This backup was taken before the access tables existed in production, so the roles in it are the 13 starter roles as
seeded, not your Dec 14 changes (those only added money permissions to Purchasing Manager and Accounts, which this
change doesn't move). The real people, their ticks and today's access are production's.

| Step | Result |
| --- | --- |
| Row counts equal the backup file | ok |
| Nothing outside the restore network reachable (before and with the app running) | ok |
| `sequelize-cli db:migrate` | applied `030` (0.3 s), `040` (0.1 s) and **`050` (0.06 s)** |
| Restart | ok: schema guard "schema current" |
| **Jobs (`proof/access-jobs.js`)** | **11 of 11 ok**: no role or exception names a permission that no longer exists; 10 roles moved and each keeps every part it had (Operations Manager 49 → 25 permissions, Warehouse Lead 23 → 10, Receiving Employee 7 → 4, Packer 9 → 4, Sorter 7 → 3, Listing Specialist 10 → 6, Purchasing Manager 27 → 24, Customer Service 8 → 5, Live Show Host 5 → 2, Reports Viewer 3 → 2; Accounts unchanged); the only addition is See brands for Purchasing Manager, Customer Service and Live Show Host; all 15 people compared in 0.1 s and all 15 active people got their screens (0.12 s for all); undo put every role row back exactly; redo gave the same roles; today's access identical |
| Checkpoint 2 (`proof/access.js`), now undoing and redoing the jobs change around its own | 13 of 13 ok |
| Checkpoint 3 (`proof/access-switch.js`) | 12 of 12 ok: one real person switched over (8 differences decided) gets exactly what the review showed on 314 routes |
| Restore start to serving requests | 0.6 minutes |

Two checks of the checkpoint 2 step were written for the longer list (more than 100 rows per person, a counter of
exactly 1) and were updated for this change; the first run failed them, the second passed. The same four older kit
steps failed as for checkpoints 2 and 3, for the same reasons (business totals need a source copy that no longer
exists; five invoice attachments answer 410 because the uploads folder isn't in the backup, in both smoke tests; the
"migrated data" step expects Purchasing empty and off).

## Before you deploy

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-screen-jobs-<date>`), and wait
   until it is Available.
2. **Look** (read only) at what the change will move:

   ```sql
   USE inventory;
   SELECT r.name, COUNT(*) AS permissions FROM inventory.accessRoles r JOIN inventory.accessRolePermissions rp ON rp.roleId = r.id GROUP BY r.name ORDER BY r.name;
   SELECT e.id, e.userId, e.permissionKey, e.effect, e.expiresAt FROM inventory.accessExceptions e WHERE e.revokedAt IS NULL ORDER BY e.userId, e.id;
   SELECT COUNT(*) AS switched FROM inventory.accessEnforcement WHERE openSlot = 1;
   ```

   Expected: your 13 roles; open exceptions as you made them (if one person has an "also allow" on one part of a job
   and a "never allow" on another part of the same job, tell me before deploying: the "never allow" would win for the
   whole job); `switched` = 0.

## Deploy (owner, about 15 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261214_security_050_permission_jobs.js`.
   Everything works as before (nobody is switched).
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current` and
   `Access rules: every route has a rule. Switch: as set on the Access review page.`
5. **Frontend**: deploy, then reload the site with Ctrl+F5.

## After the deploy

1. **Check the tables** (read only):

   ```sql
   USE inventory;
   SELECT kind, COUNT(*) AS n FROM inventory.accessPermissionJobsMove GROUP BY kind;
   SELECT r.name, COUNT(*) AS permissions FROM inventory.accessRoles r JOIN inventory.accessRolePermissions rp ON rp.roleId = r.id GROUP BY r.name ORDER BY r.name;
   SELECT name, value FROM inventory.accessSettings ORDER BY name;
   ```

   Expected: `roleBefore` rows (the roles' lists before) and one `exception` row per open exception that moved;
   fewer permissions per role than before; `enforceMode` = off.
2. **Access review page → Roles**: no role says "Names permissions that no longer exist"; each shows "Opens N
   screens"; **Screens** on Packer lists Packing, both Fulfillment screens, Barcode Scan and Daily Checklist.
3. **A person's page**: the **Screens after switching** table; opened rows say **Used on**.
4. **Security history**: older entries keep the old names, with "(now part of …)" after merged ones; the chain check
   passes.
5. Redo the review decisions marked "Outdated" before switching anyone. Switching anyone over still needs your separate
   approval.

## If something goes wrong

- **The Access review page shows an error:** nobody is switched, so nobody's work is affected; tell me.
- **Going back:** first undo the database change (backend Console →
  `npx sequelize-cli db:migrate:undo --name 20261214_security_050_permission_jobs.js`), **then** redeploy the previous
  version (`3179d5b`) for the backend and the frontend. In that order: the previous version doesn't know the job names,
  so with the change still in place its Access review page would list the roles' jobs as unknown permissions.
