# Returns, release 1: what it does and how to deploy

Branch `feature/returns`. Builds release 1 of `docs/returns/RETURNS-PLAN.md` with the ten decisions RT-1 to RT-10.
**Nobody but admins sees Returns until you tick people** (or add the new jobs to roles): the new ticks are given to
nobody, and no product, stock, role or person changes when it goes live.

## What it does

**Returns** is a new page in the Fulfilment menu, with a tile on Home ("Waiting to open: N · On the hold shelf: N").

| Tab | Who | What |
| --- | --- | --- |
| **Receive** (the scan station) | "Receive returns" | Scan the return label. If that label was already received, it says so and shows the first return (the label matches with or without the USPS "420 + ZIP" prefix, spaces or dashes). Otherwise: the channel (required; "Unknown" allowed), order number, buyer and reason (optional), then **Open the box now** or **Save, open later**. A box with no label: tick "No tracking number" and pick why (dropped off / label missing or damaged / other with a note). In the open box: scan each item's UPC or SKU (or type its name; or describe an item that isn't ours), pick the condition, how many, **Add item**. **Sealed / new** goes straight back into stock; Opened, Used, Damaged and Wrong item go on the hold shelf ("write RET-00012 on it"); Missing / empty box is recorded and nothing goes into stock. A line added by mistake can be removed (stock put back comes out again). **Finish this return** when the box is empty. |
| **Waiting to open** | anyone with Returns | Boxes saved to open later, oldest first, with how long they've waited. |
| **Hold shelf** | anyone with Returns; deciding needs "Decide returned items" | Every held item, oldest first (red after 7 days). **Decide**: back into stock under its own SKU, under another SKU (the other versions of the product are offered: e.g. the Unsealed one), **Throw away**, or **Send to market**. Fewer than all of a line can be decided; the rest stays on the shelf. |
| **Search** | anyone with Returns | By tracking number (typed or scanned), return number (RET-12 or RET-00012), order number, buyer, SKU or product name; filters for status, channel and dates. |

**A return's page** (`/returns/12`): the box, each line and where it went (who decided, when, the note), and the
whole history in plain words, e.g. "Added 2 × E2E-RT-AMB-SE, Sealed / new: Back in stock (stock of E2E-RT-AMB-SE:
5 → 7)". A lead can **Undo** a decision (a reason is required; stock put back comes out again, the item goes back on
the hold shelf), **Reopen** a finished return, and **Edit details**.

