# Security checkpoint 2: the new access rules as a draft, and how to deploy

Branch `security/checkpoint2`, built on `production` at `2358954` (checkpoint 1 live, two-step sign-in optional). One
database change: migration `20261213_security_030_access_review.js`. Design: `docs/permissions/PERMISSIONS-DESIGN.md`,
with the owner's checkpoint 2 adjustments in section 16a (Dec 13, 2026).

**Nothing changes for anyone's access.** Today's checks (the ticks on the Users page, admins-only pages, the Purchasing
and Operating Expenses access lists) keep deciding every request. The new system is a draft that only the owner can
see and edit, and that can be compared with today's. Switching to it is checkpoint 3, which you approve separately.

## What it adds

- **The permission list and a rule for every route, in code.** 124 permissions in 17 modules
  (`backend/core/access/catalog.js`), each with what it needs (edit needs view, and so on). A rule for each of the
  server's 452 routes, per method (`routePolicies.js`): which permissions it needs (all of several, or any of several),
  Purchasing area switches, rules that depend on the request (resolving a ticket needs "resolve"), rules about the
  record (whose ticket, which document, which transaction), sensitive columns, and the routes that are public,
  signed-in only, owner only, or service routes (health checks). Each rule also says what today's code checks, and a
  test reads today's code to prove it.
- **Roles in the database.** The 13 starter roles are saved as templates (`accessRoles`, `accessRolePermissions`).
  You can make a role (or copy one) and change its permissions on the page, without a deploy.
