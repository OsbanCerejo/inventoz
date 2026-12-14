# Restore rehearsal kit (R0.2)

Restores an Inventoz backup into an isolated Docker network on this computer and proves the recovery
(Purchasing Design Addendum §14). Local only. It never connects to production.

## Run

Docker Desktop must be running. From the repository root, in PowerShell:

```powershell
node ops/restore/restore.js --dump "C:\path\to\backup.sql"
```

When you've read the report, delete the restored copy (it contains customer data):

```powershell
node ops/restore/restore.js --down
```

## What it does

| Step | Proof |
|---|---|
| Counts the rows in the backup file itself (`proof/count-dump-rows.js`) | expected values |
| Installs backend packages from the lockfile into a volume (the only step with network access, before any data exists) | – |
| Starts MySQL 8.4.8 (production's version) on an internal network | – |
| Tries to reach the internet, the production database host named in the backup, and this computer | 6: all must fail |
| Streams the backup in (only `SET @@GLOBAL.GTID_PURGED` is dropped) | timed |
| Clears credentials held in the data (`clear-secrets.sql`) | checked |
| Row count per table against the backup file | 1 |
| Business totals (open payables, stock, receipts, cost records, averages, migrations) against the source copy | 2 |
| Boots this build against the restored data with `INVENTOZ_SIDE_EFFECTS=off` | 4: log shows jobs not started, schema guard result |
| Logs in as a throwaway admin, opens invoices, products, Purchasing | 5 |
| Applies pending migrations with `sequelize-cli`, restarts, checks the schema guard says current | migration runbook |
| Access review (security checkpoint 2, `proof/access.js`): 8 tables and 13 roles, every person compared, a draft saved for one person, today's access unchanged, undo and redo | `access-review.json` (people by id only) |
| Elapsed time from restore start to serving requests | 7: target 4 hours |

Results: `ops/restore/out/` (ignored by git): `rehearsal-report.json` and one file per check.

## Isolation

- The database and app containers are only on an `internal: true` network: no route out, no published ports.
- The app receives only the variables in `docker-compose.yml`, with secrets generated into `ops/restore/.env`
  (ignored by git). It refuses to start if `backend/.env` exists in the mounted tree or the database host
  isn't the restore container.
- `INVENTOZ_SIDE_EFFECTS=off`: scheduled jobs aren't started, email is dropped, outbound connections refused.

## First rehearsal, Dec 4 2026 (backup of Nov 30, 16:19)

14 of 14 steps passed. Restore start to the app serving requests: 0.6 minutes (target 4 hours).

| Proof | Result |
|---|---|
| 1 Row counts | 68 tables, 1,142,415 rows, 0 differences from the backup file |
| 2 Business totals | open payables, invoices, stock, receipts, cost records, averages and migrations identical to the source copy |
| 4 Boot | jobs, email and outbound off; 6 scheduled jobs not started; schema guard "1 pending migration", then "current"; no errors |
| 5 Smoke | login, invoice list, 5 invoices, product list and summary, Purchasing 503 before and 200 after the migration |
| 6 Outbound | internet, the production database host and this computer unreachable, before and after the app started |
| Migration runbook | `sequelize-cli db:migrate` applied the Purchasing migration; restart; guard current |

**Finding: production ignores table-name case.** Every table in the backup is lower case (`users`,
`invoicetrackerinvoiceitems`), while the code says `Users`, `invoiceTrackerInvoiceItems`. Production runs with
`lower_case_table_names=1`. The first attempt restored into a case-sensitive server (the Linux default): the
row counts matched, but the app could not find `Users`, `Products` or `invoiceTrackerInvoiceItems`. **Any
recovery target, including a new RDS instance, must be created with `lower_case_table_names=1` in its parameter
group. MySQL 8 can't change it afterwards.** The kit now does this. The owner confirmed the production
parameter group has `lower_case_table_names=1` (Dec 4).

The restored copy was deleted after the run (`--down`).

## Not covered yet

- Proof 3, documents: the uploads folder isn't in the database backup. It needs the owner's listing of the
  server folder (`backend/scripts/verify/document-manifest.js`) or a copy of the files.
- The Listing Management schema, database users and the column grants LM depends on aren't in the backup.
