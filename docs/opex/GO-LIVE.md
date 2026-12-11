# Operating Expenses: going live

Prepared Dec 11, 2026. Nothing here has been run against production. The owner runs every step.

## What goes out

- Backend: `backend/modules/opex/` (new), `backend/migrations/20261211_opex_010_tables.js` (new), one line in
  `backend/index.js` that mounts `/api/opex`.
- Frontend: `src/opex/` (new, loaded only when opened), the `/expenses` route in `App.tsx`, the "Expenses" menu link
  in `NavBar.tsx` (shown only to people with access), a `test:opex` script in `package.json`.
- Tests and docs: `backend/test/opex/`, `frontend/inventory-helper/test/opex/`, `e2e/opex.e2e.test.js`, `docs/opex/`.
- Not changed: the old Operations Cost page and its tables, Purchasing, everything else. No existing table is
  altered; no data is moved; the old tables stay.

## The migration

`20261211_opex_010_tables.js` creates ten new tables (`opexCategories`, `opexAccess`, `opexSettings`, `opexExpenses`,
`opexExpenseVersions`, `opexOccurrenceEntries`, `opexBudgets`, `opexHistory`, `opexAlertDismissals`,
`opexRequests`), two triggers that make `opexHistory` append-only (same pattern as Purchasing's, already in
production) and the 10 starting categories. One foreign key points at `Users (id)` (INT, the same as the live
Invoice Tracker foreign keys). Its `down` refuses to run once expenses, budgets or history exist.

## How the deploy behaves (checked against the code)

- The schema guard (`backend/core/schema/schemaGuard.js`) runs at startup. With a migration pending it reports
  `schema NOT current: 1 pending migration(s): 20261211_opex_010_tables.js`. Until the restart after migrating,
  **Purchasing and Operating Expenses answer 503**; every other screen works normally.
- The guard is read at startup only, so a restart is needed after `npm run migrate`.
- After a rollback of the code (tables left in place) the guard reports the migration as "applied, not shipped",
  which it accepts: Purchasing keeps working.
- Until an owner row exists in `opexAccess`, every `/api/opex` request answers 403 for everyone, admins included, and
  the menu link stays hidden.

## Steps

Pick a quiet time: Purchasing pauses for the few minutes between step 2 and step 5 (suggested: after the warehouse
day ends, e.g. after 6 pm Eastern).

1. Take a named RDS snapshot `inventoz-before-opex-<date>` and wait until it is "available"
   (`docs/purchasing/runbooks/migrations.md`).
2. Deploy the **backend**. The boot log shows `Schema guard: schema NOT current: 1 pending migration(s):
   20261211_opex_010_tables.js`. If it lists anything else, stop.
3. In the backend container: `npm run migrate`. It should apply only `20261211_opex_010_tables.js`.
4. Restart the backend. The boot log must show `Schema guard: schema current (1 applied migration(s) not shipped with
   this build)` (the 1 is the old `20241201_add_name_to_users.js`).
5. Deploy the **frontend**.
6. Run the owner set-up SQL below (MySQL Workbench).
7. Check (below).

## Owner set-up SQL

Run the first query, check that the row is you, then put **your id and username from that row** into the second
query. The second query inserts nothing if the id and username don't belong to the same active user.

```sql
USE inventory;

-- 1. Find your Inventoz user (check the name and username are yours; note the id).
SELECT id, name, username, email, role, isActive
FROM inventory.Users
WHERE username = 'YOUR_USERNAME';

-- 2. Make that user the owner of Operating Expenses (replace both values with the ones from step 1).
INSERT INTO inventory.opexAccess (userId, level, grantedBy)
SELECT u.id, 'owner', NULL
FROM inventory.Users u
WHERE u.id = YOUR_ID AND u.username = 'YOUR_USERNAME' AND u.isActive = 1;

-- 3. Check: exactly one row, level owner, your name.
SELECT a.userId, a.level, a.grantedAt, u.name, u.username
FROM inventory.opexAccess a
JOIN inventory.Users u ON u.id = a.userId;
```

Step 2 should say "1 row(s) affected". If it says 0, the id and username don't match: check step 1 again. A second
owner can't be added (the table allows one owner).

## Checks after go-live

1. Sign in as yourself: "Expenses" appears in the menu after Purchasing. It opens Operating Expenses → Overview
   (empty: "Not enough history" for the usual one-time spending is expected).
2. Settings → Records start shows the current month. If you want to enter earlier months, change it there (it asks
   for a reason and is recorded as a correction).
3. Add one test expense, see it on the Overview, then delete it (Delete asks for a reason).
4. Sign in as another admin (or ask one): no "Expenses" link; `/expenses` says "You don't have access".
5. Purchasing opens normally.

Starting to use it: add the repeating costs first (rent, salaries, weekly wages as "The amount changes each time",
software, utilities, insurance), each with "Counting from" set to when you want it counted; then large purchases as
"Spread over months"; then one-time costs. Give access to others in Settings → Who can see Operating Expenses.

## Rollback

Choose the smallest step that solves the problem.

1. **Close the section to everyone, no deploy** (keeps all data):
   ```sql
   USE inventory;
   DELETE FROM inventory.opexAccess WHERE level IN ('owner', 'edit', 'view');
   ```
   With no owner, every request answers 403 and the menu link disappears. To reopen, run the owner set-up SQL again
   and give access again.
2. **Undo the code**: push the previous production commit (`484fe9d`) to the `production` branch and deploy backend
   and frontend. Leave the tables. The guard accepts the applied migration; Purchasing keeps working.
3. **Remove the tables**: only if nothing was entered. With the new build still deployed, `npm run migrate:undo` in
   the backend container undoes the **last** migration (check with `SELECT name FROM inventory.SequelizeMeta ORDER
   BY name DESC LIMIT 1;` that it is `20261211_opex_010_tables.js`); it refuses if expenses, budgets or history
   exist. Then restart. Not needed for a rollback.
4. **Restore the snapshot**: only with the owner's explicit approval; it loses every change after it, in all of
   Inventoz.

## The old Operations Cost page: confidentiality

Found (backend `routes/OperationsCost.js`): every route requires sign-in and `role === 'admin'`. The menu permission
`operationsCost` only hides the link; the server lets **every Inventoz admin** read and change the old expenses
(wages and salaries included). Non-admins are refused. No other route reads those tables.

Whether this needs action now depends on who the admins are. If anyone besides you is an admin, the smallest safe
change (proposed, **not applied**) is to let only listed user ids use the old page:

- In `routes/OperationsCost.js`, `adminOnly` also checks `OPERATIONS_COST_USER_IDS` (an environment variable, comma
  separated): when it is set, an admin whose id isn't in it gets 403. When it isn't set, nothing changes.
- About six lines, one backend deploy, no migration, no data change. Rollback: remove the variable.

You can check who the admins are with:

```sql
USE inventory;
SELECT id, name, username, isActive FROM inventory.Users WHERE role = 'admin' ORDER BY isActive DESC, name;
```