- **The Access review page** (top right menu → **Access review**, owner only, at `/access-review`):
  - **People:** everyone, with today's role, the draft roles, gains and losses, decisions waiting, and a suggested
    role (a suggestion only: nothing is given until you give it).
  - **One person:** give roles (lasting, or with start and end dates), add "also allow" or "never allow" exceptions
    (with dates if you like; "carried over" marks access kept from today), and see every permission: what they have
    today, what the draft gives, where it comes from, and the pages (server routes) behind it. Every gain needs your
    approval and every loss your "let it go"; an exception counts as the decision. If what a decision was based on
    changes later (today's ticks, their roles or exceptions, a role's contents, the permission itself), it turns
    **outdated** and asks again. Conflicts show (for example: "Edit products is off because it needs See products,
    which is set to never allow"). Every change asks for a reason and goes into the security history, with the
    versions of the permission list, the route rules and the draft at that moment.
  - **Roles:** make, copy and change roles. The built-in Owner role can't be changed.
  - **Shadow mode:** see below.
- **Shadow mode.** Off until you turn it on. When on, after each request has been answered, the server works out what
  the new rules would have said and counts it: same answer, or "refused today, new would let in", or "let in today,
  new would refuse". It never changes an answer and never runs anything again. The page shows whether it is healthy on
  every server process, the totals, how many routes were used (and which were never used, sensitive ones marked),
  every difference with its first and last time, failures, and the time it costs. Counts are kept per day, person,
  route and outcome for 30 days, then removed.

## What it costs (measured)

Measured on the test computer:

- **Before the answer** (the only part the person waits for): about 1 microsecond per request (noting the time and
  watching for the end). 1,000 microseconds = 1 millisecond.
- **After the answer** (the person doesn't wait for it): about 30 microseconds per request when the person's draft is
  already in memory (150 requests in a row). The first request of each person in a minute also reads their draft and
  today's ticks from the database: in the browser test, 5 requests averaged about 700 microseconds after the answer
  for that reason. So at most a few small database reads per person per minute, plus one write of the counts every
  30 seconds.
- **Off**: one check of a setting kept in memory.
- In the backend test, 150 small requests took 1.40 ms each with shadow mode on and 1.29 ms with it off, measured one
  after the other on the same computer (so partly noise). A typical Inventoz page request takes tens of milliseconds.

The Shadow mode tab shows the real numbers from production once it runs, so you can judge them there.

## Test results (run on Dec 13, 2026, on this branch)

All run on this branch, on this computer, against throwaway test databases (never production).

| What | Result |
| --- | --- |
| Whole backend suite (`npm test` in `backend`) | **665 of 665 passed**: the 628 that were there before, plus 37 new |
| New: permission list, engine, today's rules, how shadow mode reads today's answers (`accessEngine.test.js`) | 9 of 9 |
| New: every route has a rule and every rule a route, per method; each rule's "today" equals what the code checks; handlers with their own checks declare them; route finder (`accessRoutes.test.js`) | 8 of 8 |
| New: the Access review API against a real database: owner only, today vs draft, approvals turning outdated, exceptions, temporary access, drafts change nothing today, history chain still verifies, database roles, migration up/down/up, the server between deploy and migration, deleting a person (`accessReview.test.js`) | 12 of 12 |
| New: shadow mode: off by default, both kinds of difference, today's refusals counted (signed out, ticks, admins-only), temporary access ending under cache, instant off, failures never touching a request and always shown, missing tables, retention, starting and not-reporting states, cost (`accessShadow.test.js`) | 8 of 8 |
| All browser suites (`e2e`, real server and built app in Chrome) | **153 of 153 passed**: the 149 that were there before, plus 4 new |
| New browser test (`access-review.e2e.test.js`): the running server has a rule for all of its routes (0 without a rule, 0 rules without a route); only the owner sees and opens the page; give a role, approve, review done, real access unchanged; shadow mode on, a difference with first and last time, off | 4 of 4 |
| Frontend type check (`tsc --noEmit`) | 88 errors, the same 88 as before this branch; none in the new or changed files |
| Frontend lint on the new and changed files | clean |
| Frontend production build | built by the browser tests |
| The restore-kit check for this checkpoint (`ops/restore/proof/access.js`), tried on a local test copy with made-up people | 13 of 13 checks ok |
| **Restored-production rehearsal** on the nightly backup of Dec 14, 08:15 UTC (see "Restored-production rehearsal" below) | **the checkpoint 2 step: 13 of 13 checks ok**; migration applied, schema guard current, no errors |

What the tests found and fixed on the way: the Shadow mode tab said "no server process has reported for over 3
minutes" right after being turned on; it now saves its first report at once and says "starting" for the first 3
minutes.

## Known limitations

1. **Shadow mode compares at the route level.** Rules inside an action (whose ticket, which document, the cost
   columns, conditions it can't read from the request) are written down and shown on the page, but today's code still
   checks them. When today's code refuses inside an action, shadow mode counts it apart ("refused inside the action")
   instead of calling it a difference.
2. **Sensitive information** (`data.*` permissions: costs, profit, bank details and so on) is in the list but not
   compared until checkpoint 5 (the page shows "Later checkpoint").
3. **The owner holds everything** and isn't compared.
4. **Admins today pass every tick**, so an admin shows "Yes" today for everything ticks guard. Their losses will show
   once you give them roles.
5. **The suggested role** is a simple best fit: the role that covers most of what they can do today while adding the
   least. Check it before giving it.
6. **Role screens are basic** (make, copy, change permissions). Renaming, retiring roles and the full screens come in
   checkpoint 3.
7. **Turning shadow mode off** takes effect at once on the server process that answers you, and within 10 seconds on
   any other. `ACCESS_SHADOW=off` in the backend environment holds it off whatever the page says (needs a restart).
8. **A quiet week is not enough on its own.** Routes nobody used during the shadow period are listed; the sensitive
   ones get tested on their own before checkpoint 3.

## The database change

Migration `20261213_security_030_access_review.js` only **adds** 8 tables. It changes no existing table, column or
row, and today's access tables (`Users`, `Permissions`, `UserPermissions`, `opexAccess`, Purchasing's) are untouched.

| Table | What it holds |
| --- | --- |
| `accessSettings` | Two settings: `shadowMode` (`off`) and `configVersion` (`1`, goes up with every draft change) |
| `accessRoles` | The roles: the 13 starter roles, then any you make (name, description, version) |
| `accessRolePermissions` | Which permissions each role holds, and who added each (seeded ones: nobody) |
| `accessUserRoles` | Draft roles given to people: reason, start and end, who gave it, the role's version then, removal |
| `accessExceptions` | Draft "also allow" and "never allow" exceptions: reason, dates, carried over, who, when ended |
| `accessReviewDecisions` | Your approvals and "let go" decisions, with what they were based on and the versions |
| `accessShadowEvents` | Shadow mode counts per day, person, route and outcome, first and last time (30 days) |
| `accessShadowHealth` | Shadow mode health per hour and server process: counts, failures, time spent |

Draft roles and exceptions are removed with the person if a person is deleted on the Users page (deleting people works
as before). Undo (`down`) removes the 8 tables and nothing else. Tested: up, down and up again on the test database,
and the server and today's checks working between the deploy and the database change.

## Restored-production rehearsal (Dec 14, 2026)

Run with `node ops/restore/restore.js --dump` on the nightly backup `inventory-20261214-081502Z` (dump completed
Dec 14, 08:16 UTC; 119 tables, 1,233,888 rows), restored into the kit's isolated Docker network, with jobs, email and
outbound connections off. The restored copy and the decrypted backup were deleted afterwards.

| Step | Result |
| --- | --- |
| Row counts equal the backup file | ok |
| Nothing outside the restore network reachable (before and with the app running) | ok |
| This build boots against production data | ok: no errors; schema guard "1 pending migration(s): 20261213_security_030_access_review.js" |
| `sequelize-cli db:migrate` | applied only `20261213_security_030_access_review` (0.2 s) |
| Restart | ok: schema guard "schema current" |
| **Checkpoint 2 (`proof/access.js`)** | **13 of 13 ok**: 8 tables, 13 roles, shadow mode off, draft counter 1; all 15 people compared in 84 ms; exactly one owner; every active person has a suggestion; one person's full comparison; a draft role and exception saved for a real person; today's access (ticks and roles) identical before, after the draft, and after undo and redo; undo removed the 8 tables and left every person |
| Restore start to serving requests | 0.6 minutes |

Four older kit steps failed, for reasons that have nothing to do with this checkpoint (they were written for the first
Purchasing release and have not been updated since Purchasing went live):
- *Business totals against the source copy*: needs a local source copy that only existed for the Dec 4 rehearsal.
- *Smoke tests before and after the migration*: everything answered as expected except the five invoice attachments,
  which answer 410 "The stored file is missing" (the uploads folder is not in the backup; the kit still expects the
  older 404).
- *Migrated data*: expects Purchasing to be empty and switched off (vendor codes, area switches, triggers, ledger rows),
  which was true before Purchasing went live.

The schema guard also notes one old migration recorded in production that no build ships
(`20241201_add_name_to_users.js`); it was there before this branch and changes nothing.

## Before you deploy

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-security-cp2-<date>`), and wait
   until it is Available.

## Deploy (owner, about 15 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261213_security_030_access_review.js`. Everything
   works as before until step 3; Purchasing pages say they are being updated, so go straight on.
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current`.
5. **Frontend**: deploy, then reload the site with Ctrl+F5.

## After the deploy

1. **Check the tables** (read only):

   ```sql
   USE inventory;
   SELECT COUNT(*) AS roles FROM inventory.accessRoles;
   SELECT name, value FROM inventory.accessSettings ORDER BY name;
   ```

   Expected: `roles` = 13; `configVersion` = 1 and `shadowMode` = off.
2. **Open the page**: top right menu → **Access review**. The blue box says "Draft, not in effect." Other admins don't
   have the menu item, and the server refuses them.
3. **Shadow mode tab**: "Off. Nothing is being compared." and no warning about routes without a rule. If it lists
   routes without a rule, tell me before turning it on.
4. **Turn shadow mode on** when you're ready (a reason is asked). Within a minute: "On and healthy on every server
   process."
5. **Review people** at your pace: give roles, approve gains, let go of losses. Nothing changes for them.

## Settings (backend environment, all optional)

| Setting | Default | What it does |
| --- | --- | --- |
| `ACCESS_SHADOW` | (unset) | `off` holds shadow mode off whatever the page says (restart needed) |
| `ACCESS_SHADOW_RETENTION_DAYS` | 30 | How many days of shadow counts to keep (1 to 365) |
| `ACCESS_SHADOW_FLUSH_MS` | 30000 | How often counts are saved (tests use 1000; leave it unset) |

## If something goes wrong

- **Shadow mode misbehaves:** turn it off on the Shadow mode tab (instant). If the page won't open, set
  `ACCESS_SHADOW=off` in the backend environment and restart.
- **Anything else:** redeploy the previous version (`2358954`) from Easypanel's deployment history for the backend and
  the frontend. The 8 tables can stay: the previous version never reads them, and today's access never depended on
  them.
- **Only if you want the tables gone:** backend Console →
  `npx sequelize-cli db:migrate:undo --name 20261213_security_030_access_review.js`. This deletes the draft roles,
  exceptions, decisions and shadow counts (the security history keeps the record of every draft change). Today's
  access is not affected.

## What comes next (checkpoint 3, needs your separate approval)

Before the switch: decisions 5 (each starter role's contents) and 6 (who may give access, over which roles); a shadow
period you've reviewed, with the differences explained; separate tests of the rare, sensitive and unused routes the
Shadow mode tab lists; then the new Users and Roles screens and the switch itself, rehearsed and reversible.