**Stock and history:** every unit put back raises the product's quantity (so Listing Management sees it) and writes a
line in the Audit Log for that SKU: **RETURNED TO STOCK**, **RETURN UNDONE** or **RETURN REMOVED**, with the RET
number and the condition. The average cost does not change (a return isn't a purchase). Nothing can go below zero: an
undo that would take out more than is in stock is refused with the numbers.

**Thrown away and sent to market** keep the product's average cost at that moment, for the release 2 report ("value
thrown away", shown only to people who can see vendor prices, RT-8). Sent to market records only that it left: date,
who, return number (RT-3).

**Safe to click twice:** every change carries a request id; a double click or a retry happens once. Two people adding
the same SKU at the same moment both count.

Not in release 1 (release 2): reports and CSV, the Returns panel on the product page, filling in the order from TikTok
and Whatnot shipments, eBay and Walmart order look-up, photos.

## Who can do what

Three new ticks on the **Users page**, in a new **Returns** section, plus "Show Returns in menu":

| Tick | Lets them | Job in the new access rules |
| --- | --- | --- |
| View | search returns, see Waiting to open and the hold shelf | See returns |
| Receive | the scan station; sealed items go straight back into stock (RT-1) | Receive returns |
| Decide | decide hold-shelf items, undo, reopen | Decide returned items |

Anyone with any of the three can open the page (a packer with only Receive still sees the lists). Give **Show Returns
in menu** with them so the link appears. Admins have everything, as today.

The three jobs are in the Access review page's catalog (module **Returns**), but no role has them: nobody is switched,
so that changes nothing today. Before you switch anyone who should do returns, add the job to their role there (e.g.
Receive returns to Packer and Receiving Employee, Decide returned items to Warehouse Lead).

## What stays the same

- No product, stock, price, role, person or existing permission is changed by the deploy.
- Purchasing, Operating Expenses, the Invoice Tracker and every other screen: unchanged. The only other screen edits
  are the Fulfilment menu (one more link), the Home tile, the Users page section and two Audit Log labels.
- The access switch stays Off; nobody is switched. MFA stays optional.

## Test results (run on Dec 14, 2026, on this branch)

| Check | Result |
| --- | --- |
| Backend tests (all) | **712 of 712 pass** (700 before + 12 new: sealed back into stock with its History line and prices unchanged; a label scanned twice, with or without the USPS prefix; no-tracking reasons; a double click; two returns of the same SKU at the same moment both count; a lead restocking under another SKU, splitting a line, throwing away and sending to market; undo, including "not enough stock"; removing a line; finish and reopen; search; who may do what) |
| Browser tests (all) | **168 of 168 pass** (158 before + 10 new; the main menu test now expects Returns under Fulfilment) |
| New browser test | a packer scans a label, opens the box, puts 2 sealed bottles back (stock 5 → 7) and 1 opened on the hold shelf, finishes; the same label scanned again is caught; a box with no label is saved to open later; the packer can't decide; a lead puts the opened bottle back under the Unsealed SKU (0 → 1), finds the return by order number, reads its history, undoes with a reason (1 → 0); the Audit Log shows RETURNED TO STOCK and RETURN UNDONE; someone without Returns doesn't see it; no sideways scrolling at tablet width; no server or page errors |
| Access rules | every new route has a rule; the screen map lists both Returns screens with all 16 of their requests |
| TypeScript check | 88 errors, all old (the same 88 as before); none in the new files |
| Lint | the new Returns screens are clean; the changed pages have the same counts as before |
| Production-backup rehearsal | not run: the change only adds three new tables and four permission rows, and touches no existing row. Say if you want one before go-live. |

## The database change

`20261215_returns_010_tables.js` (one migration):

| What | How |
| --- | --- |
| `returnPackages` (new) | one row per box: RET number, tracking number and a cleaned copy for matching, carrier, the reason when there is no tracking number, channel, order number, buyer, customer's reason, notes, status, who received / opened / finished it and when |
| `returnItems` (new) | one row per line: SKU or description, quantity, condition, where it went, the SKU and quantity put back into stock, the average cost when thrown away or sent to market, who decided and when, the note |
| `returnEvents` (new) | an add-only history of every action, with the request id |
| `Permissions` | four new rows: `returns.view`, `returns.create`, `returns.edit`, `menu.returns` (added only if missing). Given to nobody. |

Undo (`down`) deletes the four Permissions rows (and anyone's ticks on them) and **drops the three tables, with every
return recorded in them**. Use it only right after go-live, before anyone records real returns; later, leave the
tables and redeploy the previous version instead (it simply doesn't show Returns).

## Before you deploy

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-returns-<date>`), and wait until
   it is Available.
2. **Look** (read only):

   ```sql
   USE inventory;
   SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'inventory' AND TABLE_NAME IN ('returnpackages', 'returnitems', 'returnevents');
   SELECT id, `key` FROM inventory.Permissions WHERE `key` IN ('returns.view', 'returns.create', 'returns.edit', 'menu.returns');
   SELECT name FROM inventory.SequelizeMeta ORDER BY name DESC LIMIT 3;
   ```

   Expected: no rows, no rows, and the newest migration is `20261214_security_050_permission_jobs.js` (if 050 isn't
   there, it hasn't been run yet: tell me before deploying, it goes first).
3. Pick a quiet moment: between the backend deploy and the restart after the database change (2 to 3 minutes),
   Purchasing, Operating Expenses and Returns answer "being updated", as with every database change.

## Deploy (owner, about 15 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261215_returns_010_tables.js`.
3. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
4. **Restart** the backend. Logs: `Schema guard: schema current` and `Access rules: every route has a rule.`
5. **Frontend**: deploy, then reload the site with Ctrl+F5.

## After the deploy

1. **Check the tables** (read only):

   ```sql
   USE inventory;
   SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'inventory' AND TABLE_NAME IN ('returnpackages', 'returnitems', 'returnevents');
   SELECT p.`key`, COUNT(up.id) AS people FROM inventory.Permissions p LEFT JOIN inventory.UserPermissions up ON up.permissionId = p.id WHERE p.`key` IN ('returns.view', 'returns.create', 'returns.edit', 'menu.returns') GROUP BY p.`key`;
   ```

   Expected: the three tables; the four permissions, each with 0 people.
2. **As an admin:** Fulfilment → **Returns** opens on the scan station; Home shows the Returns tile with 0 and 0.
3. **Try one real return** (or a test box): scan its label, pick the channel, Open the box now, scan a sealed item,
   Sealed / new, Add item ("put back into stock"), Finish. Then Audit Log → that SKU shows **RETURNED TO STOCK** with
   the RET number, and the product's quantity went up by one. If it was only a test, open the return, Undo the line
   with a reason (the quantity comes back down).
4. **Tick people** on the Users page (Returns: View / Receive / Decide, and Show Returns in menu). They sign out and in
   again to see the link.

## If something goes wrong

- **Returns shows an error:** nothing else depends on it; tell me what it says.
- **Going back:** redeploy the previous version (`b141a71`) for the backend and the frontend; Returns disappears and the
  tables stay (harmless). Only if no real returns were recorded and you want them gone too: before redeploying,
  backend Console → `npx sequelize-cli db:migrate:undo --name 20261215_returns_010_tables.js`.
