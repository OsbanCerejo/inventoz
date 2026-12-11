# Release 5.5 Part A: the credit-limit preview (Dec 11 2026)

Status: **built Dec 11 on `purchasing/credit-bucket`, from `production` `0c51978`; not deployed.**

Part A of [the credit-bucket plan](CREDIT-BUCKET-PLAN.md). It works out what would be due if each vendor's credit
limit decided what is due now, and shows it to admins. **Nothing changes:** no money, no due date, no setting, no
migration. Part B (the switch and the rule itself) is not built.

## What it does

- **The calculation** (`ledger/creditBucket.js`): a small piece of code with no database. For one vendor it:
  1. puts money not yet on an invoice (advances, credits) onto the oldest invoices first, by order date (CB-3);
  2. fills the credit limit with the unpaid invoices, oldest order date first; the part that fits keeps its terms
     date, the part that doesn't is due on the invoice's order date;
  3. leaves alone an invoice whose schedule was changed by hand (CB-6) or that has a hold on one line, and says how
     much of it would be over the limit;
  4. compares with the vendor's last stated available credit, if any (CB-4).
- **Only invoices entered from Dec 1 2026 take part** (CB-8, by the day they were entered, New York time). Older open
  invoices are listed per vendor as "Not counted" and take no space in the limit. Archived invoices don't count.
- **The preview** (`ledger/creditBucketPreview.js`, `GET /api/purchasing/settings/credit-limit-preview`, admins only):
  reads every vendor with a credit limit and runs the calculation as of today. It only reads.
- **The screen:** Purchasing → Settings → **Credit limit decides what is due (preview)**, above Bank details.
  - *Show preview* works it out (it isn't loaded until asked).
  - A line: how many vendors have a limit, how many would change, how much would be over the limit, and how much of
    that would be late from the first day (its order date has passed).
  - A table per vendor: unpaid and the limit, over the limit, due by today with the rule (and now), and what the
    vendor last said was available. Vendors that would change come first.
  - Click a vendor: each invoice with its due lines now and with the rule (over-the-limit lines in red), the money
    that would go onto invoices, and a warning when the vendor's figure differs from ours.

## Checks run (Dec 11, local test MySQL)

| Check | Result |
| --- | --- |
| Calculation tests: the plan's examples E1–E7, deposit and balance, instalments, prepaid, holds, hand-made, ties | 13/13 |
| Preview tests on MySQL: ABC and XYZ examples, CB-8 (an invoice entered Nov 20 not counted), archived left out, vendors without a limit left out, **the preview writes nothing**, admin only (a clerk gets 403), a bad date refused | 4/4 |
| New browser test: the owner's ABC example on the Settings screen ($44,000 of invoice 2 over the limit, due Dec 9; $21,000 due Jan 8; invoice 123 unchanged), XYZ's advance onto X1, the table fits at 1366 and 1024, nothing in the database changes | 2/2 |
| Full backend suite (production `0c51978` with Operating Expenses, plus these 17 new tests) | 558/558 |
| Full browser suite (20 files, this one included) | 133/133 |
| Screen unit tests (`npm run test:purchasing`) | 25/25 |
| Type check | 88 older errors outside Purchasing, none in Purchasing |
| Purchasing Settings lint | Clean |

## Deploy (owner)

No migration, nothing to switch on.

1. **Put the code on `production`** with the commands Claude gives (fetch first: other sessions push there too).
2. **Deploy the backend.** Logs: `Schema guard: schema current` (no pending migrations). Anything pending: stop and
   ask.
3. **Deploy the frontend**, then reload the site with Ctrl+F5.
4. **Look, don't change anything:** Purchasing → Settings → *Credit limit decides what is due (preview)* →
   **Show preview**. Check a vendor you know: are its unpaid total, its limit and the "over the limit" amount what you
   expect? Note anything that looks wrong; that is what the preview is for, before Part B.

No backup rehearsal is needed for this part: it only reads. The preview on real data, step 4, is the check. Part B,
which changes dates, gets the full rehearsal on the latest backup.

## Rollback

| Situation | Action |
| --- | --- |
| The preview is wrong or slow | Nothing to undo in the data. `git revert` this release's commit and push it to `production` the normal way (no force: other sessions' work stays), then deploy backend and frontend |
