# Release 5.5 Part B: the credit limit decides what is due (Dec 11 2026)

Status: **LIVE Dec 11 (`b375fe5`): deployed, migrated and switched on the same day. The rehearsal on the latest backup was
skipped by the owner.**

Part B of [the credit-bucket plan](CREDIT-BUCKET-PLAN.md): the switch and the rule itself. Decisions CB-1 to CB-8 and the
11 smaller rules are in the plan. Deploying changes nothing anyone sees: the switch arrives **off**. An admin switches
it on in Purchasing Settings, with a reason, the same day, after looking at the preview on real data.

## What it does once switched on

For every vendor with a credit limit in force (Vendors → Terms and credit → a *Credit facility* agreement):

- **The limit fills oldest first.** Unpaid invoices entered from Dec 1 (CB-8) fill the limit by order date. The part that
  fits is due on its terms dates; the part that doesn't is due on the invoice's **order date** (shown in red: "Over the
  credit limit, due on the order date").
- **Money goes oldest first (CB-1, CB-3).** A payment or credit put on an invoice goes onto the oldest unpaid invoices
  instead; advances and credits not yet on an invoice are put on them by themselves. The payment and credit forms show
  **"Where this money goes"**, for example "Invoice 123: $29,000.00 (paid in full). Invoice 2: $15,000.00."
- **"Pay this invoice only (vendor asked)" (CB-7):** a tick box on the payment, credit and "apply" forms. It needs a
  reason, kept with the payment. The money then stays where it is put.
  - **Mark paid** is always "this invoice only" (reason "Marked paid"), and so is every payment entered in the
    Invoice Tracker (rules 3 and 4).
  - **Move to another invoice** keeps the moved money on the new invoice, with the move's reason (rule 8).
  - Money **taken off** an invoice goes straight back onto the oldest one (rule 8).
- **It is worked out again after every change**: a payment, a credit, a new invoice, a schedule change, a hold, a
  total change, a credit limit added, changed or cancelled (rule 10), and every night (a limit that starts or expires
  that day, and edits made outside Purchasing).
  - An invoice that fits again goes back to its terms dates (rule 6).
  - A schedule changed by hand keeps its dates (CB-6); a hold on one line freezes the invoice's dates until released
    (rule 9). Both still take room in the limit.
  - Invoices entered before Dec 1 and archived invoices are left out (CB-8, rule 5); money put on them stays there.
- **History:** every date change is a schedule version with the reason "Credit limit: …", and every payment the rule
  moves is in the payment's history (rule 11).
- **Where it shows:** the Overview's *Credit used* column ("Over limit, due now: $X"), the vendor's Terms and credit tab
  (an "Over the limit (due now)" tile), the invoice's schedule, and the payment and credit forms.

**Switching off** stops money going oldest first. Dates the rule already changed stay as they are (change them with
Change schedule if needed); the nightly run does nothing while it is off.

### Limits of this version

- An invoice the rule moved and that later fits again gets its dates **from its terms again**: a schedule split that an
  earlier total change had adjusted, or a typed due date, is worked out afresh from the terms. Its total is unchanged.
- The invoice page marks only the lines over the limit; lines inside it carry no label.
- Part C (a nightly check that compares what is due with the rule, and the staff guide section) is not built.

## How it's built

- **Migration 150** (`20261211_purchasing_150_credit_limit_rule.js`): due lines get a new source `credit_limit`;
  payment and credit applications get a `pinReason` column; one Purchasing setting `credit_limit_rule`, **off**. Its
  down step refuses once the rule has moved a line or the switch has been changed.
- **The rule** (`ledger/creditBucket.js` `planVendor`, `ledger/creditLimitData.js`, `ledgerService.settleCreditLimit`):
  run inside the same database transaction as the change that triggered it, so it is saved with it or not at all.
  It changes dates the way Change schedule does (a new schedule version) and applies money the way "apply to
  invoices" does.
- **The switch** (`ledger/creditLimitSwitch.js`): `GET`/`PUT /api/purchasing/settings/credit-limit-rule`, admins only,
  with a reason in the settings history. Switching on runs the rule for every vendor with a limit **in one
  transaction**: all of it is saved, or none of it.
- **"Where this money goes"**: `GET /api/purchasing/credit-limit/vendors/:id/where?amountCents=…` (anyone who can view
  payments); read only.
- **Nightly:** the 3:45 AM Purchasing job runs the rule for every vendor with a limit (or with lines it moved), then the
  integrity checks. A vendor it can't do is logged; the others and the checks still run.

## Checks run (Dec 11, local test MySQL)

| Check | Result |
| --- | --- |
| Full backend suite with migration 150 and the switch off, before the new tests were added (nothing changes until it is switched on) | 558/558 |
| New rule tests on MySQL: the owner's example, the owner's $44,000 payment, this invoice only (reason required), Mark paid, an Invoice Tracker payment and Mark paid, advances and credits, money taken off, moved money, a new invoice, hand-made schedule, a hold on one line, limit raised, cancelled and expired, invoices before Dec 1, switched off, switching on all or nothing, the routes, **the nightly checks pass after the rule moved dates and money** | 17/17 |
| Calculation and preview tests (Part A, on the new loader) | 13/13 and 4/4 |
| New browser test: switch on with a reason; the Overview and invoice show the over-limit amount; a payment put on invoice 2 goes oldest first and the form shows where; "this invoice only" needs a reason and keeps the money there; no sideways scroll at 1366 and 1024 | 5/5 (with Part A's 2/2) |
| Rehearsal kit tried on a made-up copy (two vendors given a limit): production's state, reads and preview the same with Part B and the switch off, rollback, switching on matches the preview exactly (2 invoices given new dates, the same dates), nothing left to change, nightly checks pass, only those vendors' rows changed, both codes read everything after switching on, migration 150's down step refuses | 7/7 |
| Full backend suite (final) | 575/575 |
| Full browser suite (final, 21 files) | 138/138 |
| Screen unit tests (`npm run test:purchasing`) | 25/25 |
| Type check | 88 older errors outside Purchasing, none in Purchasing |
| Purchasing lint (settings, ledger, vendor tabs) | 2 older warnings, none new |

## Before the deploy (all must be true)

| Check | Who | Evidence |
| --- | --- | --- |
| Full automated suite green on the exact commit | Claude | **Done Dec 11** on these files (see Checks run) |
| The release rehearsed on the latest backup | Claude, with the owner decrypting the backup | **Skipped by the owner Dec 11.** Tried only on a made-up copy (7 of 7). The kit stays in `Downloads\inventoz-claude-handover\release5.5b-rehearsal` |
| The owner tried it on a local copy | Owner | Optional |
| Nightly encrypted database backup running | Owner | `status/latest.json` says `"ok": true` |
| Named RDS snapshot right before the deploy | Owner | Snapshot name (step 2) |

## Deploy (owner, about 30 minutes), then switch on the same day

Never create test data in production.

1. **Get ready.** Pick a time when nobody is entering invoices or payments for half an hour. In S3,
   `inventoz-db/status/latest.json` says `"ok": true` with last night's time.
2. **Snapshot.** AWS → RDS → the Inventoz database → Actions → Take snapshot, named
   `inventoz-before-release5-5b-<date>`. Wait until it is **Available**.
3. **Put the code on `production`** with the commands Claude gives (fetch first: other sessions push there too).
   Easypanel may start deploying by itself as soon as `production` changes.
4. **Deploy the backend.** If the build fails, send only the lines above `Command failed`. Logs:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261211_purchasing_150_credit_limit_rule.js`.
   **The number must be 1.** Anything else: stop and ask.
5. **Apply the database change.** Backend → Console: `npx sequelize-cli db:migrate:status` (one `down`: that file),
   then `npm run migrate` (`migrating` then `migrated`), then the status again (all `up`). If an error appears, don't
   run it again: copy the error lines and ask.
6. **Restart the backend.** Logs: `Schema guard: schema current`.
7. **Deploy the frontend**, then reload the site with Ctrl+F5.
8. **Look, don't change anything:** Purchasing → Settings → *Credit limit decides what is due* shows **Switched off**.
   Click **Show preview** and check the vendors you know (French Perfumes): unpaid, limit, over the limit, the dates.
9. **Switch on (same day).** In the same panel → **Switch on** → reason, for example `Release 5.5: credit limits decide
   what is due` → **Switch on**. A green line says how many invoices got new dates and how much money went onto the
   oldest invoices: it should match the preview.
10. **Check:** Overview → *Credit used* shows "Over limit, due now" for a vendor over its limit; open one of its invoices:
    the over part is due on the order date. Show preview again: nothing left to change.

## Rollback

| Situation | Action |
| --- | --- |
| Something looks wrong after switching on | **Switch off** in Settings with a reason. New payments go where staff put them again; dates already changed stay. Tell Claude what looked wrong |
| The code itself is wrong | Switch off, then `git revert` this release's commit and push it to `production` the normal way (no force), deploy backend and frontend. The code in production before Part B reads everything correctly with migration 150 applied and with lines the rule moved (rehearsal step 6). Leave migration 150 in place |
| The deploy failed before step 5 | The old version keeps running; nothing to undo |
